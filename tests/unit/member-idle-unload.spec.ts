import { describe, expect, it, vi } from 'vitest'
import {
  IDLE_UNLOAD_RELEASE_TIMEOUT_MS, collectIdleUnloadMembers, dropSessionsRead, findLifecycleDispose, idleUnloadEnabled,
  lastActivityMs, releaseIdleRuntime, releaseMemberRuntime, deliverToMember, resumeReleasedMember, StillLoading, runIdleUnloadSweep,
  unloadBlockers, type IdleUnloadCollectDeps, type IdleUnloadMember,
} from '../../src/superagent/host/member-idle-unload.ts'
import { WakeCoordinator } from '../../src/wake-guard.ts'
import { sleepLine } from '../../nexus-stage/src/sleep.ts'

const HOUR = 60 * 60 * 1000
const now = 10_000 * HOUR

function member(over: Partial<IdleUnloadMember> = {}): IdleUnloadMember {
  return {
    sessionId: 'session-idle', loaded: true, archived: false, busy: false,
    idleSinceMs: now - 5 * HOUR, queues: { queued: 0, steered: 0 }, shellJobsQuiet: true,
    executorBackgroundJobs: false, materializing: false, unloading: false, openTickets: 0, pendingOutbox: 0, pendingDecisions: 0,
    unsettledTasks: false, subagentRunning: false, armedRelease: false, openInPage: false, goalRunning: false, ...over,
  }
}

/** What keeps one session loaded, read as the sweep reads it: five hours after its last event, against the 4 hour threshold. */
function heldBy(over: Partial<IdleUnloadCollectDeps> = {}): string[] {
  const agent = { status: 'idle' }
  return unloadBlockers(collectIdleUnloadMembers({
    sessions: () => ['session-idle'],
    workloads: () => [{ sessionId: 'session-idle', openTickets: 0, pendingOutbox: 0, pendingDecisions: 0, executorBackgroundJobs: false }],
    sessionOf: () => agent, archived: () => false, materializing: () => false, unloading: () => false, seatQueues: () => ({ queued: 0, steered: 0 }),
    jobsService: undefined, goalsService: undefined, eventsOf: () => [{ time: now - 5 * HOUR }], unsettled: () => false,
    subagentRunning: () => false, armedRelease: () => false, openInPage: () => false, loadedAtMs: () => now - 6 * HOUR, ...over,
  })[0]!, now, 4 * HOUR)
}

describe('member idle unload', () => {
  it('is on unless the config or the environment turns it off', () => {
    expect(idleUnloadEnabled(undefined, undefined)).toBe(true)
    expect(idleUnloadEnabled(true, undefined)).toBe(true)
    expect(idleUnloadEnabled(false, undefined)).toBe(false)
    expect(idleUnloadEnabled(true, '0')).toBe(false)
    expect(idleUnloadEnabled(true, 'off')).toBe(false)
  })

  it('refuses unknown idle, open tickets, and queued turns', () => {
    const threshold = 4 * HOUR
    expect(unloadBlockers(member(), now, threshold)).toEqual([])
    expect(unloadBlockers(member({ idleSinceMs: undefined }), now, threshold)).toContain('idle-unknown')
    expect(unloadBlockers(member({ idleSinceMs: now - HOUR }), now, threshold)).toContain('below-threshold')
    expect(unloadBlockers(member({ openTickets: 1 }), now, threshold)).toContain('open-tickets')
    expect(unloadBlockers(member({ openTickets: undefined }), now, threshold)).toContain('tickets-unknown')
    expect(unloadBlockers(member({ queues: { queued: 1, steered: 0 } }), now, threshold)).toContain('queue-non-empty')
    expect(unloadBlockers(member({ queues: undefined }), now, threshold)).toContain('queue-unknown')
    expect(unloadBlockers(member({ unsettledTasks: true }), now, threshold)).toContain('unsettled-tasks')
    // What a subagent ends with goes to a loaded session only, and a release fires into a running seat only.
    expect(unloadBlockers(member({ subagentRunning: true }), now, threshold)).toEqual(['subagent-running'])
    expect(unloadBlockers(member({ armedRelease: true }), now, threshold)).toEqual(['armed-release'])
    // #1488: a member the wake guard would not load again stays loaded.
    expect(unloadBlockers(member({ wakeRefusal: 'heap-expansion' }), now, threshold)).toEqual(['wake-heap-expansion'])
    expect(unloadBlockers(member({ wakeRefusal: 'excluded' }), now, threshold)).toEqual(['wake-excluded'])
    expect(lastActivityMs(undefined)).toBeUndefined()
    expect(lastActivityMs({ length: 1, at: () => ({}) })).toBeUndefined()
    expect(lastActivityMs({ length: 1, at: () => ({ time: now - 5 * HOUR }) })).toBe(now - 5 * HOUR)
  })

  it('is held by a release the owner armed', () => {
    expect(heldBy()).toEqual([])
    expect(heldBy({ armedRelease: () => true })).toEqual(['armed-release'])
  })

  it('is held by its goal only while the host goes on with it by itself: one that waits for somebody is in the log', () => {
    const goal = (view: unknown) => heldBy({ goalsService: { get: () => view } })
    expect(goal({ phase: 'active', activation: 'armed' })).toEqual(['goal-active'])
    for (const waiting of [undefined, { phase: 'active', activation: 'disarmed' }, { phase: 'paused' }, { phase: 'blocked' }, { phase: 'complete' }]) expect(goal(waiting)).toEqual([])
    // A host that does not say whether it goes on with an active one is taken to.
    expect(goal({ phase: 'active' })).toEqual(['goal-active'])
    expect(goal({ phase: 'resting' })).toEqual(['goal-unknown'])
    expect(heldBy({ goalsService: { get: () => { throw new Error('no') } } })).toEqual(['goal-unknown'])
  })

  it('is held by what its team holds for it; a session no team holds anything for has no ticket of its own', () => {
    const work = { sessionId: 'session-idle', openTickets: 1, pendingOutbox: 1, pendingDecisions: 1, executorBackgroundJobs: true }
    expect(heldBy({ workloads: () => [work] })).toEqual(['executor-background-jobs', 'open-tickets', 'pending-outbox', 'pending-decisions'])
    expect(heldBy({ workloads: () => [{ ...work, sessionId: 'session-other' }] })).toEqual([])
    expect(heldBy({ workloads: () => [], unsettled: () => true })).toEqual(['unsettled-tasks'])
  })

  it('is held while a page has it open, and for the whole threshold after it was loaded', () => {
    expect(heldBy({ openInPage: id => id === 'session-idle' })).toEqual(['open-in-page'])
    expect(heldBy({ loadedAtMs: () => now - HOUR })).toEqual(['below-threshold'])
    // Loaded before this plugin was: the time is not known, and the last event decides. Without one, nothing does.
    expect(heldBy({ loadedAtMs: () => undefined })).toEqual([])
    expect(heldBy({ eventsOf: () => [] })).toEqual(['idle-unknown'])
  })

  it('disposes only a unique lifecycle owner and refuses an ambiguous group', async () => {
    const effect = Symbol('effect')
    const calls: string[] = []
    const owner = () => { calls.push('owner') }
    const scope = () => { calls.push('scope') }
    ;(owner as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    const fiber = { _disposables: [owner, scope], getEffects: () => [] }
    const found = findLifecycleDispose([fiber], 's1', effect)
    expect(found.ok).toBe(true)
    if (found.ok) await found.dispose()
    expect(calls).toEqual(['owner'])
    const other = () => undefined
    ;(other as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    const ambiguous = findLifecycleDispose([fiber, { _disposables: [other], getEffects: () => [] }], 's1', effect)
    expect(ambiguous).toEqual({ ok: false, reason: 'lifecycle-not-unique' })
    expect(findLifecycleDispose([{ _disposables: [], getEffects: () => [] }], 's1', effect).ok).toBe(false)
  })

  it('releases through the lifecycle effect and reports a session that stays resident', async () => {
    const effect = Symbol('effect')
    const original = Symbol('original')
    let resident = true
    const owner = () => { resident = false }
    const scope = () => undefined
    ;(owner as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    const fiber = { _disposables: [owner, scope], getEffects: () => [] }
    const agent = { status: 'idle' }
    const agents = { get: () => resident ? agent : undefined }
    const sessions = { get: () => resident ? {} : undefined }
    const ctx = {
      get(name: string) {
        if (name === 'agents') return agents
        if (name === 'sessions') return sessions
        if (name === 'agentLoop') return { ctx: { fiber }, runtime: { ctx: { fiber } } }
        if (name === 'sessionController') return { ctx: { fiber }, agents: { ctx: { fiber } }, commands: { ctx: { fiber } } }
        return undefined
      },
    }
    const released = await releaseIdleRuntime(ctx, { effect, original }, 's1')
    expect(released).toEqual({ ok: true })
    resident = true
    const stuck = Object.assign(() => undefined, {})
    ;(stuck as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.lifecycle(s1)' }
    ;(scope as unknown as Record<symbol, { label: string }>)[effect] = { label: 'agentLoop.scope(s1)' }
    fiber._disposables = [stuck, scope]
    const refused = await releaseIdleRuntime(ctx, { effect, original }, 's1')
    expect(refused).toEqual({ ok: false, reason: 'still-resident' })
  })

  it('lets go of the logs the host keeps of sessions it read, except of one that is loaded or just being read', () => {
    const host = (services: Record<string, unknown>) => ({ get: (name: string) => services[name] })
    const memo = new Map<string, unknown>([['asleep', {}], ['loaded', {}], ['odd', undefined]])
    const cache = new Map<string, unknown>([['asleep', { refs: 0 }], ['loaded', { refs: 0 }], ['being-read', { refs: 1 }]])
    expect(dropSessionsRead(host({ sessionPersistence: { coldLogMemo: memo }, sessionQuery: { _observations: { cache } } }), id => id === 'loaded')).toEqual(['asleep', 'odd', 'asleep'])
    expect([[...memo.keys()], [...cache.keys()]]).toEqual([['loaded'], ['loaded', 'being-read']])
    // A host that keeps them some other way is left alone.
    for (const services of [{}, { sessionPersistence: {}, sessionQuery: {} }, { sessionPersistence: { coldLogMemo: 'none' }, sessionQuery: { _observations: { cache: ['asleep'] } } }]) {
      expect(dropSessionsRead(host(services), () => false)).toEqual([])
    }
  })

  it('unloads every member that is due in one sweep, each once, and reads them all again before each', async () => {
    const released: string[] = []
    const sweep = async (enabled: () => boolean = () => true) => await runIdleUnloadSweep({
      enabled, thresholdMs: 4 * HOUR, releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS, nowMs: () => now,
      // Work comes for one while the first is unloaded; `back` is loaded again at once, for somebody who waited.
      members: () => ['at-work', 'first', 'called', 'back', 'last'].filter(id => id === 'back' || !released.includes(id))
        .map(id => member({ sessionId: id, busy: id === 'at-work' || (id === 'called' && released.length > 0) })),
      release: async id => { released.push(id); return { ok: true } },
    })
    expect(await sweep()).toEqual({ unloaded: ['first', 'back', 'last'] })
    expect(released).toEqual(['first', 'back', 'last'])
    // Switched off, it unloads nobody, or nobody more.
    released.length = 0
    expect(await sweep(() => false)).toEqual({ unloaded: [] })
    expect(await sweep(() => released.length === 0)).toEqual({ unloaded: ['first'] })
  })

  it('tells why each loaded member stays loaded, a refused unload included, which the sweep asks for once; one it unloaded, or found unloaded, is not in it', async () => {
    const asked: string[] = []
    const told: Array<ReadonlyMap<string, readonly string[]>> = []
    await runIdleUnloadSweep({
      enabled: () => true, thresholdMs: 4 * HOUR, releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS, nowMs: () => now, awake: read => { told.push(read) },
      members: () => [
        member({ sessionId: 'at-work', busy: true, openTickets: 1 }), member({ sessionId: 'cold', loaded: false }), member({ sessionId: 'moved' }),
        member({ sessionId: 'broken' }), member({ sessionId: 'unloaded', loaded: !asked.includes('unloaded') }),
      ],
      release: async id => { asked.push(id); if (id === 'broken') throw new Error('no'); return id === 'moved' ? { ok: false, reason: 'changed' } : { ok: true } },
    })
    expect(asked).toEqual(['moved', 'broken', 'unloaded'])
    // Told before each unload as well: who is due has no reason.
    expect([...told[0]!]).toEqual([['at-work', ['busy', 'open-tickets']], ['moved', []], ['broken', []], ['unloaded', []]])
    expect([...told.at(-1)!]).toEqual([['at-work', ['busy', 'open-tickets']], ['moved', ['release-changed']], ['broken', ['release-failed']]])
  })

  it('goes on with the next one when an unload takes longer than a minute', async () => {
    vi.useFakeTimers()
    try {
      const lines: string[] = [], asked: string[] = []
      const sweep = runIdleUnloadSweep({
        enabled: () => true, thresholdMs: 4 * HOUR, releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS, nowMs: () => now, log: line => { lines.push(line) },
        members: () => ['stuck', 'next'].map(sessionId => member({ sessionId })),
        release: id => { asked.push(id); return id === 'stuck' ? new Promise(() => {}) : Promise.resolve({ ok: true }) },
      })
      await vi.advanceTimersByTimeAsync(59_000)
      expect(asked).toEqual(['stuck'])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await sweep).toEqual({ unloaded: ['next'] })
      expect(lines).toEqual(['idle unload refused stuck: unfinished', 'idle unload released next'])
    } finally { vi.useRealTimers() }
  })

  it('begins no other while two do not finish, and goes on once one of them has', async () => {
    vi.useFakeTimers()
    try {
      const lines: string[] = [], under = new Map<string, (out: { ok: boolean }) => void>(), gone: string[] = []
      let why: ReadonlyMap<string, readonly string[]> = new Map()
      const sweep = async (): Promise<unknown> => {
        const swept = runIdleUnloadSweep({
          enabled: () => true, thresholdMs: 4 * HOUR, releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS, nowMs: () => now, log: line => { lines.push(line) }, awake: read => { why = read },
          members: () => ['a', 'b', 'c', 'd'].map(sessionId => member({ sessionId, loaded: !gone.includes(sessionId), unloading: under.has(sessionId), materializing: under.has(sessionId) })),
          release: async id => await new Promise(resolve => { under.set(id, out => { under.delete(id); if (out.ok) gone.push(id); resolve(out) }) }),
        })
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        return await swept
      }
      expect(await sweep()).toEqual({ unloaded: [] })
      expect([...under.keys()]).toEqual(['a', 'b'])
      expect([...why]).toEqual([['a', ['unloading']], ['b', ['unloading']], ['c', ['unloads-stuck']], ['d', ['unloads-stuck']]])
      await sweep()
      expect([...under.keys()]).toEqual(['a', 'b'])
      under.get('a')!({ ok: true })
      await sweep()
      expect([...under.keys()]).toEqual(['b', 'c'])
      // What ends late is said when it slept after all; a refusal has a line of its own.
      under.get('b')!({ ok: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(lines).toEqual(['idle unload refused a: unfinished', 'idle unload refused b: unfinished', 'idle unload released a after all', 'idle unload refused c: unfinished'])
    } finally { vi.useRealTimers() }
  })

  it('forgets the reasons of the last sweep, and logs one line, when the sessions cannot be read', async () => {
    let why: ReadonlyMap<string, readonly string[]> = new Map([['s1', ['open-in-page']]])
    const lines: string[] = []
    expect(await runIdleUnloadSweep({
      enabled: () => true, thresholdMs: 4 * HOUR, releaseTimeoutMs: IDLE_UNLOAD_RELEASE_TIMEOUT_MS, awake: read => { why = read }, log: line => { lines.push(line) },
      members: () => { throw new Error('no state') }, release: async () => ({ ok: true }),
    })).toEqual({ unloaded: [] })
    expect([[...why], lines]).toEqual([[], ['idle unload could not read the sessions: Error: no state']])
  })

  it('has words on the workbench for every reason', () => {
    const held = member({
      archived: true, busy: true, idleSinceMs: now - HOUR, queues: { queued: 1, steered: 0 }, shellJobsQuiet: false, executorBackgroundJobs: true, materializing: true,
      openTickets: 1, pendingOutbox: 1, pendingDecisions: 1, unsettledTasks: true, subagentRunning: true, armedRelease: true, openInPage: true, goalRunning: true,
    })
    // One that is being unloaded holds its own wake slot: it is not said to be loading.
    expect(unloadBlockers(member({ unloading: true, materializing: true }), now, 4 * HOUR)).toEqual(['unloading'])
    const codes = ['unloads-stuck', ...[held, member({ unloading: true }), ...['excluded', 'heap-expansion'].map(wakeRefusal => member({ wakeRefusal }))]
      .flatMap(row => unloadBlockers(row, now, 4 * HOUR))]
    expect(new Set(codes).size).toBe(19)
    for (const code of codes) expect(sleepLine({ live: true, awake: [code] })).not.toMatch(/[a-z]/)
    // Two readings that failed are one thing to whoever looks at the page.
    expect(sleepLine({ live: true, awake: ['goal-unknown', 'release-changed', 'tasks-unknown'] })).toBe('上次查看没睡：有状态读不出、卸载没成')
    expect(sleepLine({ live: true, awake: [] })).toBe('空闲够久，轮到它就睡')
    for (const unsaid of [{ live: true }, { live: false }, { live: false, awake: ['busy'] }]) expect(sleepLine(unsaid)).toBe('')
  })
})

// #1488. The real coordinator, not a startMaterialize stub. A delivery never takes the node of a member being unloaded
// (the host still answers with the disposing agent and drops its inbox); it is refused, and a refused turn is the team's
// to send again — only an explicit false lets it. So nothing may also be put on the resumed runtime: that turn would run
// twice.
describe('#1488 idle unload: the member delivery path during and after a release', () => {
  interface Node { readonly name: string }

  function harness() {
    const nodes = new Map<string, Node>()
    const unloading = new Set<string>()
    const delivered: { node: string; text: string; at: number }[] = []
    const log: string[] = []
    let clock = 0
    const coordinator = new WakeCoordinator<Node>({
      config: () => ({}), readRssBytes: () => 0, readLogSizeBytes: () => 0,
      startMaterialize: () => { log.push('materialize'); return Promise.resolve({ name: 'woken' }) },
    })
    const releaseDeps = {
      coordinator,
      nodeOf: id => nodes.get(id),
      isIdle: () => true,
      eventsOf: () => 3,
      seatQueues: () => ({ queued: 0, steered: 0 }),
      unloading,
      forget: id => { nodes.delete(id) },
      releaseIdleRuntime: async id => { nodes.delete(id); return { ok: true as const } },
      resume: async () => ({ name: 'resumed' }),
      log: message => { log.push(message) },
    }
    const deliver = (node: Node, text: string) => { delivered.push({ node: node.name, text, at: clock }); return true }
    const deliverDeps = {
      deliver,
      // What deliverableNode does: a member being unloaded is handed out to nobody.
      nodeOf: (id: string) => (unloading.has(id) ? undefined : nodes.get(id)),
      wakeForHandover: () => { log.push('wakeForHandover'); return 'started' },
    }
    return { nodes, unloading, delivered, log, coordinator, releaseDeps, deliverDeps, tick: () => { clock += 1 } }
  }

  it('a delivery that lands during the release is refused, and the team\'s resend runs once on the woken runtime', async () => {
    const h = harness()
    h.nodes.set('m', { name: 'before' })
    let resumes = 0
    h.releaseDeps.resume = async () => { resumes += 1; return { name: 'resumed' } }
    let finishTeardown: (ok: boolean) => void = () => {}
    const realRelease = h.releaseDeps.releaseIdleRuntime
    h.releaseDeps.releaseIdleRuntime = async id => { await new Promise<void>(r => { finishTeardown = () => r() }); return realRelease(id) }
    const turning = releaseMemberRuntime(h.releaseDeps, 'm')
    while (h.unloading.size === 0) await new Promise<void>(r => setImmediate(r))
    // Mid-release: the registry still answers with the disposing node, the slot is held.
    expect(h.nodes.get('m')).toBeDefined()
    expect(h.coordinator.hasInFlight('m')).toBe(true)
    h.tick()
    expect(deliverToMember(h.deliverDeps, 'm', 'turn during unload')).toBe(false)
    expect(h.delivered).toEqual([])
    expect(h.log).toEqual(['wakeForHandover'])
    finishTeardown(true)
    await expect(turning).resolves.toMatchObject({ ok: true })
    await new Promise<void>(r => setImmediate(r))
    // Nothing was put on a runtime behind the team's back, and nobody waited on the slot: it stays released.
    expect(h.delivered).toEqual([])
    expect(resumes).toBe(0)
    expect(h.nodes.has('m')).toBe(false)
    // The team sends the refused turn again: refused while the member is cold (the wake is nudged again) ...
    h.tick()
    expect(deliverToMember(h.deliverDeps, 'm', 'turn during unload')).toBe(false)
    expect(h.log).toEqual(['wakeForHandover', 'wakeForHandover'])
    // ... and taken once the wake has loaded it: the turn runs exactly once, on the woken runtime.
    h.nodes.set('m', { name: 'woken' })
    h.tick()
    expect(deliverToMember(h.deliverDeps, 'm', 'turn during unload')).toBe(true)
    expect(h.delivered).toEqual([{ node: 'woken', text: 'turn during unload', at: 3 }])
    h.coordinator.dispose()
  })

  it('a member whose session events cannot be counted is refused before anything is released', async () => {
    const h = harness()
    h.nodes.set('m', { name: 'before' })
    const released: string[] = []
    const forgotten: string[] = []
    h.releaseDeps.eventsOf = () => 0
    h.releaseDeps.releaseIdleRuntime = async id => { released.push(id); h.nodes.delete(id); return { ok: true as const } }
    h.releaseDeps.forget = id => { forgotten.push(id); h.nodes.delete(id) }
    await expect(releaseMemberRuntime(h.releaseDeps, 'm')).resolves.toEqual({ ok: false, reason: 'events-unknown' })
    expect(released).toEqual([])
    expect(forgotten).toEqual([])
    expect(h.nodes.get('m')).toEqual({ name: 'before' })
    expect(h.unloading.size).toBe(0)
    expect(h.coordinator.hasInFlight('m')).toBe(false)
    h.coordinator.dispose()
  })

  it('with nobody waiting the member stays released and the resume is never called', async () => {
    const h = harness()
    h.nodes.set('m', { name: 'before' })
    let resumes = 0
    h.releaseDeps.resume = async () => { resumes += 1; return { name: 'resumed' } }
    await expect(releaseMemberRuntime(h.releaseDeps, 'm')).resolves.toMatchObject({ ok: true })
    await new Promise<void>(r => setImmediate(r))
    expect(resumes).toBe(0)
    expect(h.nodes.has('m')).toBe(false)
    expect(h.coordinator.hasInFlight('m')).toBe(false)
    expect(h.unloading.size).toBe(0)
    h.coordinator.dispose()
  })

  it('after the slot is clear the turn takes the ordinary cold path: node absent, the member is woken for it', async () => {
    const h = harness()
    h.nodes.set('m', { name: 'before' })
    await releaseMemberRuntime(h.releaseDeps, 'm')
    // Released, slot clear. The node is gone, so this is no longer the held-slot case at all:
    // the delivery is refused for now and the cold wake is started, exactly as for any absent member.
    expect(h.coordinator.hasInFlight('m')).toBe(false)
    expect(deliverToMember(h.deliverDeps, 'm', 'late turn')).toBe(false)
    expect(h.log).toEqual(['wakeForHandover'])
    expect(h.delivered).toEqual([])
    h.coordinator.dispose()
  })

  it('a delivery while an ordinary wake is in flight is refused and nudges the wake; nothing is queued behind it', async () => {
    const h = harness()
    let finishWake: (node: Node) => void = () => {}
    const slow = new WakeCoordinator<Node>({
      config: () => ({}), readRssBytes: () => 0, readLogSizeBytes: () => 0,
      startMaterialize: () => new Promise<Node>(r => { finishWake = r }),
    })
    // Someone else's wake is genuinely in flight when the delivery arrives.
    const other = slow.enqueue('m', 'route', 'background')!
    expect(slow.hasInFlight('m')).toBe(true)
    expect(deliverToMember(h.deliverDeps, 'm', 'turn during wake')).toBe(false)
    expect(h.log).toEqual(['wakeForHandover'])
    finishWake({ name: 'woken' })
    await other
    await new Promise<void>(r => setImmediate(r))
    // The refused turn is the team's to resend; nothing else delivers it.
    expect(h.delivered).toEqual([])
    slow.dispose()
    h.coordinator.dispose()
  })
  it('the resume is bounded and reports the host failure instead of hanging a waiter', async () => {
    await expect(resumeReleasedMember(undefined, 'm', 10)).rejects.toThrow('sessionController unavailable')
    await expect(resumeReleasedMember({ resolveAgent: async () => ({ error: { message: 'resume refused' } }) }, 'm', 1_000)).rejects.toThrow('resume refused')
    await expect(resumeReleasedMember({ resolveAgent: async () => ({}) }, 'm', 1_000)).rejects.toThrow('did not return an agent')
    await expect(resumeReleasedMember({ resolveAgent: () => new Promise(() => {}) }, 'm', 10)).rejects.toThrow(new StillLoading(10))
    await expect(resumeReleasedMember({ resolveAgent: async () => ({ agent: { name: 'live' } }) }, 'm', 1_000)).resolves.toEqual({ name: 'live' })
  })
})
