// @vitest-environment node
/**
 * Real-host mesh tests for automatic goal pickup on transient model errors and host restarts:
 * - Transient error retries, stagger, reset on completion, queued words still picked up, mid-turn goal/changed.
 * - Direct owner words cancel pickup and drop store, while via/scheduled/deputy/tool-jobs still resume.
 * - Restart pickup (opt-in `goalPickupOnRestart: true`, default off with zero disk write):
 *   cold joined + unjoined sessions woken via `materializeOnce`, `turn/end (interrupted)` ignored,
 *   clean shutdown (`aborted` + `disposed`) keeps store, wake guard refusal & load failure audit single-word error
 *   while logging raw host text to plugin.log.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AFTER, AFTER_TURN_MS, APART_MS } from '../../src/goal-pickup.ts'
import { tmpHome } from './harness.ts'
import { HAS, host, known, words } from './owner-sessions.ts'

describe('goal pickup on a real host', () => {
  it('picks up a disarmed goal after two SERVER failures, completes on the third, and resets count to 0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const h = await host({})
    const OUTSIDE = 'session-cccccccc11112222'
    const out = h.begin(OUTSIDE)
    const goalsByAgent = new Map<unknown, { id: string; revision: number; objective: string; phase: string; activation: string; roundsStarted: number; maxGoalRounds: number }>([
      [h.has.agent, { id: 'g-main', revision: 1, objective: 'finish work', phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 }],
      [out.agent, { id: 'g-out', revision: 1, objective: 'outside work', phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 10 }],
    ])
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    ;(out.agent.session as unknown as { id: string }).id = OUTSIDE

    const modelOutcomes: Array<'SERVER' | 'completed'> = ['SERVER', 'SERVER', 'completed']
    let roundsRun = 0

    const runRound = (agent: { id: string; status: string; session: { id: string; events: unknown[] } }, outcome: 'SERVER' | 'completed') => {
      const g = goalsByAgent.get(agent)!
      g.roundsStarted += 1
      agent.status = 'running'
      const startEv = { type: 'turn/start', seq: agent.session.events.length, time: Date.now(), data: { turn: g.roundsStarted } }
      agent.session.events.push(startEv)
      h.node.ctx.emit('session/event', agent.session as never, startEv as never)

      const reason = outcome === 'SERVER' ? { kind: 'error', error: { code: 'SERVER', message: 'upstream 502' } } : { kind: 'completed' }
      if (outcome === 'SERVER') g.activation = 'disarmed'
      const endEv = { type: 'turn/end', seq: agent.session.events.length, time: Date.now(), data: { turn: g.roundsStarted, reason } }
      agent.session.events.push(endEv)
      agent.status = 'idle'
      h.node.ctx.emit('session/event', agent.session as never, endEv as never)
    }

    const resumeCalls: Array<{ session: string; id: string; revision: number }> = []
    h.node.ctx.provide('goals' as never, {
      get: (agent: unknown) => goalsByAgent.get(agent),
      resume: (agent: { id: string; status: string; session: { id: string; events: unknown[] } }, ref: { id: string; revision: number }) => {
        const g = goalsByAgent.get(agent)
        if (g === undefined || g.id !== ref.id || g.revision !== ref.revision || g.phase !== 'active' || g.activation !== 'disarmed') {
          throw new Error('stale or non-resumable goal')
        }
        resumeCalls.push({ session: agent.id, id: ref.id, revision: ref.revision })
        g.revision += 1
        g.activation = 'armed'
        if (agent === h.has.agent) {
          roundsRun += 1
          const nextOutcome = modelOutcomes.shift()
          if (nextOutcome !== undefined) runRound(agent, nextOutcome)
        }
      },
    } as never)

    const sessions = async () => await h.call('GET', 'user/sessions')
    const mainRow = async () => (await sessions()).sessions.find((r: { id: string }) => r.id === HAS)

    const t0 = Date.now()
    runRound(h.has.agent as never, modelOutcomes.shift()!)
    runRound(out.agent as never, 'SERVER')

    // Default goalPickupOnRestart is false -> no goal-pickup.json written to disk
    expect(existsSync(join(h.home, 'a2a', 'goal-pickup.json'))).toBe(false)

    const snap1 = await sessions()
    const row1 = snap1.sessions.find((r: { id: string }) => r.id === HAS)
    const out1 = snap1.outside.goals.find((r: { id: string }) => r.id === OUTSIDE)
    expect(row1.goal).toMatchObject({ id: 'g-main', state: 'stopped', why: 'disarmed', pickup: { times: 0, next: t0 + AFTER[0]! } })
    expect(out1.goal).toMatchObject({ id: 'g-out', state: 'stopped', why: 'disarmed', pickup: { times: 0, next: t0 + AFTER[0]! + APART_MS } })
    expect(h.has.heard()).toEqual([])

    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(roundsRun).toBe(1)
    expect(resumeCalls).toEqual([{ session: HAS, id: 'g-main', revision: 1 }])
    const row2 = await mainRow()
    expect(row2.goal).toMatchObject({ id: 'g-main', state: 'stopped', why: 'disarmed', pickup: { times: 1, at: t0 + AFTER[0]!, next: t0 + AFTER[0]! + AFTER[1]! } })

    await vi.advanceTimersByTimeAsync(APART_MS)
    expect(resumeCalls).toHaveLength(2)
    expect(resumeCalls[1]).toEqual({ session: OUTSIDE, id: 'g-out', revision: 1 })

    await vi.advanceTimersByTimeAsync(AFTER[1]! - APART_MS)
    expect(roundsRun).toBe(2)
    expect(resumeCalls[2]).toEqual({ session: HAS, id: 'g-main', revision: 2 })

    const row3 = await mainRow()
    expect(row3.goal).toEqual({ id: 'g-main', state: 'active', rounds: 3, maxRounds: 10 })
    expect(row3.goal).not.toHaveProperty('pickup')
    expect(h.has.heard()).toEqual([])

    const pickupAudits = h.audit().filter(row => row.action === 'goal-resume')
    expect(pickupAudits).toHaveLength(3)
    expect(pickupAudits[0]).toMatchObject({ action: 'goal-resume', by: 'a2a-net', session: HAS, goal: 'g-main', attempt: 1, ok: true })
    expect(pickupAudits[1]).toMatchObject({ action: 'goal-resume', by: 'a2a-net', session: OUTSIDE, goal: 'g-out', attempt: 1, ok: true })
    expect(pickupAudits[2]).toMatchObject({ action: 'goal-resume', by: 'a2a-net', session: HAS, goal: 'g-main', attempt: 2, ok: true })
  })

  it('goalPickup: false disables everything even when goalPickupOnRestart: true (no restart pickup, no file written)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const home = tmpHome()
    const h = await host({ home, goalPickup: false, goalPickupOnRestart: true } as never)
    const g = { id: 'g-off', revision: 1, objective: 'off', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn()
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)

    const sEv = { type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }
    h.has.agent.session.events.push(sEv)
    h.node.ctx.emit('session/event', h.has.agent.session as never, sEv as never)
    expect(existsSync(join(home, 'a2a', 'goal-pickup.json'))).toBe(false)
    g.activation = 'disarmed'
    const eEv = { type: 'turn/end', seq: 1, time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } }
    h.has.agent.session.events.push(eEv)
    h.has.agent.status = 'idle'
    h.node.ctx.emit('session/event', h.has.agent.session as never, eEv as never)

    const row = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(row.goal).toEqual({ id: 'g-off', state: 'stopped', why: 'disarmed', rounds: 1, maxRounds: 10 })
    expect(existsSync(join(home, 'a2a', 'goal-pickup.json'))).toBe(false)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(resume).not.toHaveBeenCalled()

    // Also pre-existing goal-pickup.json must NOT trigger restart pickup when goalPickup is false
    const home2 = known()
    writeFileSync(join(home2, 'a2a', 'goal-pickup.json'), JSON.stringify({ [HAS]: { goal: 'g-pre', at: Date.now() - 10_000 } }))
    const h2 = await host({ home: home2, stored: {}, goalPickup: false, goalPickupOnRestart: true } as never)
    const resume2 = vi.fn()
    h2.controller.resolveAgent = vi.fn(async () => ({ agent: h2.has.agent })) as never
    h2.node.ctx.provide('goals' as never, { get: () => ({ id: 'g-pre', revision: 1, phase: 'active', activation: 'disarmed' }), resume: resume2 } as never)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h2.controller.resolveAgent).not.toHaveBeenCalled()
    expect(resume2).not.toHaveBeenCalled()
  })

  it.each(['nothing happened', 'words wait in its queue', 'it was archived'])('picks up even when words wait in queue, but skips archived: %s', async what => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const h = await host({}), id = 'session-cccccccc11112222', out = h.begin(id), archived: string[] = [], resume = vi.fn()
    const g = { id: 'g-look', revision: 1, objective: 'work', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(out.agent.session as unknown as { id: string }).id = id
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === out.agent ? g : undefined, resume } as never)
    h.node.ctx.provide('workspaceRegistry' as never, { archivedSessionIds: archived } as never)
    const tell = (type: string, data: object): void => { const event = { type, seq: out.agent.session.events.length, time: Date.now(), data }; out.agent.session.events.push(event); h.node.ctx.emit('session/event', out.agent.session as never, event as never) }
    tell('turn/start', { turn: 1 }); g.activation = 'disarmed'; out.agent.status = 'idle'; tell('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } })
    if (what === 'words wait in its queue') out.put('next-turn', words('m-1', 'one more thing', 'user'))
    if (what === 'it was archived') archived.push(id)
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(resume).toHaveBeenCalledTimes(what === 'it was archived' ? 0 : 1)
  })

  it('picks up a goal armed mid-turn via goal/changed event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const h = await host({}), resume = vi.fn()
    let g: { id: string; revision: number; objective: string; phase: string; activation: string; roundsStarted: number; maxGoalRounds: number } | undefined
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)
    const tell = (type: string, data: object): void => { const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }; h.has.agent.session.events.push(ev); h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never) }

    tell('turn/start', { turn: 1 })
    g = { id: 'g-mid', revision: 1, objective: 'mid', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    h.node.ctx.emit('goal/changed' as never, { agent: h.has.agent } as never)
    g.activation = 'disarmed'
    h.has.agent.status = 'idle'
    tell('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } })

    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(resume).toHaveBeenCalledWith(h.has.agent, { id: 'g-mid', revision: 1 })
  })

  it('forgets a waiting pickup when the session is unloaded/disposed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const h = await host({})
    const g = { id: 'g-disp', revision: 1, objective: 'work', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn()
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)

    const sEv = { type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }
    h.has.agent.session.events.push(sEv)
    h.node.ctx.emit('session/event', h.has.agent.session as never, sEv as never)
    g.activation = 'disarmed'
    const eEv = { type: 'turn/end', seq: 1, time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } } }
    h.has.agent.session.events.push(eEv)
    h.has.agent.status = 'idle'
    h.node.ctx.emit('session/event', h.has.agent.session as never, eEv as never)

    const before = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(before.goal?.pickup?.next).toBeDefined()

    h.unload()
    h.load()
    const reloaded = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(reloaded.goal).not.toHaveProperty('pickup')
    await vi.advanceTimersByTimeAsync(AFTER[0]! + 10_000)
    expect(resume).not.toHaveBeenCalled()
  })

  it('resumes cold joined and unjoined sessions after restart, ignores interrupted during wake, and keeps store on clean shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const OUTSIDE = 'session-dddddddd44445555'
    const home = known()
    const t0 = Date.now()
    writeFileSync(join(home, 'a2a', 'goal-pickup.json'), JSON.stringify({
      [HAS]: { goal: 'g-joined', at: t0 - 30_000 },
      [OUTSIDE]: { goal: 'g-outside', at: t0 - 20_000 },
    }))

    const h = await host({ home, stored: {}, goalPickupOnRestart: true } as never)

    const goalsByAgent = new Map<unknown, { id: string; revision: number; objective: string; phase: string; activation: string; roundsStarted: number; maxGoalRounds: number }>()
    const resumeCalls: Array<{ session: string; id: string; revision: number }> = []
    h.node.ctx.provide('goals' as never, {
      get: (agent: unknown) => goalsByAgent.get(agent),
      resume: (agent: { id: string }, ref: { id: string; revision: number }) => {
        resumeCalls.push({ session: agent.id, id: ref.id, revision: ref.revision })
        const g = goalsByAgent.get(agent)
        if (g !== undefined) { g.revision += 1; g.activation = 'armed' }
      },
    } as never)

    const woken: string[] = []
    h.controller.list = async () => ({
      items: [
        { sessionId: HAS, projections: { values: { title: 'joined', goal: { id: 'g-joined', revision: 2, objective: 'j', phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 10 } } } },
        { sessionId: OUTSIDE, projections: { values: { title: 'unjoined', goal: { id: 'g-outside', revision: 5, objective: 'u', phase: 'active', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 10 } } } },
      ],
    }) as never
    h.controller.resolveAgent = vi.fn(async (sid: unknown) => {
      const id = String(sid)
      woken.push(id)
      const s = id === HAS ? (h.load(), h.has) : h.begin(id)
      s.agent.status = 'idle'
      ;(s.agent.session as unknown as { id: string }).id = id
      const g = id === HAS
        ? { id: 'g-joined', revision: 2, objective: 'j', phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 10 }
        : { id: 'g-outside', revision: 5, objective: 'u', phase: 'active', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 10 }
      goalsByAgent.set(s.agent, g)
      // Host emits turn/end (interrupted) while loading the session
      const ev = { type: 'turn/end', seq: 0, time: Date.now(), data: { turn: 1, reason: { kind: 'interrupted' } } }
      s.agent.session.events.push(ev)
      h.node.ctx.emit('session/event', s.agent.session as never, ev as never)
      return { agent: s.agent }
    }) as never

    // Cold joined + unjoined sessions surface pickup while waiting (GET /__dsh_a2a/join refreshes stored list)
    await fetch(`${h.node.baseUrl}/__dsh_a2a/join`)
    const snapCold = await h.call('GET', 'user/sessions')
    const coldJoined = snapCold.sessions.find((r: { id: string }) => r.id === HAS)
    const coldOut = snapCold.outside.goals.find((r: { id: string }) => r.id === OUTSIDE)
    expect(coldJoined?.goal?.pickup).toMatchObject({ times: 0, why: 'restart' })
    expect(coldOut?.goal?.pickup).toMatchObject({ times: 0, why: 'restart' })

    // First session wakes and resumes at +0ms
    await vi.advanceTimersByTimeAsync(0)
    expect(woken).toEqual([HAS])
    expect(resumeCalls).toEqual([{ session: HAS, id: 'g-joined', revision: 2 }])

    // Second (unjoined) session wakes 30s later and resumes
    await vi.advanceTimersByTimeAsync(APART_MS)
    expect(woken).toEqual([HAS, OUTSIDE])
    expect(resumeCalls).toEqual([
      { session: HAS, id: 'g-joined', revision: 2 },
      { session: OUTSIDE, id: 'g-outside', revision: 5 },
    ])

    // clean shutdown (aborted + disposed) keeps goal-pickup.json record intact
    const sEv = { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 2 } }
    h.has.agent.session.events.push(sEv)
    h.node.ctx.emit('session/event', h.has.agent.session as never, sEv as never)
    const dEv = { type: 'turn/end', seq: 2, time: Date.now(), data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }
    h.has.agent.session.events.push(dEv)
    h.node.ctx.emit('session/event', h.has.agent.session as never, dEv as never)
    h.unload()

    const persisted = JSON.parse(readFileSync(join(h.home, 'a2a', 'goal-pickup.json'), 'utf8')) as Record<string, { goal: string; resumes?: number[] }>
    expect(persisted[HAS]?.goal).toBe('g-joined')
    expect(persisted[OUTSIDE]?.goal).toBe('g-outside')
    expect(persisted[HAS]?.resumes).toHaveLength(1)
  })

  it('audits single-word guard reason or load-failed on wake refusal and logs raw host error to plugin.log', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const EXCLUDED = 'session-eeeeeeee55556666'
    const BROKEN = 'session-ffffffff66667777'
    const home = tmpHome()
    const t0 = Date.now()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'goal-pickup.json'), JSON.stringify({
      [EXCLUDED]: { goal: 'g-ex', at: t0 - 10_000 },
      [BROKEN]: { goal: 'g-br', at: t0 - 10_000 },
    }))

    const h = await host({ home, goalPickupOnRestart: true, wakeExcludeSessions: [EXCLUDED] } as never)
    h.controller.resolveAgent = vi.fn(async () => ({ error: { message: 'corrupt jsonl at byte 4096' } })) as never

    await vi.advanceTimersByTimeAsync(APART_MS + 1_000)

    const audits = h.audit().filter(r => r.action === 'goal-resume')
    expect(audits).toHaveLength(2)
    const exAudit = audits.find(r => r.session === EXCLUDED)
    const brAudit = audits.find(r => r.session === BROKEN)
    expect(exAudit).toMatchObject({ goal: 'g-ex', ok: false, why: 'restart', error: 'excluded' })
    expect(brAudit).toMatchObject({ goal: 'g-br', ok: false, why: 'restart', error: 'load-failed' })
    const pluginLog = readFileSync(join(home, 'a2a', 'plugin.log'), 'utf8')
    expect(pluginLog).toContain('excluded')
    expect(pluginLog).toContain('corrupt jsonl at byte 4096')
  })

  it('hears its model answer: still so 2 minutes after the goal was taken up, the next break is counted from the start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const h = await host({}), resume = vi.fn(() => { g.activation = 'armed' })
    const g = { id: 'g-long', revision: 1, objective: 'long work', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)
    const tell = (type: string, data: object): void => { const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }; h.has.agent.session.events.push(ev); h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never) }
    for (const answers of [false, true, false]) {
      tell('turn/start', { turn: 1 }); await vi.advanceTimersByTimeAsync(AFTER[0]!)
      if (answers) tell('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'on it' }] } })
      g.activation = 'disarmed'; h.has.agent.status = 'idle'; tell('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } })
      await vi.advanceTimersByTimeAsync(AFTER[0]!)
    }
    // Broke off, broke off again after it had answered for so long, and once more without an answer.
    expect(resume).toHaveBeenCalledTimes(2)
    expect((await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS).goal.pickup).toMatchObject({ times: 1, next: Date.now() - AFTER[0]! + AFTER[1]! })
  })

  it('resumes in 1s after a followup or deputy turn completes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const h = await host({})
    const g = { id: 'g-f', revision: 1, objective: 'work', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn()
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)
    const tell = (type: string, data: object): void => { const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }; h.has.agent.session.events.push(ev); h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never) }

    tell('turn/start', { turn: 1 })
    g.activation = 'disarmed'; h.has.agent.status = 'idle'
    tell('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } })

    h.has.agent.status = 'running'
    tell('turn/start', { turn: 2 })
    tell('user/message', { content: [{ type: 'text', text: 'job done' }], source: { kind: 'tool-jobs' } })
    h.has.agent.status = 'idle'
    tell('turn/end', { turn: 2, reason: { kind: 'completed' } })

    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(resume).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledWith(h.has.agent, { id: 'g-f', revision: 1 })
  })

  it('direct owner user/message cancels pickup & drops store, while via/scheduled/deputy still resume', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const home = tmpHome()
    const h = await host({ home, goalPickupOnRestart: true } as never)
    const g = { id: 'g-49', revision: 1, objective: 'work', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn(() => { g.revision += 1; g.activation = 'armed' })
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume } as never)
    const tell = (type: string, data: object): void => { const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }; h.has.agent.session.events.push(ev); h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never) }

    // Break #1 -> deputy via message -> resumes after turn completes
    tell('turn/start', { turn: 1 })
    g.activation = 'disarmed'; h.has.agent.status = 'idle'
    tell('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'SERVER' } } })

    h.has.agent.status = 'running'
    tell('turn/start', { turn: 2 })
    tell('user/message', { content: [{ type: 'text', text: 'go on' }], source: { kind: 'user', speaker: { via: 'deputy' } } })
    h.has.agent.status = 'idle'
    tell('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(resume).toHaveBeenCalledTimes(1)

    // Break #2 -> scheduled user prompt -> resumes after turn completes
    tell('turn/start', { turn: 3 })
    g.activation = 'disarmed'; h.has.agent.status = 'idle'
    tell('turn/end', { turn: 3, reason: { kind: 'error', error: { code: 'SERVER' } } })

    h.has.agent.status = 'running'
    tell('turn/start', { turn: 4 })
    tell('user/message', { content: [{ type: 'text', text: 'tick' }], source: { kind: 'user', scheduled: { id: 's1' } } })
    h.has.agent.status = 'idle'
    tell('turn/end', { turn: 4, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(resume).toHaveBeenCalledTimes(2)

    // Break #3 -> owner direct user/message -> stops pickup AND deletes store
    tell('turn/start', { turn: 5 })
    g.activation = 'disarmed'; h.has.agent.status = 'idle'
    tell('turn/end', { turn: 5, reason: { kind: 'error', error: { code: 'SERVER' } } })
    expect(JSON.parse(readFileSync(join(home, 'a2a', 'goal-pickup.json'), 'utf8'))).toHaveProperty(HAS)

    h.has.agent.status = 'running'
    tell('turn/start', { turn: 6 })
    tell('user/message', { content: [{ type: 'text', text: 'hold on' }], source: { kind: 'user' } })
    h.has.agent.status = 'idle'
    tell('turn/end', { turn: 6, reason: { kind: 'completed' } })

    const row = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(row.goal).not.toHaveProperty('pickup')
    expect(JSON.parse(readFileSync(join(home, 'a2a', 'goal-pickup.json'), 'utf8'))).not.toHaveProperty(HAS)
    await vi.advanceTimersByTimeAsync(AFTER[0]! + AFTER_TURN_MS)
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it('lets a goal rest when its model says there is nothing to do, and goes on at the time it named', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const home = tmpHome()
    const h = await host({ home, goalPickupOnRestart: true } as never)
    const OUTSIDE = 'session-cccccccc11112222', out = h.begin(OUTSIDE)
    const goal = (id: string) => ({ id, revision: 1, objective: 'watch the other side', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 })
    const goals = new Map<unknown, ReturnType<typeof goal>>([[h.has.agent, goal('g-wait')], [out.agent, goal('g-out')]])
    ;(h.has.agent.session as unknown as { id: string }).id = HAS; (out.agent.session as unknown as { id: string }).id = OUTSIDE
    const resume = vi.fn((agent: unknown) => { const g = goals.get(agent)!; g.revision += 1; g.activation = 'armed' }), disarm = vi.fn((agent: unknown) => { goals.get(agent)!.activation = 'disarmed' })
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => goals.get(agent), resume, disarm } as never)
    const tell = (type: string, data: object, agent = h.has.agent): void => { const ev = { type, seq: agent.session.events.length, time: Date.now(), data }; agent.session.events.push(ev); h.node.ctx.emit('session/event', agent.session as never, ev as never) }
    const rest = async (minutes: number, agent: unknown = h.has.agent) => await h.node.ctx.tools.get('a2a_goal_rest')!.execute({ minutes }, { signal: new AbortController().signal, agent } as never) as { ok: boolean; until?: string; error?: string; next?: string }
    const row = async () => (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)

    // No round of its goal is going on.
    expect(await rest(15)).toMatchObject({ ok: false, error: 'no further round of a goal would begin in this session' })

    tell('turn/start', { turn: 1 })
    const t0 = Date.now()
    expect(await rest(61)).toMatchObject({ ok: false, error: 'minutes must be 5 to 60' })
    expect(await rest(15)).toEqual({ ok: true, until: new Date(t0 + 15 * 60_000).toISOString() })
    // Until its turn is over nothing is held.
    expect(disarm).not.toHaveBeenCalled()
    tell('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // In the same tick: the host's own next round would begin as soon as the session is idle.
    expect(disarm).toHaveBeenCalledTimes(1)
    h.has.agent.status = 'idle'

    // One that has not joined may do the same.
    tell('turn/start', { turn: 1 }, out.agent as never); expect(await rest(60, out.agent)).toMatchObject({ ok: true }); tell('turn/end', { turn: 1, reason: { kind: 'completed' } }, out.agent as never)
    out.agent.status = 'idle'

    const pickup = { times: 0, at: t0, next: t0 + 15 * 60_000, why: 'rest' }
    expect((await row()).goal).toEqual({ id: 'g-wait', state: 'active', rounds: 1, maxRounds: 10, pickup })
    expect((await h.call('GET', 'user/sessions')).outside.goals.find((r: { id: string }) => r.id === OUTSIDE).goal).toEqual({ id: 'g-out', state: 'active', rounds: 1, maxRounds: 10, pickup: { ...pickup, next: t0 + 60 * 60_000 } })
    // A restart in between would take it up again as any goal that was going on.
    expect(JSON.parse(readFileSync(join(home, 'a2a', 'goal-pickup.json'), 'utf8'))).toMatchObject({ [HAS]: { goal: 'g-wait' } })

    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    expect(resume).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(resume.mock.calls).toEqual([[h.has.agent, { id: 'g-wait', revision: 1 }]])
    expect((await row()).goal).toEqual({ id: 'g-wait', state: 'active', rounds: 1, maxRounds: 10 })
    expect(h.audit().filter(r => r.action === 'goal-resume')).toEqual([expect.objectContaining({ session: HAS, goal: 'g-wait', attempt: 1, ok: true, why: 'rest' })])

    // Three rounds in a row whose last tool call failed in the same way: held without being asked, and the words of that failure are told nowhere.
    const t1 = Date.now(), before = disarm.mock.calls.length
    for (const turn of [2, 3, 4]) {
      expect(disarm).toHaveBeenCalledTimes(before)
      tell('turn/start', { turn }); tell('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: 'c', isError: true, content: [{ type: 'text', text: `no way out after ${String(turn)} s` }] } }); tell('turn/end', { turn, reason: { kind: 'completed' } })
    }
    expect(disarm).toHaveBeenCalledTimes(before + 1)
    expect((await row()).goal).toEqual({ id: 'g-wait', state: 'active', rounds: 1, maxRounds: 10, pickup: { times: 0, at: t1, next: t1 + 15 * 60_000, why: 'same-error' } })
    expect(JSON.stringify([await h.call('GET', 'user/sessions'), h.audit()])).not.toContain('no way out')
    expect(h.has.heard()).toEqual([])
  })

  it('has no such tool where goals are not taken up again', async () => {
    const h = await host({ goalPickup: false } as never)
    expect(h.node.ctx.tools.get('a2a_goal_rest')).toBeUndefined()
    expect(h.node.ctx.tools.get('a2a_host_quiet')).toBeDefined()
  })
})
