// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AFTER, APART_MS, GoalPickup, PASSES, type GoalState } from '../../src/goal-pickup.ts'
import { collectIdleUnloadMembers, unloadBlockers } from '../../src/superagent/host/member-idle-unload.ts'
import { unattended } from '../../src/unattended.ts'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

interface SimSession {
  idle: boolean
  goal?: GoalState
  events: Array<{ type: string; seq: number; data?: unknown }>
  gone?: boolean
}

function makeHarness(startMs = 1_000_000) {
  vi.useFakeTimers()
  vi.setSystemTime(startMs)
  const sessions = new Map<string, SimSession>()
  const resumed: Array<{ id: string; ref: { id: string; revision: number }; at: number }> = []
  const audits: Array<Record<string, unknown>> = []
  let resumeError: Error | undefined
  let onResume: ((id: string, ref: { id: string; revision: number }) => void) | undefined

  const pickup = new GoalPickup({
    read: id => {
      const s = sessions.get(id)
      return s === undefined || s.gone ? undefined : { idle: s.idle, goal: s.goal, events: s.events }
    },
    resume: (id, ref) => {
      if (resumeError !== undefined) throw resumeError
      resumed.push({ id, ref, at: Date.now() })
      const s = sessions.get(id)
      if (s?.goal !== undefined) s.goal = { ...s.goal, revision: s.goal.revision + 1, activation: 'armed' }
      onResume?.(id, ref)
    },
    audit: row => { audits.push(row) },
  })

  const add = (id: string, goalId = 'g-1', revision = 1): SimSession => {
    const s: SimSession = { idle: true, goal: { id: goalId, revision, phase: 'active', activation: 'armed' }, events: [] }
    sessions.set(id, s)
    return s
  }

  const startTurn = (id: string): number => {
    const s = sessions.get(id)!
    const seq = s.events.length
    s.idle = false
    s.events.push({ type: 'turn/start', seq })
    pickup.began(id)
    return seq
  }

  const endTurn = (id: string, reason: unknown, disarm = true): number => {
    const s = sessions.get(id)!
    const seq = s.events.length
    if (disarm && s.goal?.phase === 'active') s.goal = { ...s.goal, activation: 'disarmed' }
    s.events.push({ type: 'turn/end', seq, data: { reason } })
    s.idle = true
    pickup.ended(id, seq, reason)
    return seq
  }

  const errReason = (code?: string) => ({ kind: 'error', error: code === undefined ? {} : { code } })

  return {
    sessions, resumed, audits, pickup, add, startTurn, endTurn, errReason,
    setResumeError: (e: Error | undefined) => { resumeError = e },
    setOnResume: (fn: typeof onResume) => { onResume = fn },
  }
}

describe('GoalPickup', () => {
  it('retries at 2, 5, 15 minutes, writes audit lines, and stops with over:true after 3 failed tries', () => {
    const t0 = 1_000_000
    const h = makeHarness(t0)
    const id = 'session-aaaaaaaa11112222'
    h.add(id, 'goal-1', 1)

    expect(AFTER).toEqual([2 * 60_000, 5 * 60_000, 15 * 60_000])
    expect(APART_MS).toBe(30_000)
    expect(h.pickup.told(id)).toBeUndefined()

    // Break #1 -> wait 2 minutes
    h.startTurn(id)
    expect(h.pickup.told(id)).toBeUndefined()
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)).toEqual({ times: 0, next: t0 + 2 * 60_000 })

    vi.advanceTimersByTime(2 * 60_000 - 1)
    expect(h.resumed).toHaveLength(0)

    vi.advanceTimersByTime(1)
    expect(h.resumed).toEqual([{ id, ref: { id: 'goal-1', revision: 1 }, at: t0 + 2 * 60_000 }])
    expect(h.audits).toEqual([{ action: 'goal-resume', by: 'a2a-net', session: id, goal: 'goal-1', attempt: 1, ok: true }])
    expect(h.pickup.told(id)).toEqual({ times: 1, at: t0 + 2 * 60_000 })

    // Break #2 -> wait 5 minutes
    const t1 = Date.now()
    h.startTurn(id)
    h.endTurn(id, h.errReason('TIMEOUT'))
    expect(h.pickup.told(id)).toEqual({ times: 1, at: t0 + 2 * 60_000, next: t1 + 5 * 60_000 })

    vi.advanceTimersByTime(5 * 60_000 - 1)
    expect(h.resumed).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(h.resumed[1]).toEqual({ id, ref: { id: 'goal-1', revision: 2 }, at: t1 + 5 * 60_000 })
    expect(h.audits[1]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: id, goal: 'goal-1', attempt: 2, ok: true })

    // Break #3 -> wait 15 minutes
    const t2 = Date.now()
    h.startTurn(id)
    h.endTurn(id, h.errReason('TRANSPORT'))
    expect(h.pickup.told(id)).toEqual({ times: 2, at: t1 + 5 * 60_000, next: t2 + 15 * 60_000 })

    vi.advanceTimersByTime(15 * 60_000)
    expect(h.resumed[2]).toEqual({ id, ref: { id: 'goal-1', revision: 3 }, at: t2 + 15 * 60_000 })
    expect(h.audits[2]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: id, goal: 'goal-1', attempt: 3, ok: true })

    // Break #4 (after 3 tries) -> stop and mark over: true
    h.startTurn(id)
    h.endTurn(id, h.errReason('STREAM_CLOSED'))
    expect(h.pickup.told(id)).toEqual({ times: 3, at: t2 + AFTER[2]!, over: true })

    vi.advanceTimersByTime(60 * 60_000)
    expect(h.resumed).toHaveLength(3)
    expect(h.audits).toHaveLength(3)
  })

  it('resets count to 0 when a resumed turn completes normally', () => {
    const h = makeHarness(2_000_000)
    const id = 'session-bbbbbbbb33334444'
    h.add(id, 'goal-2', 1)

    // Fail twice, succeed on 3rd round
    h.startTurn(id); h.endTurn(id, h.errReason('SERVER'))
    vi.advanceTimersByTime(AFTER[0]!)
    h.startTurn(id); h.endTurn(id, h.errReason('RATE_LIMIT'))
    vi.advanceTimersByTime(AFTER[1]!)
    expect(h.pickup.told(id)?.times).toBe(2)

    h.startTurn(id)
    h.endTurn(id, { kind: 'completed' }, false)
    expect(h.pickup.told(id)).toBeUndefined()

    // Next break starts fresh at 2 minutes, not 15 minutes
    const tFresh = Date.now()
    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)).toEqual({ times: 0, next: tFresh + AFTER[0]! })
  })

  it('accepts every transient PASSES code and ignores non-PASSES errors and non-error stops', () => {
    for (const code of PASSES) {
      const h = makeHarness(3_000_000)
      const id = `session-${code}`
      h.add(id)
      h.startTurn(id)
      h.endTurn(id, h.errReason(code))
      expect(h.pickup.told(id)?.next).toBe(3_000_000 + AFTER[0]!)
      vi.advanceTimersByTime(AFTER[0]!)
      expect(h.resumed).toHaveLength(1)
    }

    const ignoredReasons: unknown[] = [
      { kind: 'error', error: { code: 'QUOTA_EXHAUSTED' } },
      { kind: 'error', error: { code: 'AUTH_ERROR' } },
      { kind: 'error', error: { code: 'INVALID_REQUEST' } },
      { kind: 'error', error: {} },
      { kind: 'aborted', reason: { kind: 'user' } },
      { kind: 'aborted', reason: { kind: 'disposed' } },
      { kind: 'interrupted' },
      { kind: 'max-tokens' },
    ]
    for (const reason of ignoredReasons) {
      const h = makeHarness(3_000_000)
      const id = 'session-ignored'
      h.add(id)
      h.startTurn(id)
      h.endTurn(id, reason)
      expect(h.pickup.told(id)).toBeUndefined()
      vi.advanceTimersByTime(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }
  })

  it('does not touch goals that were not armed at turn/start or changed phase mid-turn', () => {
    for (const goal of [
      undefined,
      { id: 'g', revision: 1, phase: 'active', activation: 'disarmed' },
      { id: 'g', revision: 1, phase: 'paused', activation: 'disarmed' },
      { id: 'g', revision: 1, phase: 'blocked', activation: 'disarmed' },
      { id: 'g', revision: 1, phase: 'complete', activation: 'disarmed' },
    ]) {
      const h = makeHarness(4_000_000)
      const s = h.add('s1')
      s.goal = goal
      h.startTurn('s1')
      h.endTurn('s1', h.errReason('SERVER'), false)
      expect(h.pickup.told('s1')).toBeUndefined()
      vi.advanceTimersByTime(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }

    // Started armed, then paused/completed mid-turn before error
    for (const endPhase of ['paused', 'complete', 'blocked']) {
      const h = makeHarness(4_000_000)
      const s = h.add('s2')
      h.startTurn('s2')
      s.goal = { ...s.goal!, phase: endPhase, activation: 'disarmed' }
      h.endTurn('s2', h.errReason('SERVER'), false)
      expect(h.pickup.told('s2')).toBeUndefined()
      vi.advanceTimersByTime(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }
  })

  it('staggers concurrent sessions on the same host by at least 30 seconds', () => {
    const t0 = 5_000_000
    const h = makeHarness(t0)
    h.add('s-a', 'ga', 1); h.add('s-b', 'gb', 1); h.add('s-c', 'gc', 1)

    h.startTurn('s-a'); h.startTurn('s-b'); h.startTurn('s-c')
    h.endTurn('s-a', h.errReason('SERVER'))
    h.endTurn('s-b', h.errReason('SERVER'))
    h.endTurn('s-c', h.errReason('SERVER'))

    expect(h.pickup.told('s-a')?.next).toBe(t0 + AFTER[0]!)
    expect(h.pickup.told('s-b')?.next).toBe(t0 + AFTER[0]! + APART_MS)
    expect(h.pickup.told('s-c')?.next).toBe(t0 + AFTER[0]! + 2 * APART_MS)

    vi.advanceTimersByTime(AFTER[0]!)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a'])

    vi.advanceTimersByTime(APART_MS - 1)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a'])

    vi.advanceTimersByTime(1)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a', 's-b'])

    vi.advanceTimersByTime(APART_MS)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a', 's-b', 's-c'])
  })

  it('aborts and forgets before resuming when owner spoke, paused, switched goal, bumped revision, or session is busy/gone', () => {
    const cases: Array<{ name: string; mutate: (s: SimSession, h: ReturnType<typeof makeHarness>) => void }> = [
      { name: 'owner spoke (user/message after turn/end)', mutate: s => { s.events.push({ type: 'user/message', seq: s.events.length }) } },
      { name: 'new turn started (turn/start after turn/end)', mutate: s => { s.events.push({ type: 'turn/start', seq: s.events.length }) } },
      { name: 'another turn ended (newer turn/end seq)', mutate: s => { s.events.push({ type: 'turn/end', seq: s.events.length }) } },
      { name: 'owner paused goal', mutate: s => { s.goal = { ...s.goal!, phase: 'paused' } } },
      { name: 'goal switched to another id', mutate: s => { s.goal = { ...s.goal!, id: 'g-other' } } },
      { name: 'goal revision changed', mutate: s => { s.goal = { ...s.goal!, revision: s.goal!.revision + 1 } } },
      { name: 'goal already armed', mutate: s => { s.goal = { ...s.goal!, activation: 'armed' } } },
      { name: 'session busy', mutate: s => { s.idle = false } },
      { name: 'session gone/unloaded', mutate: s => { s.gone = true } },
    ]

    for (const c of cases) {
      const h = makeHarness(6_000_000)
      const s = h.add('s1', 'g-1', 1)
      h.startTurn('s1')
      h.endTurn('s1', h.errReason('SERVER'))
      expect(h.pickup.told('s1')?.next).toBeDefined()

      c.mutate(s, h)
      vi.advanceTimersByTime(AFTER[0]! + 10_000)
      expect(h.resumed, c.name).toHaveLength(0)
      expect(h.audits, c.name).toHaveLength(0)
      expect(h.pickup.told('s1'), c.name).toBeUndefined()
    }
  })

  it('tells of no try that will not come: the goal was changed, replaced or paused since the break', () => {
    const h = makeHarness(), broken = (id: string): SimSession => { const s = h.add(id); h.startTurn(id); h.endTurn(id, h.errReason('SERVER')); expect(h.pickup.told(id)).toMatchObject({ times: 0, next: expect.any(Number) }); return s }
    const changed = broken('changed'), replaced = broken('replaced'), paused = broken('paused')
    changed.goal = { ...changed.goal!, revision: 9 }; replaced.goal = { ...replaced.goal!, id: 'g-other' }; paused.goal = { ...paused.goal!, phase: 'paused' }
    expect(['changed', 'replaced', 'paused'].map(id => h.pickup.told(id))).toEqual([undefined, undefined, undefined])
  })

  it('leaves alone a goal that took the place of the running one in the turn that broke', () => {
    const h = makeHarness(), s = h.add('a')
    h.startTurn('a'); s.goal = { id: 'g-other', revision: 1, phase: 'active', activation: 'armed' }; h.endTurn('a', h.errReason('SERVER'))
    vi.advanceTimersByTime(AFTER[0]!)
    expect(h.resumed).toEqual([])
  })

  it('cancels pending timer immediately when a new turn begins while waiting', () => {
    const h = makeHarness(7_000_000)
    h.add('s1', 'g-1', 1)
    h.startTurn('s1'); h.endTurn('s1', h.errReason('SERVER'))
    expect(h.pickup.told('s1')?.next).toBeDefined()

    // Owner speaks -> new turn begins while goal is still disarmed
    h.startTurn('s1')
    expect(h.pickup.told('s1')).toBeUndefined()
    vi.advanceTimersByTime(AFTER[0]! + 10_000)
    expect(h.resumed).toHaveLength(0)
  })

  it('forgets on forget(id) and stops all timers on end()', () => {
    const h = makeHarness(8_000_000)
    h.add('s1'); h.add('s2')
    h.startTurn('s1'); h.endTurn('s1', h.errReason('SERVER'))
    h.startTurn('s2'); h.endTurn('s2', h.errReason('SERVER'))

    h.pickup.forget('s1')
    expect(h.pickup.told('s1')).toBeUndefined()
    expect(h.pickup.told('s2')?.next).toBeDefined()

    h.pickup.end()
    expect(h.pickup.told('s2')).toBeUndefined()
    vi.advanceTimersByTime(20 * 60_000)
    expect(h.resumed).toHaveLength(0)
  })

  it('records failed audit and stops after 3 failed resume calls', () => {
    const h = makeHarness(9_000_000)
    h.add('s1', 'g-err', 1)
    h.setResumeError(new Error('boom'))
    h.startTurn('s1'); h.endTurn('s1', h.errReason('SERVER'))

    vi.advanceTimersByTime(AFTER[0]!)
    expect(h.audits[0]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: 's1', goal: 'g-err', attempt: 1, ok: false, error: 'boom' })
    expect(h.pickup.told('s1')?.times).toBe(1)
    expect(h.pickup.told('s1')?.next).toBeDefined()

    vi.advanceTimersByTime(AFTER[1]!)
    expect(h.audits[1]?.attempt).toBe(2)
    expect(h.audits[1]?.ok).toBe(false)

    vi.advanceTimersByTime(AFTER[2]!)
    expect(h.audits[2]?.attempt).toBe(3)
    expect(h.pickup.told('s1')?.over).toBe(true)
    expect(h.pickup.told('s1')?.next).toBeUndefined()
  })

  it('keeps idle-unload goalRunning true while waiting for pickup and releases it once over or forgotten', () => {
    const h = makeHarness(10_000_000)
    const id = 'session-cccccccc11112222'
    const s = h.add(id)
    h.startTurn(id); h.endTurn(id, h.errReason('SERVER'))

    const collect = () => collectIdleUnloadMembers({
      sessions: () => [id],
      workloads: () => [],
      sessionOf: () => ({ status: 'idle' }),
      archived: () => false,
      materializing: () => false,
      unloading: () => false,
      seatQueues: () => ({ queued: 0, steered: 0 }),
      jobsService: undefined,
      goalsService: { get: () => s.goal },
      eventsOf: () => [{ time: 1_000 }],
      unsettled: () => false,
      subagentRunning: () => false,
      armedRelease: () => false,
      openInPage: () => false,
      loadedAtMs: () => 1_000,
      goalPickup: sid => h.pickup.told(sid)?.next !== undefined,
    })[0]!

    const waiting = collect()
    expect(waiting.goalRunning).toBe(true)
    expect(unloadBlockers(waiting, 20_000_000, 60_000)).toContain('goal-active')

    h.pickup.forget(id)
    const afterForget = collect()
    expect(afterForget.goalRunning).toBe(false)
    expect(unloadBlockers(afterForget, 20_000_000, 60_000)).toEqual([])
  })

  it('contains timer callback errors through the unattended wrapper without crashing', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(11_000_000)
    const warnings: unknown[][] = []
    let explode = false
    const events: Array<{ type: string; seq: number }> = [{ type: 'turn/start', seq: 0 }, { type: 'turn/end', seq: 1 }]
    const pickup = new GoalPickup({
      read: () => {
        if (explode) throw new Error('boom-in-timer')
        return { idle: true, goal: { id: 'g', revision: 1, phase: 'active', activation: 'armed' }, events }
      },
      resume: () => {},
      audit: () => {},
      run: (what, work) => unattended({ warn: (...args) => { warnings.push(args) } }, what, work),
    })
    pickup.began('s-boom')
    pickup.ended('s-boom', 1, { kind: 'error', error: { code: 'SERVER' } })
    explode = true
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0]?.[1])).toContain('a2a: goal pickup')
    expect(String(warnings[0]?.[2])).toContain('boom-in-timer')
  })
})
