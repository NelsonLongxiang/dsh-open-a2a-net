/**
 * #1488 review round 2: real-host probe for the idle-unload hold. Runs the plugin's own exported
 * functions — WakeCoordinator, releaseMemberRuntime, deliverToMember, releaseIdleRuntime and the
 * host's real agentLoop / agents / FollowupDelivery — in an isolated home. No production host.
 *
 * Proves, on one loaded session:
 *   A. an unload with nobody waiting stays unloaded: agents.get(id) is undefined afterwards, RSS
 *      drops and stays down, and the session's event seq does not move (no resume event, so the
 *      idle clock is not restarted).
 *   B. a delivery that arrives while the release is running is not taken by the disposing agent:
 *      it is refused and nothing runs behind the team's back (the member stays released); the
 *      team's resend wakes the member and the turn runs exactly once (one model request).
 */
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { releaseIdleRuntime, releaseMemberRuntime, deliverToMember, resumeReleasedMember } from '../../src/superagent/host/member-idle-unload.ts'
import { sessionEventCount, sessionEventAt } from '../../src/session-events.ts'
import { lastActivityMs } from '../../src/superagent/host/member-idle-unload.ts'
import { WakeCoordinator } from '../../src/wake-guard.ts'
import { FollowupDelivery } from '../../src/followup-delivery.ts'
import { symbols } from '@deepseek-ai/cordis'

const host = resolve(process.argv[2])
const home = resolve(process.argv[3])
const require = createRequire(resolve(host, 'package.json'))
const load = specifier => import(pathToFileURL(require.resolve(specifier)).href)
const [{ Context }, llm, session, { default: SystemPrompt }, { default: Tools }, { default: Registry }, { default: Loop }, { default: Projections }, Native, persistence] = await Promise.all([
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-session-persistence-jsonl',
].map(load))

class Adapter extends llm.LlmAdapter {
  requests = []
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model }) }
  async *stream(options) {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const sample = () => process.memoryUsage().rss
const gc = () => { if (typeof global.gc === 'function') { global.gc(); global.gc() } }
const out = {}
const ctx = new Context()
const adapter = new Adapter()
const sessionsRoot = join(home, 'sessions')
mkdirSync(sessionsRoot, { recursive: true })
try {
  for (const plugin of [llm.default, session.default, Projections, SystemPrompt, Tools, Native, Registry]) await ctx.plugin(plugin)
  await ctx.plugin(persistence.default ?? persistence, { root: sessionsRoot })
  await ctx.plugin(Loop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)

  const create = async (id, mib) => {
    const created = await ctx.agentLoop.create(session.SessionId(id), { provider: 'mock', model: 'mock' })
    // A turn first, so the session holds real history: a resume would have to read it back.
    created.followup?.({ id: 'seed', role: 'user', content: [{ type: 'text', text: 'seed' }], source: { kind: 'user' } })
    await created.whenIdle()
    const pin = Buffer.alloc(mib * 1024 * 1024, 7)
    created.idlePin = pin
    if (pin[0] !== 7) throw new Error('pin unread')
    await ctx.sessions.flush?.(created.session)
    return created
  }
  // The plugin's own readers, so the probe measures what the idle sweep measures.
  const agentOf = id => ctx.get('agents')?.get(session.SessionId(id))
  const seqOf = id => { const a = agentOf(id); return a === undefined ? undefined : sessionEventCount(a.session) }
  const lastEventOf = id => { const a = agentOf(id); if (a === undefined) return undefined; const n = sessionEventCount(a.session); return n < 1 ? undefined : sessionEventAt(a.session, n - 1) }
  const resident = id => agentOf(id) !== undefined
  // The real FollowupDelivery, as the plugin constructs it. No task id is ever passed below, so the
  // ledger is never touched; the warn hook records whether it would have been.
  const followupWarnings = []
  // The session controller the plugin's wake face reads. `resolveAgent` is the host's own resume
  // (the same call the sibling RSS fixture makes), so a waiter gets a really resumed runtime.
  ctx.provide('sessionController', {
    resolveAgent: async sid => {
      try {
        const resumed = await ctx.agents.resume({ resumeSessionId: sid, agentOptions: { provider: 'mock', model: 'mock' } })
        return { agent: resumed.agent }
      } catch (error) {
        return { error: { message: error instanceof Error ? error.message : String(error) } }
      }
    },
  })
  const followups = new FollowupDelivery({
    ledger: {},
    taint: () => {},
    warn: code => { followupWarnings.push(code) },
  })
  const mkDeps = (coordinator, unloading) => ({
    coordinator,
    nodeOf: id => { const a = ctx.get('agents')?.get(session.SessionId(id)); return a === undefined ? undefined : a },
    isIdle: a => a.status === 'idle',
    eventsOf: a => sessionEventCount(a.session),
    seatQueues: () => ({ queued: 0, steered: 0 }),
    unloading,
    forget: () => {},
    releaseIdleRuntime: id => releaseIdleRuntime(ctx, symbols, id),
    // The plugin's own resume function, over the composed session controller.
    resume: id => resumeReleasedMember(ctx.get('sessionController'), session.SessionId(id), 30 * 1000),
  })

  // ---- A. nobody waits: the member stays released ---------------------------------------------
  {
    const id = 'hold-a'
    writeFileSync(join(sessionsRoot, id + '.marker'), 'kept')
    let created = await create(id, 48)
    gc()
    const rssBefore = sample()
    const seqBefore = seqOf(id)
    created = undefined
    const coordinator = new WakeCoordinator({ config: () => ({}), readRssBytes: () => 0, readLogSizeBytes: () => 0, startMaterialize: () => undefined })
    const unloading = new Set()
    let resumes = 0
    const deps = mkDeps(coordinator, unloading)
    const realResume = deps.resume
    deps.resume = async sid => { resumes += 1; return realResume(sid) }
    const released = await releaseMemberRuntime(deps, id)
    if (!released.ok) throw new Error('A: release refused: ' + released.reason)
    gc()
    const rssAfter = sample()
    await new Promise(r => setTimeout(r, 300))
    gc()
    const rssHeld = sample()
    out.a = {
      released: released.ok, resumes, residentAfter: resident(id), seqBefore, seqAfter: seqOf(id),
      rssBefore, rssAfter, rssHeld, rssDrop: rssBefore - rssHeld,
      registryClear: ctx.get('agents')?.get(session.SessionId(id)) === undefined,
      unloadingCleared: unloading.size === 0,
      markerKept: existsSync(join(sessionsRoot, id + '.marker')) && readFileSync(join(sessionsRoot, id + '.marker'), 'utf8') === 'kept',
    }
    coordinator.dispose()
  }

  // ---- B. a delivery arrives while the release is running ------------------------------------
  {
    const id = 'hold-b'
    let created = await create(id, 48)
    created = undefined
    const coordinator = new WakeCoordinator({ config: () => ({}), readRssBytes: () => 0, readLogSizeBytes: () => 0, startMaterialize: () => undefined })
    const unloading = new Set()
    const deps = mkDeps(coordinator, unloading)
    let resumes = 0
    const realResume = deps.resume
    deps.resume = async sid => { resumes += 1; return realResume(sid) }
    const requestsBefore = adapter.requests.length
    let teardownStarted
    const started = new Promise(r => { teardownStarted = r })
    let finishTeardown
    const gate = new Promise(r => { finishTeardown = r })
    // The real release, paused in the middle of its teardown so the delivery lands while the host
    // still answers with the disposing agent.
    const realRelease = deps.releaseIdleRuntime
    deps.releaseIdleRuntime = async sid => { teardownStarted(); await gate; return realRelease(sid) }
    const turning = releaseMemberRuntime(deps, id)
    await started
    const during = { resident: resident(id), inFlight: coordinator.hasInFlight(id), nodeHandedOut: deps.nodeOf(id) !== undefined && !unloading.has(id) }
    // The plugin's deliverToSession: deliverableNode hands out nothing for a member in `unloading`,
    // and the cold path nudges the handover wake. As on the host, that wake starts only once the
    // member is released (mid-release it is still live), and it is the plugin's own resume over
    // the host's session controller.
    let wakes = 0
    let waking
    const deliver = node => { let messageId; followups.deliver(node, 'turn during unload', 'team', undefined, undefined, undefined, true, mid => { messageId = mid }, false); return messageId !== undefined ? { ok: true, messageId } : true }
    const send = () => deliverToMember({
      deliver,
      nodeOf: sid => (unloading.has(sid) ? undefined : deps.nodeOf(sid)),
      wakeForHandover: sid => {
        if (unloading.has(sid) || resident(sid) || waking !== undefined) return 'live'
        wakes += 1
        waking = resumeReleasedMember(ctx.get('sessionController'), session.SessionId(sid), 30 * 1000)
        return 'started'
      },
    }, id, 'turn during unload')
    const takenDuring = send()
    finishTeardown()
    const outcome = await turning
    await new Promise(r => setTimeout(r, 300))
    // Nothing ran behind the team's back, and nobody waited on the slot: the member stays released.
    const afterRelease = { resident: resident(id), resumes, modelRequests: adapter.requests.length - requestsBefore }
    // The team sends the refused turn again: refused while the member is cold (that starts the wake),
    // then taken by the woken runtime.
    const resendCold = send()
    const woken = await waking
    const resendWoken = send()
    for (let i = 0; i < 200 && adapter.requests.length < requestsBefore + 1; i += 1) await new Promise(r => setTimeout(r, 25))
    await woken?.whenIdle?.()
    // A second copy of the turn would show up here.
    await new Promise(r => setTimeout(r, 300))
    const wokenAgent = agentOf(id)
    out.b = {
      during, takenDuring, outcome: outcome.ok ? 'ok' : outcome.reason, outcomeCause: outcome.ok ? undefined : outcome.cause,
      afterRelease, resendCold, wakes, resendWokenOk: resendWoken === true || resendWoken?.ok === true,
      modelRequestsTotal: adapter.requests.length - requestsBefore,
      runsOnWokenRuntime: wokenAgent !== undefined && wokenAgent === woken && wokenAgent.status === 'idle',
      followupWarnings: [...followupWarnings],
    }
    coordinator.dispose()
  }
  // The probe's own verdict, on the same facts the spec asserts.
  out.ok = out.a.released === true && out.a.resumes === 0 && out.a.residentAfter === false && out.a.registryClear === true
    && out.a.unloadingCleared === true && out.a.seqAfter === undefined && out.a.markerKept === true
    && out.a.rssDrop > 16 * 1024 * 1024 && out.a.rssHeld < out.a.rssBefore
    && out.b.during.resident === true && out.b.during.inFlight === true && out.b.during.nodeHandedOut === false
    && out.b.takenDuring === false && out.b.outcome === 'ok'
    && out.b.afterRelease.resident === false && out.b.afterRelease.resumes === 0 && out.b.afterRelease.modelRequests === 0
    && out.b.resendCold === false && out.b.wakes === 1 && out.b.resendWokenOk === true
    && out.b.modelRequestsTotal === 1 && out.b.runsOnWokenRuntime === true && out.b.followupWarnings.length === 0
  console.log(JSON.stringify(out))
} finally {
  await ctx.fiber.dispose()
}
