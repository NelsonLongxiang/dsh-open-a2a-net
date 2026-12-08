// @vitest-environment node
/**
 * #903 Slice (4) real-host mesh test:
 * 1. End-to-end B7 ruleset history line (`由组队顾问蓝图 <id> 起草（需求 <threadId>，经 <reviewer> 评审），主人批准于 <at>`)
 *    and full P0 card terminal state (`at`, `claimedAt`, `finishedAt`, `note`, `needsReconciliation: false`) on `view=blueprint`.
 * 2. Crash/restart recovery closed loop: a persisted `claimed` P0 card becomes `uncertain` on host restart and
 *    `GET ?view=blueprint&id=<bp>` + `a2a-net user builder show` surface `state: 'uncertain'`, `claimedAt`, `finishedAt`,
 *    `note`, and `needsReconciliation: true`.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const execFileAsync = promisify(execFile)

vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return {
    ...actual,
    ensureTeamYglHome: async () => 'present',
    ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) =>
      actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }),
  }
})

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { issueOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'
import { BUILDER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { MockGuiConnection, cliEnv, mockGuiLogin, tmpHome } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

class MockPresets extends Service {
  presets = new Map<unknown, string>()
  constructor(ctx: Context) { super(ctx, 'agentPresets') }
  inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
    const id = this.presets.get(agentCtx)
    return id === undefined ? [] : [{ id }]
  }
}

function makeAgent(id: string, name: string): Agent & { events: unknown[] } {
  const events: unknown[] = []
  return {
    id: SessionId(id),
    ctx: { sessionId: id },
    status: 'idle',
    session: { id: SessionId(id), events, title: name },
    events,
    followup(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
    steer(message: Record<string, unknown>): void { events.push({ type: 'user/message', time: Date.now(), data: message }) },
  } as unknown as Agent & { events: unknown[] }
}

const CONTROL_KEY = 'builder-s4-control-key'
const BUILDER_ID = 'session-b0000000bbbb0044'
const ROUTER_ID = 'session-a0000000aaaa0044'
const NEW_ROUTER_ID = 'session-a0000000aaaa0045'
const CLI_PATH = resolve(process.cwd(), 'cli/a2a.mjs')

async function boot(givenHome?: string) {
  const home = givenHome ?? tmpHome()
  const cliHome = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let token: string
  if (givenHome === undefined) {
    let seq = 0
    const io = {
      read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p: string, v: string) => writeFileSync(p, v),
      random: () => { const id = `del-s4-${++seq}`; return { token: `dshod_s4_${'s'.repeat(36)}_${seq}`, id } },
      now: () => new Date(),
    }
    token = issueOwnerDelegate(storePath, 'Orchestrator', 7, io).token
  } else {
    token = `dshod_s4_${'s'.repeat(36)}_1`
  }

  const ctx = new Context()
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockGuiConnection)

  const builder = makeAgent(BUILDER_ID, '组队顾问')
  const router = makeAgent(ROUTER_ID, '主队总工')
  const newRouter = makeAgent(NEW_ROUTER_ID, '新队总工')
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  for (const [a, p] of [[builder, BUILDER_PRESET], [router, ROUTER_PRESET], [newRouter, ROUTER_PRESET]] as const) {
    agents.map.set(String(a.id), a)
    presets.presets.set((a as unknown as { ctx: unknown }).ctx, p)
  }

  apply(ctx, {
    apiKey: CONTROL_KEY,
    session: 's4-host',
    team: 's4-team',
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: 's4-host',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    dshHome: home,
    superagent: true,
    superagentStructuredConsent: false,
  } as unknown as Config)

  for (const a of [builder, router, newRouter]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const server = ctx.get('webServer') as unknown as { port: number }
  const baseUrl = `http://127.0.0.1:${String(server.port)}`

  const asOwner = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, ...mockGuiLogin() },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  const asDelegate = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, [OWNER_DELEGATE_HEADER]: token },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  // Join sessions and create a primary team on first boot so P0 blueprint cards have a host team.
  if (givenHome === undefined) {
    for (const id of [BUILDER_ID, ROUTER_ID, NEW_ROUTER_ID]) {
      await asOwner('POST', '/__dsh_a2a/join', { id })
    }
    await asOwner('POST', '/__dsh_a2a/superagent', { action: 'settings', settings: { router: ROUTER_ID } })
  }

  // Save CLI delegate credentials so we can test `user builder show`.
  mkdirSync(cliHome, { recursive: true })
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [baseUrl]: { token, key: CONTROL_KEY, name: 'Orchestrator' } } }))

  const tool = (name: string, args: Record<string, unknown>) =>
    ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: builder } as never) as Promise<Record<string, any>>
  const runCli = async (args: string[]) => (await execFileAsync(process.execPath, [CLI_PATH, ...args, '--home', baseUrl, '--key', CONTROL_KEY], { env: cliEnv(cliHome) })).stdout

  return {
    home, cliHome, baseUrl, token, asOwner, asDelegate, tool, runCli,
    stopOnly: async () => { await ctx.fiber.dispose(); rmSync(cliHome, { recursive: true, force: true }) },
    dispose: async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }); rmSync(cliHome, { recursive: true, force: true }) },
  }
}

describe('#903 Slice 4: B7 ruleset history attribution & P0 card terminal/uncertain view', () => {
  it('writes B7 request+reviewer attribution into ruleset history and exposes full terminal p0Card state on view=blueprint', async () => {
    const f = await boot()
    try {
      const req = await (await f.asDelegate('POST', '/__dsh_a2a/superagent/builder', {
        action: 'request', builder: BUILDER_ID, scene: 'create b7 team', plan: 'plan-b7', text: 'Create a team and set its dispatch rule.',
      })).json() as Record<string, any>
      expect(req.ok).toBe(true)

      const bp = await f.tool('superagent_blueprint_propose', {
        summary: 'b7 new team with dispatch rule',
        ops: [
          { op: 'team.create', params: { canvas: 'b7-canvas', router: NEW_ROUTER_ID } },
          { op: 'team.rules.set', params: { team: 'b7-canvas', scope: 'dispatch', value: 'route b7 tasks cleanly' } },
        ],
      })
      expect(bp.ok, JSON.stringify(bp)).toBe(true)

      const shown0 = await (await f.asDelegate('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(bp.id)}`)).json() as Record<string, any>
      const sha = String(shown0.blueprint.sha256)
      const rev = await (await f.asDelegate('POST', '/__dsh_a2a/superagent/builder', {
        action: 'review', blueprint: bp.id, sha256: sha, verdict: 'pass', notes: 'looks good',
      })).json() as Record<string, any>
      expect(rev.ok).toBe(true)
      const cardId = String(rev.p0Card.card)

      const openView = await (await f.asDelegate('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(bp.id)}`)).json() as Record<string, any>
      expect(openView.p0Card).toMatchObject({ card: cardId, state: 'open', needsReconciliation: false })
      expect(typeof openView.p0Card.at).toBe('string')

      const approved = await (await f.asOwner('POST', '/__dsh_a2a/superagent/decisions', { id: cardId, how: 'choose', option: '批准执行' })).json() as Record<string, any>
      expect(approved).toMatchObject({ ok: true, approved: true, claimed: true })

      let doneView: Record<string, any> = {}
      for (let i = 0; i < 40; i += 1) {
        doneView = await (await f.asDelegate('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(bp.id)}`)).json() as Record<string, any>
        if (doneView.p0Card?.state === 'done') break
        await new Promise(r => setTimeout(r, 25))
      }
      expect(doneView.p0Card).toMatchObject({
        card: cardId,
        state: 'done',
        note: 'done',
        needsReconciliation: false,
      })
      expect(typeof doneView.p0Card.claimedAt).toBe('string')
      expect(typeof doneView.p0Card.finishedAt).toBe('string')

      // Verify the new team's dispatch rule history line carries exact B7 provenance (threadId + Orchestrator reviewer).
      const teamsOut = await (await f.asOwner('GET', '/__dsh_a2a/superagent/teams')).json() as { teams: Array<{ id: string; canvas?: string }> }
      const createdTeam = teamsOut.teams.find(t => t.canvas === 'b7-canvas')
      expect(createdTeam).toBeDefined()
      const stateOut = await (await f.asOwner('GET', `/__dsh_a2a/superagent?teamId=${encodeURIComponent(createdTeam!.id)}`)).json() as Record<string, any>
      const lastDispatch = stateOut.ruleChanges?.last?.dispatch as { by?: string; reason?: string } | undefined
      expect(lastDispatch?.by).toBe('builder')
      expect(lastDispatch?.reason).toMatch(new RegExp(`^由组队顾问蓝图 ${String(bp.id)} 起草（需求 ${String(req.id)}，经 Orchestrator 评审），主人批准于 `))
    } finally {
      await f.dispose()
    }
  })

  it('closes the uncertain reconciliation loop after a host restart mid-claim on view=blueprint and CLI show', async () => {
    const f1 = await boot()
    let f2: Awaited<ReturnType<typeof boot>> | undefined
    try {
      const req = await (await f1.asDelegate('POST', '/__dsh_a2a/superagent/builder', {
        action: 'request', builder: BUILDER_ID, scene: 'crash mid-claim', plan: 'plan-uncertain', text: 'Rename seat.',
      })).json() as Record<string, any>
      expect(req.ok).toBe(true)
      const bp = await f1.tool('superagent_blueprint_propose', {
        summary: 'seat rename interrupted',
        ops: [{ op: 'session.seatName.set', params: { session: ROUTER_ID, name: 'seat-x' } }],
      })
      expect(bp.ok).toBe(true)
      const shown = await (await f1.asDelegate('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(bp.id)}`)).json() as Record<string, any>
      const rev = await (await f1.asDelegate('POST', '/__dsh_a2a/superagent/builder', {
        action: 'review', blueprint: bp.id, sha256: shown.blueprint.sha256, verdict: 'pass',
      })).json() as Record<string, any>
      const cardId = String(rev.p0Card.card)

      // Stop host and simulate a crash while the P0 card was `claimed` on disk.
      const home = f1.home
      await f1.stopOnly()
      const ledgerPath = join(home, 'a2a', 'blueprint-cards.json')
      const doc = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { version: number; rows: Array<Record<string, unknown>> }
      const row = doc.rows.find(r => r.blueprint === bp.id)!
      row.state = 'claimed'
      row.claimedAt = '2026-12-08T00:00:00.000Z'
      writeFileSync(ledgerPath, JSON.stringify(doc))

      // Restart host: BlueprintCardLedger turns `claimed` -> `uncertain`, surfaced cleanly on view=blueprint & CLI show.
      f2 = await boot(home)
      const view = await (await f2.asDelegate('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(bp.id)}`)).json() as Record<string, any>
      expect(view.p0Card).toMatchObject({
        card: cardId,
        state: 'uncertain',
        claimedAt: '2026-12-08T00:00:00.000Z',
        note: 'the host stopped between the claim and its result',
        needsReconciliation: true,
      })
      expect(typeof view.p0Card.finishedAt).toBe('string')

      const cliText = await f2.runCli(['user', 'builder', 'show', String(bp.id)])
      expect(cliText).toContain(`p0 card: ${cardId}  state uncertain  NEEDS RECONCILIATION`)
      expect(cliText).toContain('the host stopped between the claim and its result')
    } finally {
      if (f2 !== undefined) await f2.dispose()
      else rmSync(f1.home, { recursive: true, force: true })
    }
  })
})
