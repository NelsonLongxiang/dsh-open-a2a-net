// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AFTER, AFTER_TURN_MS, APART_MS, BUSY_MS, GoalPickup, isOwnerSpoke, PASSES,
  RESTART_COOLDOWN_MS, RESTART_MAX_AGE_MS, RESTART_MAX_IN_WINDOW,
  type GoalPickupRecord, type GoalState,
} from '../../src/goal-pickup.ts'
import { collectIdleUnloadMembers, unloadBlockers } from '../../src/superagent/host/member-idle-unload.ts'
import { unattended } from '../../src/unattended.ts'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

interface SimSession {
  idle: boolean
  goal?: GoalState
  gone?: boolean
}

function makeHarness(
  startMs = 1_000_000,
  opts: {
    store?: Map<string, GoalPickupRecord>
    wake?: (id: string) => Promise<string | undefined>
  } = {},
) {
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
      return s === undefined || s.gone ? undefined : { idle: s.idle, goal: s.goal }
    },
    resume: (id, ref) => {
      if (resumeError !== undefined) throw resumeError
      resumed.push({ id, ref, at: Date.now() })
      const s = sessions.get(id)
      if (s?.goal !== undefined) s.goal = { ...s.goal, revision: s.goal.revision + 1, activation: 'armed' }
      onResume?.(id, ref)
    },
    audit: row => { audits.push(row) },
    ...(opts.store !== undefined ? { store: opts.store } : {}),
    ...(opts.wake !== undefined ? { wake: opts.wake } : {}),
  })

  const add = (id: string, goalId = 'g-1', revision = 1): SimSession => {
    const s: SimSession = { idle: true, goal: { id: goalId, revision, phase: 'active', activation: 'armed' } }
    sessions.set(id, s)
    return s
  }

  const startTurn = (id: string): void => {
    const s = sessions.get(id)!
    s.idle = false
    pickup.began(id)
  }

  const endTurn = (id: string, reason: unknown, disarm = true): void => {
    const s = sessions.get(id)!
    if (disarm && s.goal?.phase === 'active') s.goal = { ...s.goal, activation: 'disarmed' }
    s.idle = true
    pickup.ended(id, reason)
  }

  const errReason = (code?: string) => ({ kind: 'error', error: code === undefined ? {} : { code } })

  return {
    sessions, resumed, audits, pickup, add, startTurn, endTurn, errReason,
    setResumeError: (e: Error | undefined) => { resumeError = e },
    setOnResume: (fn: typeof onResume) => { onResume = fn },
  }
}

describe('GoalPickup', () => {
  it('retries 5 consecutive breaks at 2, 5, 15, 30, 60 minutes and stops with over:true after 10 tries', async () => {
    const t0 = 1_000_000
    const h = makeHarness(t0)
    const id = 'session-aaaaaaaa11112222'
    h.add(id, 'goal-1', 1)

    expect(AFTER).toEqual([2, 5, 15, 30, 60, 60, 60, 60, 60, 60].map(m => m * 60_000))
    expect(APART_MS).toBe(30_000)
    expect(h.pickup.told(id)).toBeUndefined()

    const expectedMinutes = [2, 5, 15, 30, 60]
    for (let i = 0; i < expectedMinutes.length; i++) {
      const tBreak = Date.now()
      h.startTurn(id)
      h.endTurn(id, h.errReason('SERVER'))
      const waitMs = expectedMinutes[i]! * 60_000
      expect(h.pickup.told(id)?.next).toBe(tBreak + waitMs)

      await vi.advanceTimersByTimeAsync(waitMs - 1)
      expect(h.resumed).toHaveLength(i)
      await vi.advanceTimersByTimeAsync(1)
      expect(h.resumed).toHaveLength(i + 1)
      expect(h.resumed[i]).toEqual({ id, ref: { id: 'goal-1', revision: i + 1 }, at: tBreak + waitMs })
      expect(h.audits[i]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: id, goal: 'goal-1', attempt: i + 1, ok: true })
    }

    // Complete remaining 5 tries (attempts 6..10) at 60m each
    for (let i = 5; i < AFTER.length; i++) {
      h.startTurn(id)
      h.endTurn(id, h.errReason('TIMEOUT'))
      await vi.advanceTimersByTimeAsync(AFTER[i]!)
    }
    expect(h.resumed).toHaveLength(10)

    // 11th break -> over: true, no more timers
    h.startTurn(id)
    h.endTurn(id, h.errReason('STREAM_CLOSED'))
    expect(h.pickup.told(id)).toMatchObject({ times: 10, over: true })
    expect(h.pickup.told(id)?.next).toBeUndefined()

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(h.resumed).toHaveLength(10)
  })

  it('resets count to 0 when a resumed armed turn completes normally', async () => {
    const h = makeHarness(2_000_000)
    const id = 'session-bbbbbbbb33334444'
    h.add(id, 'goal-2', 1)

    h.startTurn(id); h.endTurn(id, h.errReason('SERVER'))
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    h.startTurn(id); h.endTurn(id, h.errReason('RATE_LIMIT'))
    await vi.advanceTimersByTimeAsync(AFTER[1]!)
    expect(h.pickup.told(id)?.times).toBe(2)

    h.startTurn(id)
    h.endTurn(id, { kind: 'completed' }, false)
    expect(h.pickup.told(id)).toBeUndefined()

    const tFresh = Date.now()
    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)).toEqual({ times: 0, next: tFresh + AFTER[0]! })
  })

  it('resumes in 1s after a tool-jobs followup or someone speaking completes cleanly', async () => {
    for (const label of ['tool-jobs followup', 'someone spoke']) {
      const h = makeHarness(2_500_000)
      const id = `s-${label}`
      h.add(id, 'g-1', 1)

      h.startTurn(id)
      h.endTurn(id, h.errReason('SERVER'))
      expect(h.pickup.told(id)?.next).toBe(2_500_000 + AFTER[0]!)

      // Unrelated turn runs while goal is disarmed (began does not cancel waiting timer)
      h.startTurn(id)
      expect(h.pickup.told(id)?.next).toBe(2_500_000 + AFTER[0]!)

      // Unrelated turn completes cleanly -> resumes in AFTER_TURN_MS (1s), count reset to 0
      const tDone = Date.now()
      h.endTurn(id, { kind: 'completed' }, false)
      expect(h.pickup.told(id)).toEqual({ times: 0, next: tDone + AFTER_TURN_MS })

      await vi.advanceTimersByTimeAsync(AFTER_TURN_MS - 1)
      expect(h.resumed, label).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(h.resumed, label).toEqual([{ id, ref: { id: 'g-1', revision: 1 }, at: tDone + AFTER_TURN_MS }])
    }
  })

  it('does not interrupt when busy at due time, re-checks in 1m without counting a try, and resumes once done', async () => {
    const t0 = 3_000_000
    const h = makeHarness(t0)
    const id = 's-busy'
    const s = h.add(id, 'g-busy', 1)

    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))

    // Session becomes busy right before due time (e.g. unrelated turn started)
    await vi.advanceTimersByTimeAsync(AFTER[0]! - 5_000)
    h.startTurn(id)
    expect(s.idle).toBe(false)

    // Due time arrives while busy -> does NOT resume, does NOT spend a try, re-schedules +BUSY_MS (1m)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.resumed).toHaveLength(0)
    expect(h.audits).toHaveLength(0)
    expect(h.pickup.told(id)).toEqual({ times: 0, next: t0 + AFTER[0]! + BUSY_MS })

    // Still busy 1m later -> re-schedules again without counting
    await vi.advanceTimersByTimeAsync(BUSY_MS)
    expect(h.resumed).toHaveLength(0)
    expect(h.pickup.told(id)?.times).toBe(0)

    // That unrelated turn finishes cleanly -> resumes 1s later
    const tDone = Date.now()
    h.endTurn(id, { kind: 'completed' }, false)
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(h.resumed).toEqual([{ id, ref: { id: 'g-busy', revision: 1 }, at: tDone + AFTER_TURN_MS }])
    expect(h.audits[0]).toMatchObject({ attempt: 1, ok: true })
  })

  it('keeps original timer intact when another unrelated turn errors', async () => {
    const t0 = 3_500_000
    const h = makeHarness(t0)
    const id = 's-other-err'
    h.add(id, 'g-5', 1)

    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))
    const origNext = h.pickup.told(id)?.next
    expect(origNext).toBe(t0 + AFTER[0]!)

    // Someone else's turn runs and errors (even with a non-transient error)
    await vi.advanceTimersByTimeAsync(30_000)
    h.startTurn(id)
    h.endTurn(id, h.errReason('QUOTA_EXHAUSTED'), false)

    // Original timer is untouched and fires on time
    expect(h.pickup.told(id)?.next).toBe(origNext)
    await vi.advanceTimersByTimeAsync(AFTER[0]! - 30_000)
    expect(h.resumed).toEqual([{ id, ref: { id: 'g-5', revision: 1 }, at: origNext }])
  })

  it('forgets row and deletes store when human aborts another turn while waiting', async () => {
    const store = new Map<string, GoalPickupRecord>()
    const h = makeHarness(3_800_000, { store })
    const id = 's-human-stop'
    h.add(id, 'g-6', 1)

    h.startTurn(id)
    expect(store.has(id)).toBe(true)
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)?.next).toBeDefined()

    // Unrelated turn begins, human clicks stop -> aborted(user)
    h.startTurn(id)
    h.endTurn(id, { kind: 'aborted', reason: { kind: 'user' } }, false)

    expect(h.pickup.told(id)).toBeUndefined()
    expect(store.has(id)).toBe(false)
    await vi.advanceTimersByTimeAsync(AFTER[0]! + 60_000)
    expect(h.resumed).toHaveLength(0)
  })

  it('picks up a goal armed mid-turn via goal/changed when that turn breaks', async () => {
    const store = new Map<string, GoalPickupRecord>()
    const h = makeHarness(4_000_000, { store })
    const id = 's-mid'
    const s = h.add(id)
    s.goal = undefined

    // Turn starts with no goal yet
    h.startTurn(id)
    expect(store.has(id)).toBe(false)

    // Mid-turn, a goal is created and armed -> goal/changed fires
    s.goal = { id: 'g-mid', revision: 1, phase: 'active', activation: 'armed' }
    h.pickup.changed(id)
    expect(store.get(id)?.goal).toBe('g-mid')

    // Same turn breaks with transient error -> picked up
    h.endTurn(id, h.errReason('TRANSPORT'))
    expect(h.pickup.told(id)?.next).toBe(4_000_000 + AFTER[0]!)
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.resumed).toEqual([{ id, ref: { id: 'g-mid', revision: 1 }, at: 4_000_000 + AFTER[0]! }])
  })

  it('resumes with the latest revision when goal text was edited while stopped', async () => {
    const h = makeHarness(4_500_000)
    const id = 's-edit'
    const s = h.add(id, 'g-edit', 1)

    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)?.next).toBeDefined()

    // While stopped, owner edits the goal text -> revision bumped from 1 to 4, still active/disarmed
    s.goal = { id: 'g-edit', revision: 4, phase: 'active', activation: 'disarmed' }
    h.pickup.changed(id)
    expect(h.pickup.told(id)?.next).toBe(4_500_000 + AFTER[0]!)

    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.resumed).toEqual([{ id, ref: { id: 'g-edit', revision: 4 }, at: 4_500_000 + AFTER[0]! }])
  })

  it('after over:true, someone speaking and completing resumes in 1s and resets times to 0', async () => {
    const h = makeHarness(5_000_000)
    const id = 's-over'
    h.add(id, 'g-over', 1)

    for (let i = 0; i < AFTER.length; i++) {
      h.startTurn(id)
      h.endTurn(id, h.errReason('SERVER'))
      await vi.advanceTimersByTimeAsync(AFTER[i]!)
    }
    h.startTurn(id)
    h.endTurn(id, h.errReason('SERVER'))
    expect(h.pickup.told(id)).toMatchObject({ times: 10, over: true })

    // Someone speaks -> turn completes cleanly -> resumes in 1s, times reset to 0 (so attempt becomes 1)
    const tDone = Date.now()
    h.startTurn(id)
    h.endTurn(id, { kind: 'completed' }, false)
    expect(h.pickup.told(id)).toMatchObject({ times: 0, next: tDone + AFTER_TURN_MS })
    expect(h.pickup.told(id)?.over).toBeUndefined()

    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(h.resumed).toHaveLength(11)
    expect(h.audits.at(-1)).toMatchObject({ attempt: 1, ok: true })
  })

  it('restart pickup ignores turn/end interrupted during wake and resumes exactly once', async () => {
    const t0 = 6_000_000
    const store = new Map<string, GoalPickupRecord>([['s-rst', { goal: 'g-rst', at: t0 - 60_000 }]])
    const h = makeHarness(t0, {
      store,
      wake: async id => {
        // Host loads session and emits turn/end (interrupted) for the unfinished turn before restart
        const s = h.add(id, 'g-rst', 3)
        s.goal = { id: 'g-rst', revision: 3, phase: 'active', activation: 'disarmed' }
        h.pickup.ended(id, { kind: 'interrupted' })
        return undefined
      },
    })

    h.pickup.boot()
    expect(h.pickup.told('s-rst')).toEqual({ times: 0, next: t0, why: 'restart' })
    await vi.advanceTimersByTimeAsync(0)

    expect(h.resumed).toEqual([{ id: 's-rst', ref: { id: 'g-rst', revision: 3 }, at: t0 }])
    expect(h.audits).toEqual([{ action: 'goal-resume', by: 'a2a-net', session: 's-rst', goal: 'g-rst', attempt: 1, ok: true, why: 'restart' }])
    expect(store.get('s-rst')?.resumes).toEqual([t0])

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.resumed).toHaveLength(1)
  })

  it('restart pickup waits when someone says continue first, then resumes once after that turn completes', async () => {
    const t0 = 6_500_000
    const store = new Map<string, GoalPickupRecord>([['s-cont', { goal: 'g-cont', at: t0 - 60_000 }]])
    const h = makeHarness(t0, { store })
    const s = h.add('s-cont', 'g-cont', 2)
    s.goal = { id: 'g-cont', revision: 2, phase: 'active', activation: 'disarmed' }

    h.pickup.boot()
    // Someone sends "继续" before boot timer fires
    h.startTurn('s-cont')
    await vi.advanceTimersByTimeAsync(0)
    // Busy -> does not interrupt
    expect(h.resumed).toHaveLength(0)

    // That turn completes -> resumes once in 1s
    const tDone = Date.now()
    h.endTurn('s-cont', { kind: 'completed' }, false)
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
    expect(h.resumed).toEqual([{ id: 's-cont', ref: { id: 'g-cont', revision: 2 }, at: tDone + AFTER_TURN_MS }])
    expect(h.audits).toEqual([{ action: 'goal-resume', by: 'a2a-net', session: 's-cont', goal: 'g-cont', attempt: 1, ok: true, why: 'restart' }])

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.resumed).toHaveLength(1)
  })

  it('resumes on 2nd restart within 30 min, refuses 3rd with restart-twice, and refuses >6h with restart-old', async () => {
    const t0 = 10_000_000
    expect(RESTART_MAX_IN_WINDOW).toBe(2)
    expect(RESTART_COOLDOWN_MS).toBe(30 * 60_000)
    expect(RESTART_MAX_AGE_MS).toBe(6 * 3_600_000)

    // 1 prior restart resume 10m ago -> 2nd restart still resumes!
    const store2 = new Map<string, GoalPickupRecord>([['s-2nd', { goal: 'g-2', at: t0 - 60_000, resumes: [t0 - 10 * 60_000] }]])
    const h2 = makeHarness(t0, { store: store2 })
    h2.add('s-2nd', 'g-2', 1).goal = { id: 'g-2', revision: 1, phase: 'active', activation: 'disarmed' }
    h2.pickup.boot()
    await vi.advanceTimersByTimeAsync(0)
    expect(h2.resumed).toHaveLength(1)
    expect(store2.get('s-2nd')?.resumes).toEqual([t0 - 10 * 60_000, t0])

    // 2 prior restart resumes within 30m -> 3rd restart refuses with restart-twice
    const store3 = new Map<string, GoalPickupRecord>([
      ['s-3rd', { goal: 'g-3', at: t0 - 60_000, resumes: [t0 - 20 * 60_000, t0 - 5 * 60_000] }],
      ['s-old', { goal: 'g-old', at: t0 - RESTART_MAX_AGE_MS - 1 }],
    ])
    const h3 = makeHarness(t0, { store: store3 })
    h3.pickup.boot()
    expect(h3.pickup.told('s-3rd')).toEqual({ times: 0, at: t0 - 5 * 60_000, over: true, why: 'restart-twice' })
    expect(h3.pickup.told('s-old')).toEqual({ times: 0, at: t0 - RESTART_MAX_AGE_MS - 1, over: true, why: 'restart-old' })
    expect(store3.has('s-3rd')).toBe(false)
    expect(store3.has('s-old')).toBe(false)
    expect(h3.audits).toEqual([
      { action: 'goal-resume', by: 'a2a-net', session: 's-3rd', goal: 'g-3', attempt: 0, ok: false, why: 'restart-twice' },
      { action: 'goal-resume', by: 'a2a-net', session: 's-old', goal: 'g-old', attempt: 0, ok: false, why: 'restart-old' },
    ])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h3.resumed).toHaveLength(0)
  })

  it('clean host shutdown (aborted disposed/parent) and interrupted armed turns leave stored record intact', () => {
    for (const [label, reason] of [
      ['disposed', { kind: 'aborted', reason: { kind: 'disposed' } }],
      ['parent', { kind: 'aborted', reason: { kind: 'parent' } }],
      ['interrupted', { kind: 'interrupted' }],
    ] as const) {
      const store = new Map<string, GoalPickupRecord>()
      const h = makeHarness(7_000_000, { store })
      h.add('s-shut', 'g-shut', 1)
      h.startTurn('s-shut')
      expect(store.get('s-shut')?.goal).toBe('g-shut')

      h.endTurn('s-shut', reason, false)
      h.pickup.forget('s-shut') // agent/disposed keeps store
      h.pickup.end()

      expect(store.get('s-shut')?.goal, label).toBe('g-shut')
    }
  })

  it('accepts every transient PASSES code and drops store on non-PASSES errors or non-error stops', async () => {
    for (const code of PASSES) {
      const h = makeHarness(3_000_000)
      const id = `session-${code}`
      h.add(id)
      h.startTurn(id)
      h.endTurn(id, h.errReason(code))
      expect(h.pickup.told(id)?.next).toBe(3_000_000 + AFTER[0]!)
      await vi.advanceTimersByTimeAsync(AFTER[0]!)
      expect(h.resumed).toHaveLength(1)
    }

    const droppedReasons: unknown[] = [
      { kind: 'error', error: { code: 'QUOTA_EXHAUSTED' } },
      { kind: 'error', error: { code: 'AUTH_ERROR' } },
      { kind: 'error', error: { code: 'INVALID_REQUEST' } },
      { kind: 'error', error: {} },
      { kind: 'aborted', reason: { kind: 'user' } },
      { kind: 'max-tokens' },
    ]
    for (const reason of droppedReasons) {
      const store = new Map<string, GoalPickupRecord>()
      const h = makeHarness(3_000_000, { store })
      const id = 'session-ignored'
      h.add(id)
      h.startTurn(id)
      expect(store.has(id)).toBe(true)
      h.endTurn(id, reason)
      expect(h.pickup.told(id)).toBeUndefined()
      expect(store.has(id)).toBe(false)
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }
  })

  it('drops stored record when goal switched to another disarmed goal while stopped, but keeps store if armed', async () => {
    const store1 = new Map<string, GoalPickupRecord>()
    const h1 = makeHarness(6_050_000, { store: store1 })
    const s1 = h1.add('s-sw', 'g-1', 1)
    h1.startTurn('s-sw')
    h1.endTurn('s-sw', h1.errReason('SERVER'))
    expect(store1.get('s-sw')?.goal).toBe('g-1')

    // Replaced with another disarmed goal while stopped -> fire() drops store
    s1.goal = { id: 'g-other', revision: 1, phase: 'active', activation: 'disarmed' }
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h1.resumed).toHaveLength(0)
    expect(store1.has('s-sw')).toBe(false)

    // Already armed -> fire() keeps store intact
    const store2 = new Map<string, GoalPickupRecord>()
    const h2 = makeHarness(6_060_000, { store: store2 })
    const s2 = h2.add('s-arm', 'g-2', 1)
    h2.startTurn('s-arm')
    h2.endTurn('s-arm', h2.errReason('SERVER'))
    s2.goal = { id: 'g-2', revision: 2, phase: 'active', activation: 'armed' }
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h2.resumed).toHaveLength(0)
    expect(store2.get('s-arm')?.goal).toBe('g-2')
  })

  it('does not touch goals that were not armed at turn/start or changed phase mid-turn', async () => {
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
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }

    for (const endPhase of ['paused', 'complete', 'blocked']) {
      const h = makeHarness(4_000_000)
      const s = h.add('s2')
      h.startTurn('s2')
      s.goal = { ...s.goal!, phase: endPhase, activation: 'disarmed' }
      h.endTurn('s2', h.errReason('SERVER'), false)
      expect(h.pickup.told('s2')).toBeUndefined()
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(h.resumed).toHaveLength(0)
    }
  })

  it('staggers concurrent sessions on the same host by at least 30 seconds', async () => {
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

    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a'])
    await vi.advanceTimersByTimeAsync(APART_MS - 1)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a'])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a', 's-b'])
    await vi.advanceTimersByTimeAsync(APART_MS)
    expect(h.resumed.map(r => r.id)).toEqual(['s-a', 's-b', 's-c'])
  })

  it('aborts and forgets before resuming when goal paused, switched, already armed, or session gone', async () => {
    const cases: Array<{ name: string; mutate: (s: SimSession) => void }> = [
      { name: 'owner paused goal', mutate: s => { s.goal = { ...s.goal!, phase: 'paused' } } },
      { name: 'goal switched to another id', mutate: s => { s.goal = { ...s.goal!, id: 'g-other' } } },
      { name: 'goal already armed', mutate: s => { s.goal = { ...s.goal!, activation: 'armed' } } },
      { name: 'session gone/unloaded', mutate: s => { s.gone = true } },
    ]
    for (const c of cases) {
      const h = makeHarness(6_000_000)
      const s = h.add('s1', 'g-1', 1)
      h.startTurn('s1')
      h.endTurn('s1', h.errReason('SERVER'))
      c.mutate(s)
      await vi.advanceTimersByTimeAsync(AFTER[0]! + 10_000)
      expect(h.resumed, c.name).toHaveLength(0)
      expect(h.audits, c.name).toHaveLength(0)
      expect(h.pickup.told('s1'), c.name).toBeUndefined()
    }
  })

  it('drops store on goal/changed when goal becomes paused/complete/undefined', () => {
    const store = new Map<string, GoalPickupRecord>()
    const h = makeHarness(6_100_000, { store })
    const s = h.add('s1', 'g-1', 1)
    h.startTurn('s1')
    h.endTurn('s1', h.errReason('SERVER'))
    expect(store.has('s1')).toBe(true)

    s.goal = { ...s.goal!, phase: 'paused' }
    h.pickup.changed('s1')
    expect(h.pickup.told('s1')).toBeUndefined()
    expect(store.has('s1')).toBe(false)
  })

  it('wake refusal retries via AFTER schedule (resumes on 2nd try with times=2; marks over after 10 refusals)', async () => {
    // Part A: guard refuses once, allows on 2nd try -> resumes, times is 2
    const t0 = 6_200_000
    const storeA = new Map<string, GoalPickupRecord>([['s-retry-wake', { goal: 'g-rw', at: t0 - 10_000 }]])
    let calls = 0
    const hA = makeHarness(t0, {
      store: storeA,
      wake: async id => {
        calls += 1
        if (calls === 1) return 'memory-budget'
        const s = hA.add(id, 'g-rw', 2)
        s.goal = { id: 'g-rw', revision: 2, phase: 'active', activation: 'disarmed' }
        return undefined
      },
    })
    hA.pickup.boot()
    await vi.advanceTimersByTimeAsync(0)
    expect(hA.pickup.told('s-retry-wake')).toEqual({ times: 1, at: t0, next: t0 + AFTER[1]!, why: 'restart' })
    expect(hA.audits[0]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: 's-retry-wake', goal: 'g-rw', attempt: 1, ok: false, why: 'restart', error: 'memory-budget' })
    expect(hA.resumed).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(AFTER[1]!)
    expect(hA.resumed).toEqual([{ id: 's-retry-wake', ref: { id: 'g-rw', revision: 2 }, at: t0 + AFTER[1]! }])
    expect(hA.pickup.told('s-retry-wake')).toEqual({ times: 2, at: t0 + AFTER[1]!, why: 'restart' })
    expect(hA.audits[1]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: 's-retry-wake', goal: 'g-rw', attempt: 2, ok: true, why: 'restart' })

    // Part B: 10 consecutive wake refusals -> marks over: true and stops
    const t1 = 7_000_000
    const storeB = new Map<string, GoalPickupRecord>([['s-wake-over', { goal: 'g-wo', at: t1 - 10_000 }]])
    const hB = makeHarness(t1, { store: storeB, wake: async () => 'memory-budget' })
    hB.pickup.boot()
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 1; i < AFTER.length; i++) {
      expect(hB.pickup.told('s-wake-over')?.over).toBeUndefined()
      await vi.advanceTimersByTimeAsync(AFTER[i]!)
    }
    expect(hB.audits).toHaveLength(10)
    expect(hB.pickup.told('s-wake-over')).toMatchObject({ times: 10, over: true, why: 'restart' })
    expect(hB.pickup.told('s-wake-over')?.next).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(hB.audits).toHaveLength(10)
    expect(hB.resumed).toHaveLength(0)
  })

  it('resets times to 0 when owner manually resumes while waiting or over', async () => {
    const h = makeHarness(7_000_000)
    const s = h.add('s-manual', 'g-m', 1)
    h.startTurn('s-manual'); h.endTurn('s-manual', h.errReason('SERVER'))
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    h.startTurn('s-manual'); h.endTurn('s-manual', h.errReason('SERVER'))
    expect(h.pickup.told('s-manual')?.times).toBe(1)

    // Owner manually resumes while timer is pending -> goal becomes armed, next turn starts
    s.goal = { ...s.goal!, activation: 'armed' }
    h.startTurn('s-manual')
    const t2 = Date.now()
    h.endTurn('s-manual', h.errReason('SERVER'))
    // Count reset to 0, waits AFTER[0] (2m) instead of AFTER[1] (5m)
    expect(h.pickup.told('s-manual')).toEqual({ times: 0, next: t2 + AFTER[0]! })
  })

  it('forgets on forget(id) and stops all timers on end()', async () => {
    const h = makeHarness(8_000_000)
    h.add('s1'); h.add('s2')
    h.startTurn('s1'); h.endTurn('s1', h.errReason('SERVER'))
    h.startTurn('s2'); h.endTurn('s2', h.errReason('SERVER'))

    h.pickup.forget('s1')
    expect(h.pickup.told('s1')).toBeUndefined()
    expect(h.pickup.told('s2')?.next).toBeDefined()

    h.pickup.end()
    expect(h.pickup.told('s2')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(h.resumed).toHaveLength(0)
  })

  it('stops immediately with over:true when resume() throws (no pointless retries)', async () => {
    const t0 = 9_000_000
    const h = makeHarness(t0)
    h.add('s1', 'g-err', 1)
    h.setResumeError(new Error('round-limit reached'))
    h.startTurn('s1'); h.endTurn('s1', h.errReason('SERVER'))

    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.audits).toEqual([{ action: 'goal-resume', by: 'a2a-net', session: 's1', goal: 'g-err', attempt: 1, ok: false, error: 'round-limit reached' }])
    expect(h.pickup.told('s1')).toEqual({ times: 1, at: t0 + AFTER[0]!, over: true })
    expect(h.pickup.told('s1')?.next).toBeUndefined()

    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(h.audits).toHaveLength(1)
  })

  it('keeps idle-unload goalRunning true while waiting for pickup and releases it once forgotten', () => {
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
    const pickup = new GoalPickup({
      read: () => {
        if (explode) throw new Error('boom-in-timer')
        return { idle: true, goal: { id: 'g', revision: 1, phase: 'active', activation: 'armed' } }
      },
      resume: () => {},
      audit: () => {},
      run: (what, work) => unattended({ warn: (...args) => { warnings.push(args) } }, what, work),
    })
    pickup.began('s-boom')
    pickup.ended('s-boom', { kind: 'error', error: { code: 'SERVER' } })
    explode = true
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0]?.[1])).toContain('a2a: goal pickup')
    expect(String(warnings[0]?.[2])).toContain('boom-in-timer')
  })

  it('owner direct message stops pickup & deletes store, while deputy/via/scheduled still resume', async () => {
    expect(isOwnerSpoke({ kind: 'user' })).toBe(true)
    expect(isOwnerSpoke({ kind: 'user', speaker: { id: 'owner' } })).toBe(true)
    expect(isOwnerSpoke({ kind: 'a2a-owner-proxy' })).toBe(false)
    expect(isOwnerSpoke({ kind: 'user', speaker: { id: 'owner', via: 'ops-deputy' } })).toBe(false)
    expect(isOwnerSpoke({ kind: 'user', scheduled: { id: 'cron-1' } })).toBe(false)
    expect(isOwnerSpoke({ kind: 'tool-jobs' })).toBe(false)

    // owner speaks after break, turn completes -> no pickup, told is undefined, store deleted
    const store1 = new Map<string, GoalPickupRecord>()
    const h1 = makeHarness(12_000_000, { store: store1 })
    h1.add('s-own', 'g-own', 1)
    h1.startTurn('s-own')
    h1.endTurn('s-own', h1.errReason('SERVER'))
    expect(store1.has('s-own')).toBe(true)
    expect(h1.pickup.told('s-own')?.next).toBeDefined()

    h1.startTurn('s-own')
    if (isOwnerSpoke({ kind: 'user' })) h1.pickup.spoke('s-own')
    h1.endTurn('s-own', { kind: 'completed' }, false)

    expect(h1.pickup.told('s-own')).toBeUndefined()
    expect(store1.has('s-own')).toBe(false)
    await vi.advanceTimersByTimeAsync(AFTER[0]! + AFTER_TURN_MS)
    expect(h1.resumed).toHaveLength(0)

    // Cases 2-4: deputy (a2a-owner-proxy), via, scheduled -> treated as other, resumes after turn completes
    for (const [label, source] of [
      ['a deputy', { kind: 'a2a-owner-proxy' }],
      ['via', { kind: 'user', speaker: { id: 'owner', via: 'assistant' } }],
      ['a timer', { kind: 'user', scheduled: { id: 'tick-1' } }],
    ] as const) {
      const h = makeHarness(12_100_000)
      h.add('s-oth', 'g-oth', 1)
      h.startTurn('s-oth')
      h.endTurn('s-oth', h.errReason('SERVER'))
      h.startTurn('s-oth')
      if (isOwnerSpoke(source)) h.pickup.spoke('s-oth')
      h.endTurn('s-oth', { kind: 'completed' }, false)
      await vi.advanceTimersByTimeAsync(AFTER_TURN_MS)
      expect(h.resumed, label).toHaveLength(1)
    }
  })

  it('owner injecting mid-turn during goal own armed turn still picks up if that turn breaks', async () => {
    const store = new Map<string, GoalPickupRecord>()
    const h = makeHarness(12_200_000, { store })
    h.add('s-armed', 'g-armed', 1)
    h.startTurn('s-armed')
    // Owner steers mid-turn while row.armed is set -> spoke() must NOT clear row or store
    h.pickup.spoke('s-armed')
    expect(store.has('s-armed')).toBe(true)

    h.endTurn('s-armed', h.errReason('SERVER'))
    expect(h.pickup.told('s-armed')?.next).toBe(12_200_000 + AFTER[0]!)
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.resumed).toHaveLength(1)
  })

  it('owner speaking after restart before boot timer fires cancels restart pickup and deletes store', async () => {
    const t0 = 12_300_000
    const store = new Map<string, GoalPickupRecord>([['s-rst-own', { goal: 'g-r', at: t0 - 60_000 }]])
    const h = makeHarness(t0, { store })
    const s = h.add('s-rst-own', 'g-r', 1)
    s.goal = { id: 'g-r', revision: 1, phase: 'active', activation: 'disarmed' }

    h.pickup.boot()
    expect(h.pickup.told('s-rst-own')).toEqual({ times: 0, next: t0, why: 'restart' })

    // Owner speaks before pickup runs
    h.pickup.spoke('s-rst-own')
    expect(h.pickup.told('s-rst-own')).toBeUndefined()
    expect(store.has('s-rst-own')).toBe(false)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.resumed).toHaveLength(0)
  })

  it('queued owner message consumed after auto-resume does not stop the resumed goal', async () => {
    const store = new Map<string, GoalPickupRecord>()
    const h = makeHarness(12_400_000, { store })
    h.add('s-q', 'g-q', 1)

    // Turn breaks with queued owner message sitting in inbox (not emitted yet)
    h.startTurn('s-q')
    h.endTurn('s-q', h.errReason('SERVER'))

    // Due time arrives -> resume() fires, arms goal, turn starts, THEN queued owner user/message is emitted
    h.setOnResume(id => {
      h.pickup.changed(id)
      h.startTurn(id)
      h.pickup.spoke(id) // armed is set, so queued owner message does NOT cancel
    })
    await vi.advanceTimersByTimeAsync(AFTER[0]!)
    expect(h.resumed).toHaveLength(1)
    expect(store.has('s-q')).toBe(true)

    // If that resumed turn also breaks with SERVER, it still schedules the next try (5m)
    const tBreak2 = Date.now()
    h.endTurn('s-q', h.errReason('SERVER'))
    expect(h.pickup.told('s-q')?.next).toBe(tBreak2 + AFTER[1]!)
  })
})
