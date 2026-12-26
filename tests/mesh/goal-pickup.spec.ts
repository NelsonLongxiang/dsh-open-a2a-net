// @vitest-environment node
/**
 * Real-host mesh test for automatic goal pickup on transient model errors:
 * - Model fails with SERVER twice, then completes on round 3 -> plugin resumes via ctx.goals.resume,
 *   writes audit lines, surfaces sessions[].goal.pickup & outside.goals[].goal.pickup, staggers 30s,
 *   and resets the counter on completion.
 * - `goalPickup: false` disables automatic pickup.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { AFTER, APART_MS } from '../../src/goal-pickup.ts'
import { HAS, host, words } from './owner-sessions.ts'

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
        // Simulate host goal-round-driver starting the next round with no prompt injected into inbox
        if (agent === h.has.agent) {
          roundsRun += 1
          const nextOutcome = modelOutcomes.shift()
          if (nextOutcome !== undefined) runRound(agent, nextOutcome)
        }
      },
    } as never)

    const sessions = async () => await h.call('GET', 'user/sessions')
    const mainRow = async () => (await sessions()).sessions.find((r: { id: string }) => r.id === HAS)

    // Both joined and outside sessions break with SERVER at the same instant
    const t0 = Date.now()
    runRound(h.has.agent as never, modelOutcomes.shift()!)
    runRound(out.agent as never, 'SERVER')

    const snap1 = await sessions()
    const row1 = snap1.sessions.find((r: { id: string }) => r.id === HAS)
    const out1 = snap1.outside.goals.find((r: { id: string }) => r.id === OUTSIDE)
    expect(row1.goal).toMatchObject({ id: 'g-main', state: 'stopped', why: 'disarmed', pickup: { times: 0, next: t0 + AFTER[0]! } })
    expect(out1.goal).toMatchObject({ id: 'g-out', state: 'stopped', why: 'disarmed', pickup: { times: 0, next: t0 + AFTER[0]! + APART_MS } })
    expect(h.has.heard()).toEqual([])

    // Advance 2 minutes -> try #1 fires for main (fails SERVER again -> schedules try #2 in 5 min)
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(roundsRun).toBe(1)
    expect(resumeCalls).toEqual([{ session: HAS, id: 'g-main', revision: 1 }])
    const row2 = await mainRow()
    expect(row2.goal).toMatchObject({ id: 'g-main', state: 'stopped', why: 'disarmed', pickup: { times: 1, at: t0 + AFTER[0]!, next: t0 + AFTER[0]! + AFTER[1]! } })

    // Advance 30s -> outside session picked up (staggered 30s apart)
    await vi.advanceTimersByTimeAsync(APART_MS)
    expect(resumeCalls).toHaveLength(2)
    expect(resumeCalls[1]).toEqual({ session: OUTSIDE, id: 'g-out', revision: 1 })

    // Advance remaining of 5 minutes -> try #2 fires for main, model succeeds -> count resets to 0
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

  it('does nothing when config goalPickup is false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })

    const h = await host({ goalPickup: false } as never)
    const g = { id: 'g-off', revision: 1, objective: 'off', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 10 }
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

    const row = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(row.goal).toEqual({ id: 'g-off', state: 'stopped', why: 'disarmed', rounds: 1, maxRounds: 10 })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(resume).not.toHaveBeenCalled()
  })

  it.each(['nothing happened', 'words wait in its queue', 'it was archived'])('looks at the session again right before a try: %s', async what => {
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
    expect(resume).toHaveBeenCalledTimes(what === 'nothing happened' ? 1 : 0)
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

    // Unload (disposed) then reload on the same session id: old waiting timer must already be forgotten
    h.unload()
    h.load()
    const reloaded = (await h.call('GET', 'user/sessions')).sessions.find((r: { id: string }) => r.id === HAS)
    expect(reloaded.goal).not.toHaveProperty('pickup')
    await vi.advanceTimersByTimeAsync(AFTER[0]! + 10_000)
    expect(resume).not.toHaveBeenCalled()
  })
})
