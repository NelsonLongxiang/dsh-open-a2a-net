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
import { acts, AFTER, AFTER_TURN_MS, APART_MS, IDLE_REST, SAME_ERROR_REST, SAME_MARK_REST } from '../../src/goal-pickup.ts'
import { GOAL_OPEN_TEXT } from '../../src/goal-open.ts'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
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

  it('appends goal-open beside human messages while an active goal keeps running (including resting and goalPickup: false), and stops after pause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const home = tmpHome()
    const h = await host({ home } as never)
    let g: { id: string; revision: number; objective: string; phase: string; activation: string; roundsStarted: number; maxGoalRounds: number } | undefined =
      { id: 'g-open', revision: 1, objective: 'keep going', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn(() => { if (g) { g.revision += 1; g.activation = 'armed' } })
    const disarm = vi.fn(() => { if (g) g.activation = 'disarmed' })
    let throwOnGet = false
    const getGoal = vi.fn((agent: unknown) => { if (throwOnGet) throw new Error('goals store unreadable'); return agent === h.has.agent ? g : undefined })
    h.node.ctx.provide('goals' as never, { get: getGoal, resume, disarm } as never)

    const userMsg = (id: string, text: string, source: Record<string, unknown> = { kind: 'user' }): UserMessage =>
      ({ id: MessageId(id), role: 'user', content: [{ type: 'text', text }], source } as unknown as UserMessage)
    const preStep = async (messages: UserMessage[], base?: PreStepDecision): Promise<PreStepDecision> =>
      await (h.node.ctx as unknown as { waterfall(name: string, payload: unknown, fallback: () => Promise<PreStepDecision>): Promise<PreStepDecision> })
        .waterfall('agent/pre-step', { agent: h.has.agent, messages, turn: 1, step: 1, signal: new AbortController().signal }, async () => base ?? { kind: 'enter', messages })
    const tell = (type: string, data: object): void => { const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }; h.has.agent.session.events.push(ev); h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never) }

    // 1. Active armed goal + human message -> original first, exactly one goal-open behind; two human messages -> still one.
    const m1 = userMsg('m-1', '先停在这里'), m2 = userMsg('m-2', '谢谢')
    const d1 = await preStep([m1])
    expect(d1.kind).toBe('enter')
    expect((d1 as Extract<PreStepDecision, { kind: 'enter' }>).messages).toEqual([
      m1,
      { id: MessageId('goal-open-m-1'), role: 'user', content: [{ type: 'text', text: GOAL_OPEN_TEXT }], source: { kind: 'goal-open' } },
    ])
    const dTwo = await preStep([m1, m2]) as Extract<PreStepDecision, { kind: 'enter' }>
    expect(dTwo.messages).toHaveLength(3)
    expect(dTwo.messages.slice(0, 2)).toEqual([m1, m2])
    expect(dTwo.messages[2]?.source).toEqual({ kind: 'goal-open' })
    expect(dTwo.messages[2]?.id).toBe(MessageId('goal-open-m-2'))

    // 2. No goal, paused, complete, or rounds used up -> not appended.
    for (const bad of [undefined, { ...g, phase: 'paused' }, { ...g, phase: 'complete' }, { ...g, roundsStarted: 10, maxGoalRounds: 10 }]) {
      const saved = g; g = bad
      const d = await preStep([m1]) as Extract<PreStepDecision, { kind: 'enter' }>
      expect(d.messages).toEqual([m1])
      g = saved
    }

    // 3. Scheduled prompt, peer message, or goal round -> not appended.
    for (const nonHuman of [
      userMsg('sc-1', 'tick', { kind: 'user', scheduled: { id: 's1' } }),
      userMsg('pr-1', 'mail', { kind: 'a2a-relay' }),
      userMsg('gl-1', '<goal_round>', { kind: 'goal' }),
    ]) {
      const d = await preStep([nonHuman]) as Extract<PreStepDecision, { kind: 'enter' }>
      expect(d.messages).toEqual([nonHuman])
    }

    // 5. Reject passed through untouched (without touching goals.get); throwing goals.get logs a warning and lets the step enter without the notice.
    getGoal.mockClear()
    expect(await preStep([m1], { kind: 'reject' })).toEqual({ kind: 'reject' })
    expect(getGoal).not.toHaveBeenCalled()
    throwOnGet = true
    const dErr = await preStep([m1]) as Extract<PreStepDecision, { kind: 'enter' }>
    expect(dErr.messages).toEqual([m1])
    expect(readFileSync(join(home, 'a2a', 'plugin.log'), 'utf8')).toContain('goals store unreadable')
    throwOnGet = false

    // 4a. Resting via a2a_goal_rest (disarmed, pickup.next set) + human message -> still appended.
    tell('turn/start', { turn: 1 })
    const restRes = await h.node.ctx.tools.get('a2a_goal_rest')!.execute({ minutes: 30 }, { signal: new AbortController().signal, agent: h.has.agent } as never) as { ok: boolean }
    expect(restRes.ok).toBe(true)
    tell('turn/end', { turn: 1, reason: { kind: 'completed' } })
    h.has.agent.status = 'idle'
    expect(g.activation).toBe('disarmed')
    const dRest = await preStep([m1]) as Extract<PreStepDecision, { kind: 'enter' }>
    expect(dRest.messages).toHaveLength(2)
    expect(dRest.messages[1]?.source).toEqual({ kind: 'goal-open' })

    // 6. Model pauses goal -> goal/changed drops pending pickup; advancing 2 hours does not resume.
    g.phase = 'paused'
    h.node.ctx.emit('goal/changed' as never, { agent: h.has.agent } as never)
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(resume).not.toHaveBeenCalled()

    // 4b + 7. Resting via same-error -> appended; and a goal-open event neither triggers spoke nor resets same-error count.
    g.phase = 'active'; g.activation = 'armed'; g.revision += 1
    for (const turn of [2, 3]) {
      tell('turn/start', { turn })
      tell('user/message', { content: [{ type: 'text', text: GOAL_OPEN_TEXT }], source: { kind: 'goal-open' } })
      tell('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: 'c', isError: true, content: [{ type: 'text', text: 'same err 1' }] } })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
    }
    tell('turn/start', { turn: 4 })
    tell('tool/result', { turn: 4, step: 1, message: { role: 'tool', toolCallId: 'c', isError: true, content: [{ type: 'text', text: 'same err 2' }] } })
    tell('turn/end', { turn: 4, reason: { kind: 'completed' } })
    h.has.agent.status = 'idle'
    expect(g.activation).toBe('disarmed')
    const dSameErr = await preStep([m1]) as Extract<PreStepDecision, { kind: 'enter' }>
    expect(dSameErr.messages).toHaveLength(2)
    expect(dSameErr.messages[1]?.source).toEqual({ kind: 'goal-open' })

    // 7b. After a SERVER break, a goal-open user/message must not cancel pickup via spoke().
    g.activation = 'armed'; g.revision += 1
    tell('turn/start', { turn: 5 }); g.activation = 'disarmed'; h.has.agent.status = 'idle'
    tell('turn/end', { turn: 5, reason: { kind: 'error', error: { code: 'SERVER' } } })
    tell('user/message', { content: [{ type: 'text', text: GOAL_OPEN_TEXT }], source: { kind: 'goal-open' } })
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(resume).toHaveBeenCalledTimes(1)

    // Also works when goalPickup: false.
    const hOff = await host({ goalPickup: false } as never)
    const gOff = { id: 'g-off-open', revision: 1, objective: 'off', phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 5 }
    hOff.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === hOff.has.agent ? gOff : undefined } as never)
    const dOff = await (hOff.node.ctx as unknown as { waterfall(name: string, payload: unknown, fallback: () => Promise<PreStepDecision>): Promise<PreStepDecision> })
      .waterfall('agent/pre-step', { agent: hOff.has.agent, messages: [m1], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [m1] })) as Extract<PreStepDecision, { kind: 'enter' }>
    expect(dOff.messages).toHaveLength(2)
    expect(dOff.messages[1]?.source).toEqual({ kind: 'goal-open' })
  })

  it('rests a goal after two idle waiting rounds (30m then 60m), wakes early on input and resets count, and respects actions/errors/self-rest/last-round', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const h = await host({})
    const g = { id: 'g-idle', revision: 1, objective: 'wait on peer', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 20 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn(() => { g.revision += 1; g.activation = 'armed' })
    const disarm = vi.fn(() => { g.activation = 'disarmed' })
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume, disarm } as never)

    let turn = 0
    const tell = (type: string, data: object): void => {
      const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }
      h.has.agent.session.events.push(ev)
      h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never)
    }
    const toolDone = (name: string, args: unknown, isError = false, value: Record<string, unknown> = { ok: true }): void => {
      const exec = { callId: `c-${String(turn)}-${name}`, name, arguments: args, agent: h.has.agent, signal: new AbortController().signal }
      const result = isError ? { isError: true, content: [{ type: 'text', text: 'failed' }], error: { name: 'Error', code: 'ERR' } } : { isError: false, value, content: [{ type: 'text', text: 'ok' }] }
      h.node.ctx.emit('tools/result', exec as never, result as never)
    }
    const waitRound = (extra?: () => void): void => {
      turn += 1
      h.has.agent.status = 'running'
      tell('turn/start', { turn })
      tell('user/message', { content: [{ type: 'text', text: '<goal_round>' }], source: { kind: 'goal' } })
      extra?.()
      toolDone('selfcheck_conclude', { conclusion: 'waiting', ticket: g.id })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
      h.has.agent.status = 'idle'
    }
    const row = async () => (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)

    // 1. Two idle waiting rounds -> 30m rest with why:'rest'; next idle round -> 60m; next -> still 60m.
    waitRound()
    expect(disarm).toHaveBeenCalledTimes(0)
    const t30 = Date.now()
    waitRound()
    expect(disarm).toHaveBeenCalledTimes(1)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: t30, next: t30 + IDLE_REST[0]!, why: 'rest' })

    await vi.advanceTimersByTimeAsync(IDLE_REST[0]!)
    expect(resume).toHaveBeenCalledTimes(1)
    const t60a = Date.now()
    waitRound()
    expect(disarm).toHaveBeenCalledTimes(2)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: t60a, next: t60a + IDLE_REST[1]!, why: 'rest' })

    await vi.advanceTimersByTimeAsync(IDLE_REST[1]!)
    expect(resume).toHaveBeenCalledTimes(2)
    const t60b = Date.now()
    waitRound()
    expect(disarm).toHaveBeenCalledTimes(3)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: t60b, next: t60b + IDLE_REST[1]!, why: 'rest' })

    // 3. While resting, owner speaks or peer mail arrives -> wakes 1s after turn ends, idle count cleared (needs 2 rounds -> 30m again).
    for (const src of [{ kind: 'user' }, { kind: 'a2a-relay' }]) {
      turn += 1; h.has.agent.status = 'running'
      tell('turn/start', { turn })
      tell('user/message', { content: [{ type: 'text', text: 'update' }], source: src })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
      h.has.agent.status = 'idle'
      const beforeResume = resume.mock.calls.length
      await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
      expect(resume).toHaveBeenCalledTimes(beforeResume + 1)

      const beforeDisarm = disarm.mock.calls.length
      waitRound()
      expect(disarm).toHaveBeenCalledTimes(beforeDisarm) // only 1 idle round after wake
      const tAgain = Date.now()
      waitRound()
      expect(disarm).toHaveBeenCalledTimes(beforeDisarm + 1)
      expect((await row()).goal.pickup).toEqual({ times: 0, at: tAgain, next: tAgain + IDLE_REST[0]!, why: 'rest' })
    }

    // Wake back to armed and reset idle streak with a non-waiting round before case 2 tests.
    await vi.advanceTimersByTimeAsync(IDLE_REST[0]!)
    turn += 1; tell('turn/start', { turn }); tell('turn/end', { turn, reason: { kind: 'completed' } })

    // 2. Round 2 with file write (tool / workspace/changes / command), message send, continue, no waiting, or errored waiting -> no rest and resets count.
    const breakers: Array<() => void> = [
      () => { waitRound(() => { toolDone('write', { file_path: 'a.txt', content: 'x' }) }) },
      () => { waitRound(() => { tell('workspace/changes', { turn }) }) },
      () => { waitRound(() => { toolDone('bash', { command: 'git commit -m ok' }) }) },
      () => { waitRound(() => { toolDone('a2a_route', { to: 'team/x', text: 'hi' }) }) },
      () => {
        turn += 1; tell('turn/start', { turn }); toolDone('selfcheck_conclude', { conclusion: 'continue' }); tell('turn/end', { turn, reason: { kind: 'completed' } })
      },
      () => {
        turn += 1; tell('turn/start', { turn }); toolDone('read', { file_path: 'a.txt' }); tell('turn/end', { turn, reason: { kind: 'completed' } })
      },
      () => {
        turn += 1; tell('turn/start', { turn }); toolDone('selfcheck_conclude', { conclusion: 'waiting' }, true); tell('turn/end', { turn, reason: { kind: 'completed' } })
      },
      () => {
        turn += 1; tell('turn/start', { turn }); toolDone('selfcheck_conclude', { conclusion: 'waiting' }, false, { ok: false, error: 'missing wait target' }); tell('turn/end', { turn, reason: { kind: 'completed' } })
      },
      () => {
        waitRound(() => { tell('user/message', { content: [{ type: 'text', text: 'mail mid-turn' }], source: { kind: 'a2a-relay' } }) })
      },
    ]
    for (const runBreaker of breakers) {
      const before = disarm.mock.calls.length
      waitRound()
      runBreaker()
      expect(disarm).toHaveBeenCalledTimes(before)
      // Count was reset: one more idle round alone still does not rest.
      waitRound()
      expect(disarm).toHaveBeenCalledTimes(before)
      // Break the 1-round count cleanly before next iteration.
      turn += 1; tell('turn/start', { turn }); tell('turn/end', { turn, reason: { kind: 'completed' } })
    }

    // 4. Error rounds and idle rounds mixed never advance each other; early wake keeps same-error count intact.
    const errRound = (): void => {
      turn += 1; tell('turn/start', { turn })
      tell('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: 'e', isError: true, content: [{ type: 'text', text: 'err 1' }] } })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const beforeMix = disarm.mock.calls.length
    errRound(); errRound(); waitRound(); errRound(); waitRound()
    expect(disarm).toHaveBeenCalledTimes(beforeMix)
    // 3 identical errors -> 15m rest, early wake keeps error count -> next error rests 30m.
    errRound(); errRound(); errRound()
    expect(disarm).toHaveBeenCalledTimes(beforeMix + 1)
    expect((await row()).goal.pickup?.why).toBe('same-error')
    turn += 1; tell('turn/start', { turn }); tell('user/message', { content: [{ type: 'text', text: 'ping' }], source: { kind: 'a2a-relay' } }); tell('turn/end', { turn, reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    const tErr2 = Date.now()
    errRound()
    expect(disarm).toHaveBeenCalledTimes(beforeMix + 2)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: tErr2, next: tErr2 + SAME_ERROR_REST[1]!, why: 'same-error' })
    await vi.advanceTimersByTimeAsync(SAME_ERROR_REST[1]!)

    // 5. Model explicitly calls a2a_goal_rest({ minutes: 5 }) -> rests 5m, not 30m.
    waitRound()
    const tSelf = Date.now()
    const beforeSelf = disarm.mock.calls.length
    turn += 1; tell('turn/start', { turn })
    toolDone('selfcheck_conclude', { conclusion: 'waiting' })
    const restRes = await h.node.ctx.tools.get('a2a_goal_rest')!.execute({ minutes: 5 }, { signal: new AbortController().signal, agent: h.has.agent } as never) as { ok: boolean }
    expect(restRes.ok).toBe(true)
    tell('turn/end', { turn, reason: { kind: 'completed' } })
    expect(disarm).toHaveBeenCalledTimes(beforeSelf + 1)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: tSelf, next: tSelf + 5 * 60_000, why: 'rest' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    // 6. Last round (roundsStarted >= maxGoalRounds) -> does not disarm or rest; host closes it.
    g.roundsStarted = g.maxGoalRounds
    const beforeLast = disarm.mock.calls.length
    waitRound(); waitRound()
    expect(disarm).toHaveBeenCalledTimes(beforeLast)
  })

  it('acts() distinguishes mutating tools and write arguments from read-only and bookkeeping tools', () => {
    // Built-in file/git tools vs read-only/bookkeeping tools.
    for (const name of ['write', 'edit', 'multiedit', 'create_file', 'apply_patch', 'git_commit', 'present']) expect(acts(name, {}), name).toBe(true)
    for (const name of ['lesson_write', 'selfcheck_conclude', 'selfcheck_status', 'get_goal', 'skill', 'read', 'grep', 'glob', 'a2a_goal_rest']) {
      expect(acts(name, { text: 'deliverables writeFile UPDATE x' }), name).toBe(false)
    }
    // Plugin mutating/outbound tools vs plugin read-only tools.
    for (const name of ['a2a_route', 'a2a_report', 'a2a_file_send', 'a2a_ticket_report', 'superagent_reply', 'a2a_team_message', 'a2a_decision_decide', 'node_update_self']) {
      expect(acts(name, {}), name).toBe(true)
    }
    for (const name of ['a2a_whoami', 'a2a_teams', 'a2a_status', 'a2a_tasks', 'a2a_probe', 'a2a_host_quiet', 'a2a_task_read', 'a2a_file_grants', 'superagent_read', 'superagent_status', 'a2a_ticket_read']) {
      expect(acts(name, { query: 'deliverables' }), name).toBe(false)
    }
    // Progressive disclosure root tool `a2a`.
    expect(acts('a2a', { action: 'help' })).toBe(false)
    expect(acts('a2a', { domain: 'ticket', action: 'read' })).toBe(false)
    expect(acts('a2a', { domain: 'ticket', action: 'report', params: {} })).toBe(true)
    // MCP tool verbs vs read-only MCP tool names.
    for (const name of ['mcp__oa__create_ticket', 'mcp__db__updateRow', 'mcp__erp__delete_item', 'mcp__mail__send', 'mcp__crm__approve_order', 'mcp__kb__upsert_note', 'mcp__api__post_event', 'mcp__api__cancel_job', 'mcp__chat__reply']) {
      expect(acts(name, {}), name).toBe(true)
    }
    for (const name of ['mcp__oa__get_ticket', 'mcp__db__list_rows', 'mcp__erp__query_stock', 'mcp__api__offset_check', 'mcp__api__compute_sum']) {
      expect(acts(name, {}), name).toBe(false)
    }
    // Command/code write arguments vs read-only commands.
    for (const args of [
      { code: 'fs.writeFileSync("a.txt", "1")' },
      { command: 'git commit -m "fix"' },
      { command: 'git push origin main' },
      { command: 'sqlite3 db "INSERT INTO t VALUES (1)"' },
      { command: 'sqlite3 db "UPDATE t SET a=1"' },
      { command: 'sqlite3 db "CREATE TABLE t(id int)"' },
      { command: 'curl -s -X POST https://example.com/hook' },
      { command: 'curl --request DELETE https://example.com/item/1' },
      { code: 'call("a2a_send", {})' },
      { command: 'cp a.md deliverables/out.md' },
    ]) expect(acts('bash', args), JSON.stringify(args)).toBe(true)
    for (const args of [
      { command: 'git status' },
      { command: 'git log -n 5' },
      { command: 'curl -s https://example.com/health' },
      { command: 'sqlite3 db "SELECT * FROM t"' },
      { code: 'console.log(1 + 1)' },
    ]) expect(acts('bash', args), JSON.stringify(args)).toBe(false)
  })

  it('handles sample A (end-of-turn plugin selfcheck prompt), sample B (same-mark with acting tools), counterexamples, and one-shot wake-up hint through real index.ts listeners', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const home = tmpHome()
    const h = await host({ home, goalPickupOnRestart: true } as never)
    const g = { id: 'g-193', revision: 1, objective: '断点 rev112 继续核查', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 50 }
    ;(h.has.agent.session as unknown as { id: string }).id = HAS
    const resume = vi.fn(() => { g.revision += 1; g.activation = 'armed' })
    const disarm = vi.fn(() => { g.activation = 'disarmed' })
    h.node.ctx.provide('goals' as never, { get: (agent: unknown) => agent === h.has.agent ? g : undefined, resume, disarm } as never)

    // Register a test plugin on agent/pre-step that appends a `prompt-template-selfcheck` prompt when requested (just like the real self-check plugin).
    let injectSelfcheck = true
    h.node.ctx.on('agent/pre-step', async ({ messages }, next) => {
      const dec = await next()
      if (dec.kind === 'reject' || !injectSelfcheck) return dec
      if (messages.some(m => m.source.kind === 'goal')) {
        const prompt = { id: MessageId(`sc-${String(Date.now())}`), role: 'user', content: [{ type: 'text', text: '请完成收尾自检' }], source: { kind: 'prompt-template-selfcheck' } } as unknown as UserMessage
        return { ...dec, messages: [...dec.messages, prompt] }
      }
      return dec
    })

    let turn = 0
    const tell = (type: string, data: object): void => {
      const ev = { type, seq: h.has.agent.session.events.length, time: Date.now(), data }
      h.has.agent.session.events.push(ev)
      h.node.ctx.emit('session/event', h.has.agent.session as never, ev as never)
    }
    const preStep = async (messages: UserMessage[]): Promise<Extract<PreStepDecision, { kind: 'enter' }>> =>
      await (h.node.ctx as unknown as { waterfall(name: string, payload: unknown, fallback: () => Promise<PreStepDecision>): Promise<PreStepDecision> })
        .waterfall('agent/pre-step', { agent: h.has.agent, messages, turn, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages })) as Extract<PreStepDecision, { kind: 'enter' }>
    const toolDone = (name: string, args: unknown, value: Record<string, unknown> = { ok: true }): void => {
      const exec = { callId: `c-${String(turn)}-${name}`, name, arguments: args, agent: h.has.agent, signal: new AbortController().signal }
      h.node.ctx.emit('tools/result', exec as never, { isError: false, value, content: [{ type: 'text', text: 'ok' }] } as never)
    }
    const sayAssistant = (text: string): void => {
      tell('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
    }
    const goalMsg = (id: string, text = '<goal_round>目标原文：断点 rev112</goal_round>'): UserMessage =>
      ({ id: MessageId(id), role: 'user', content: [{ type: 'text', text }], source: { kind: 'goal' } } as unknown as UserMessage)
    const row = async () => (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)

    // --- Sample A: selfcheck_conclude(waiting) + plugin auto-injected `prompt-template-selfcheck` at end of every round ---
    const runSampleARound = async (): Promise<Extract<PreStepDecision, { kind: 'enter' }>> => {
      turn += 1; h.has.agent.status = 'running'
      const gm = goalMsg(`ga-${String(turn)}`)
      const dec = await preStep([gm])
      tell('turn/start', { turn })
      for (const m of dec.messages) tell('user/message', { content: m.content, source: m.source })
      toolDone('selfcheck_conclude', { conclusion: 'waiting', wake: '等上游，断点 r175', deadline: '20:00' })
      sayAssistant('本轮登记等待，断点 r175。')
      tell('user/message', { content: [{ type: 'text', text: '自检追问' }], source: { kind: 'prompt-template-selfcheck' } })
      tell('user/message', { content: [{ type: 'text', text: '定时提醒' }], source: { kind: 'user', scheduled: 'prompt-template' } })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
      h.has.agent.status = 'idle'
      return dec
    }

    await runSampleARound()
    expect(disarm).toHaveBeenCalledTimes(0)
    const tA1 = Date.now()
    await runSampleARound()
    expect(disarm).toHaveBeenCalledTimes(1)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: tA1, next: tA1 + IDLE_REST[0]!, why: 'rest' })

    // Advance 30m -> resumes; next round gets one-shot wake-up hint with source.kind = 'goal-open', and rests 60m after another waiting round.
    await vi.advanceTimersByTimeAsync(IDLE_REST[0]!)
    expect(resume).toHaveBeenCalledTimes(1)
    const tA2 = Date.now()
    const decA3 = await runSampleARound()
    const hintA3 = decA3.messages.find(m => m.source.kind === 'goal-open')
    expect(hintA3).toBeDefined()
    const hintA3Text = (hintA3!.content[0] as { text: string }).text
    expect(hintA3Text).toContain('歇了 30 分钟')
    expect(hintA3Text).toContain('只在等')
    expect(hintA3Text).toContain('update_goal')
    expect(hintA3Text).toContain('a2a_goal_rest')
    expect(disarm).toHaveBeenCalledTimes(2)
    expect((await row()).goal.pickup).toEqual({ times: 0, at: tA2, next: tA2 + IDLE_REST[1]!, why: 'rest' })
    await vi.advanceTimersByTimeAsync(IDLE_REST[1]!)

    // --- Sample B: acting tools every round + goal text has rev112 + tool result has rev999, assistant reports rev263 -> rests 15/30/60m ---
    injectSelfcheck = false
    const runSampleBRound = async (assistantText?: string, opts: { humanText?: string; toolResultText?: string } = {}): Promise<Extract<PreStepDecision, { kind: 'enter' }>> => {
      turn += 1; h.has.agent.status = 'running'
      const gm = goalMsg(`gb-${String(turn)}`, '<goal_round>长期目标：起始断点 rev112</goal_round>')
      const dec = await preStep([gm])
      tell('turn/start', { turn })
      for (const m of dec.messages) tell('user/message', { content: m.content, source: m.source })
      toolDone('write', { file_path: 'todo.md', content: 'updated' })
      tell('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: 't', isError: false, content: [{ type: 'text', text: opts.toolResultText ?? 'tool output 断点 rev999' }] } })
      if (opts.humanText !== undefined) tell('user/message', { content: [{ type: 'text', text: opts.humanText }], source: { kind: 'user' } })
      if (assistantText !== undefined) sayAssistant(assistantText)
      tell('user/message', { content: [{ type: 'text', text: '自检' }], source: { kind: 'prompt-template-selfcheck' } })
      tell('turn/end', { turn, reason: { kind: 'completed' } })
      h.has.agent.status = 'idle'
      return dec
    }

    // Consume the idle wake hint from Sample A on first B round, and run 3 rounds with rev263.
    const beforeB = disarm.mock.calls.length
    await runSampleBRound('跑完回归，当前断点：Rev 263，无新推进。')
    // Second step on the same resumed round has no second wake hint (one-shot).
    const decCheckOneShot = await preStep([goalMsg('gb-extra')])
    expect(decCheckOneShot.messages.some(m => m.source.kind === 'goal-open')).toBe(false)
    await runSampleBRound('再次核验，断点 rev263。')
    expect(disarm).toHaveBeenCalledTimes(beforeB)
    for (const delay of SAME_MARK_REST) {
      const tB = Date.now()
      await runSampleBRound('收尾：checkpoint rev 263。')
      expect(disarm).toHaveBeenCalledTimes(disarm.mock.calls.length)
      expect((await row()).goal.pickup).toEqual({ times: 0, at: tB, next: tB + delay, why: 'same-mark' })
      await vi.advanceTimersByTimeAsync(delay)
      const decNext = await preStep([goalMsg(`gb-woke-${String(delay)}`)])
      const wokeHint = decNext.messages.find(m => m.source.kind === 'goal-open')
      expect(wokeHint).toBeDefined()
      expect((wokeHint!.content[0] as { text: string }).text).toContain(`歇了 ${String(delay / 60_000)} 分钟`)
      expect((wokeHint!.content[0] as { text: string }).text).toContain('断点一直没往前走')
    }
    expect(disarm).toHaveBeenCalledTimes(beforeB + 3)

    // Mid-streak human message resets count to 0.
    const beforeHuman = disarm.mock.calls.length
    await runSampleBRound('断点 rev263', { humanText: '看看另一项' })
    await runSampleBRound('断点 rev263')
    await runSampleBRound('断点 rev263')
    expect(disarm).toHaveBeenCalledTimes(beforeHuman)

    // Counterexample 1: advancing checkpoints never rest.
    for (const m of ['r175', 'r176', 'r177', 'r178']) await runSampleBRound(`推进完成，断点 ${m}`)
    expect(disarm).toHaveBeenCalledTimes(beforeHuman)

    // Counterexample 2: mark changes then returns to old mark -> restarts from 1.
    await runSampleBRound('断点 r180')
    await runSampleBRound('断点 r180')
    await runSampleBRound('断点 r181')
    await runSampleBRound('断点 r180')
    await runSampleBRound('断点 r180')
    expect(disarm).toHaveBeenCalledTimes(beforeHuman)
    await runSampleBRound('断点 r180')
    expect(disarm).toHaveBeenCalledTimes(beforeHuman + 1)
    await vi.advanceTimersByTimeAsync(SAME_MARK_REST[0]!)

    // Counterexample 3: unmarked rounds in between still reach 3 and rest.
    const beforeGap = disarm.mock.calls.length
    await runSampleBRound('断点 r200')
    await runSampleBRound('这轮没提号')
    await runSampleBRound('断点 r200')
    await runSampleBRound('这轮也没提号')
    expect(disarm).toHaveBeenCalledTimes(beforeGap)
    await runSampleBRound('断点 r200')
    expect(disarm).toHaveBeenCalledTimes(beforeGap + 1)
    await vi.advanceTimersByTimeAsync(SAME_MARK_REST[0]!)

    // Counterexample 4: checkpoint only in goal prompt (rev112) or tool/result (rev999) never rests.
    const beforeNoise = disarm.mock.calls.length
    for (let i = 0; i < 4; i++) await runSampleBRound('这轮没报断点，只看工具结果', { toolResultText: '工具返回 断点 rev999' })
    expect(disarm).toHaveBeenCalledTimes(beforeNoise)

    // Checkpoint tokens never persist to goal-pickup.json, plugin.log, audit, or session list.
    const disk = existsSync(join(home, 'a2a', 'goal-pickup.json')) ? readFileSync(join(home, 'a2a', 'goal-pickup.json'), 'utf8') : ''
    const log = existsSync(join(home, 'a2a', 'plugin.log')) ? readFileSync(join(home, 'a2a', 'plugin.log'), 'utf8') : ''
    const blob = JSON.stringify([await h.call('GET', 'user/sessions'), h.audit(), disk, log])
    for (const token of ['rev263', 'r180', 'r200', 'rev112', 'rev999']) expect(blob).not.toContain(token)
  })
})
