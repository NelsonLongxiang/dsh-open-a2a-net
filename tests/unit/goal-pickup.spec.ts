// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AFTER, AFTER_TURN_MS, APART_MS, AUTO_INJECTED_SOURCES, argsCheckpoint, assistantCheckpoint, BUSY_MS, checkpointOf,
  GoalPickup, IDLE_REST, isOwnerSpoke, isTurnInput, PASSES,
  REST_MAX, REST_MIN, RESTART_COOLDOWN_MS, RESTART_MAX_AGE_MS, RESTART_MAX_IN_WINDOW, STILL_MS,
  SAME_MARK_REST, toolError, type GoalPickupRecord, type GoalState,
} from '../../src/goal-pickup.ts'
import { NEUTRAL_SOURCES } from '../../src/node-self.ts'
import { collectIdleUnloadMembers, unloadBlockers } from '../../src/superagent/host/member-idle-unload.ts'
import { registerGoalRest } from '../../src/tools/goal-rest.ts'
import { unattended } from '../../src/unattended.ts'
import { goalWithPickup, type SessionGoal } from '../../src/user-sessions.ts'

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
    disarm: id => { const s = sessions.get(id); if (s?.goal !== undefined) s.goal = { ...s.goal, activation: 'disarmed' } },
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

  it('counts from the start once the model still answers 2 minutes after the goal was taken up; an answer before that says nothing, nor does one from before', async () => {
    const h = makeHarness(2_200_000), id = 'session-bbbbbbbb55556666', breaks = (): void => { h.endTurn(id, h.errReason('SERVER')) }
    h.add(id, 'goal-2', 1); h.startTurn(id); h.pickup.answered(id); breaks()
    expect(h.pickup.told(id)).toEqual({ times: 0, next: 2_200_000 + AFTER[0]! }); await vi.advanceTimersByTimeAsync(AFTER[0]!)

    h.startTurn(id); await vi.advanceTimersByTimeAsync(AFTER[0]! - 1); h.pickup.answered(id); await vi.advanceTimersByTimeAsync(AFTER[0]!); breaks()
    expect(h.pickup.told(id)).toEqual({ times: 1, at: 2_200_000 + AFTER[0]!, next: Date.now() + AFTER[1]! }); await vi.advanceTimersByTimeAsync(AFTER[1]!)

    const again = Date.now(); h.startTurn(id); await vi.advanceTimersByTimeAsync(AFTER[0]!); h.pickup.answered(id)
    // While it goes on the list still says that it was taken up.
    expect(h.pickup.told(id)).toEqual({ times: 2, at: again }); breaks()
    expect(h.pickup.told(id)).toEqual({ times: 0, next: Date.now() + AFTER[0]! }); await vi.advanceTimersByTimeAsync(AFTER[0]!)
    h.startTurn(id); breaks(); expect(h.pickup.told(id)).toMatchObject({ times: 1, next: Date.now() + AFTER[1]! })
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

  it('a round that went on for longer than 6 hours until the host stopped is taken up; a goal that was over before is not', async () => {
    const t0 = 20_000_000, store = new Map<string, GoalPickupRecord>()
    const before = makeHarness(t0, { store })
    before.pickup.boot()
    before.add('s-long', 'g-long'); before.startTurn('s-long')
    before.add('s-over', 'g-over'); before.startTurn('s-over'); before.endTurn('s-over', { kind: 'completed' })
    await vi.advanceTimersByTimeAsync(RESTART_MAX_AGE_MS + 3 * 3_600_000)
    before.pickup.end()
    const stopped = Date.now()
    expect(stopped - store.get('s-long')!.at).toBeLessThanOrEqual(STILL_MS)
    expect(store.get('s-over')!.at).toBe(t0)
    // A host that is down writes nothing down: it is that time that counts.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(stopped - store.get('s-long')!.at).toBeLessThanOrEqual(STILL_MS)
    expect(vi.getTimerCount()).toBe(0)

    const after = makeHarness(Date.now(), { store })
    for (const [id, goal] of [['s-long', 'g-long'], ['s-over', 'g-over']] as const) after.add(id, goal).goal = { id: goal, revision: 2, phase: 'active', activation: 'disarmed' }
    after.pickup.boot()
    await vi.advanceTimersByTimeAsync(0)
    expect(after.resumed.map(r => r.id)).toEqual(['s-long'])
    expect(after.audits).toContainEqual(expect.objectContaining({ session: 's-over', ok: false, why: 'restart-old' }))
  })

  it('a goal that only waits to be taken up again is not written down as going on, and the count of restarts stays', async () => {
    const t0 = 30_000_000, store = new Map<string, GoalPickupRecord>([
      ['s-asleep', { goal: 'g-asleep', at: t0 - 5 * 3_600_000 }],
      ['s-busy', { goal: 'g-busy', at: t0 - 5 * 3_600_000 }],
      ['s-again', { goal: 'g-again', at: t0 - 60_000, resumes: [t0 - 60_000] }],
    ])
    const h = makeHarness(t0, { store, wake: async () => 'memory-budget' })
    h.add('s-again', 'g-again').goal = { id: 'g-again', revision: 1, phase: 'active', activation: 'disarmed' }
    // Loaded, and at something else all the while.
    Object.assign(h.add('s-busy', 'g-busy'), { idle: false, goal: { id: 'g-busy', revision: 1, phase: 'active', activation: 'disarmed' } })
    h.pickup.boot()
    await vi.advanceTimersByTimeAsync(STILL_MS + 1_000)
    expect(h.resumed.map(r => r.id)).toEqual(['s-again'])
    expect(store.get('s-again')).toMatchObject({ at: t0 + STILL_MS, resumes: [t0 - 60_000, h.resumed[0]!.at] })
    await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    for (const id of ['s-asleep', 's-busy']) expect(store.get(id)!.at, id).toBe(t0 - 5 * 3_600_000)
    h.pickup.end()

    const next = makeHarness(Date.now(), { store: new Map([['s-asleep', store.get('s-asleep')!]]) })
    next.pickup.boot()
    expect(next.pickup.told('s-asleep')).toMatchObject({ over: true, why: 'restart-old' })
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
      disarm: () => {},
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

describe('a goal that rests', () => {
  const MIN = 60_000, DONE = { kind: 'completed' }, S = 'session-abababab12341234'
  /** One round of the running goal in which its model says that there is nothing to do. */
  const round = (h: ReturnType<typeof makeHarness>, minutes?: number): void => {
    h.startTurn(S); h.pickup.began(S)
    if (minutes !== undefined) expect(h.pickup.rest(S, minutes * MIN)).toBe(true)
    h.endTurn(S, DONE, false)
  }

  it('holds the next round in the tick in which this one ends, and begins it when the time is over; that is no try after a failure', async () => {
    const h = makeHarness(), s = h.add(S), from = Date.now()
    round(h, 15)
    expect(s.goal?.activation).toBe('disarmed'); expect(h.pickup.told(S)).toEqual({ times: 0, at: from, next: from + 15 * MIN, why: 'rest' })
    await vi.advanceTimersByTimeAsync(15 * MIN - 1); expect(h.resumed).toEqual([])
    await vi.advanceTimersByTimeAsync(1); expect(h.resumed).toHaveLength(1); expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
    expect(h.audits).toEqual([{ action: 'goal-resume', by: 'a2a-net', session: S, goal: 'g-1', attempt: 1, ok: true, why: 'rest' }])
    // The next one says nothing of the kind: nothing is held.
    round(h); expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2 * 60 * MIN); expect(h.resumed).toHaveLength(1)
  })

  it.each([['the owner', { kind: 'user' }], ['another session', { kind: 'a2a-relay' }], ['a job of its own', { kind: 'tool-jobs' }]])('goes on as soon as what %s brought is dealt with', async (_who, source) => {
    const h = makeHarness(); h.add(S); round(h, 60)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    h.startTurn(S); if (isOwnerSpoke(source)) h.pickup.spoke(S)
    await vi.advanceTimersByTimeAsync(3 * MIN); expect(h.resumed).toEqual([])
    h.endTurn(S, DONE, false); await vi.advanceTimersByTimeAsync(AFTER_TURN_MS); expect(h.resumed).toHaveLength(1)
  })

  it('rests on when there is nothing to do for that either, and stays where it is when a person stops the turn', async () => {
    const h = makeHarness(); h.add(S); round(h, 60)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    h.startTurn(S); expect(h.pickup.rest(S, 30 * MIN)).toBe(true); h.endTurn(S, DONE, false)
    await vi.advanceTimersByTimeAsync(30 * MIN - 1); expect(h.resumed).toEqual([]); await vi.advanceTimersByTimeAsync(1); expect(h.resumed).toHaveLength(1)
    round(h, 5); h.startTurn(S); h.endTurn(S, { kind: 'aborted', reason: { kind: 'user' } }, false)
    await vi.advanceTimersByTimeAsync(2 * 60 * MIN); expect(h.resumed).toHaveLength(1); expect(h.pickup.told(S)).toBeUndefined()
  })

  it('is not put off by a round that broke off, or by one that ended the goal; without a running goal there is nothing to put off', async () => {
    const h = makeHarness(), s = h.add(S), from = Date.now()
    h.startTurn(S); expect(h.pickup.rest(S, 60 * MIN)).toBe(true); h.endTurn(S, h.errReason('SERVER'))
    expect(h.pickup.told(S)).toEqual({ times: 0, next: from + AFTER[0]! }); expect(h.pickup.rest(S, 60 * MIN)).toBe(false)
    await vi.advanceTimersByTimeAsync(AFTER[0]!); expect(h.resumed).toHaveLength(1)
    // The round after that went well: what was tried before it does not count any more.
    round(h, 15); expect(h.pickup.told(S)).toEqual({ times: 0, at: from + AFTER[0]!, next: from + AFTER[0]! + 15 * MIN, why: 'rest' })
    await vi.advanceTimersByTimeAsync(15 * MIN); expect(h.resumed).toHaveLength(2); expect(h.audits.at(-1)).toMatchObject({ attempt: 1, why: 'rest' })
    h.startTurn(S); expect(h.pickup.rest(S, 60 * MIN)).toBe(true); s.goal = { ...s.goal!, phase: 'complete', activation: 'disarmed' }; h.pickup.changed(S); h.endTurn(S, DONE, false)
    await vi.advanceTimersByTimeAsync(2 * 60 * MIN); expect(h.resumed).toHaveLength(2); expect(h.pickup.rest(S, 60 * MIN)).toBe(false); expect(h.pickup.rest('session-none', 60 * MIN)).toBe(false)
  })

  /** One round whose last tool call failed with this, or went well. */
  const ends = (h: ReturnType<typeof makeHarness>, error?: string): void => { h.startTurn(S); h.pickup.result(S, 'what failed before that'); h.pickup.result(S, error); h.endTurn(S, DONE, false) }

  it('is held without being asked when three rounds in a row ended in the same tool error: for 15 minutes, then for 30, then for 60 each time', async () => {
    const h = makeHarness(), s = h.add(S); let at = Date.now()
    ends(h, 'no way out'); ends(h, 'no way out'); expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
    for (const minutes of [15, 30, 60, 60]) {
      ends(h, 'no way out'); expect(s.goal?.activation).toBe('disarmed'); expect(h.pickup.told(S)).toEqual({ times: 0, at, next: at + minutes * MIN, why: 'same-error' })
      await vi.advanceTimersByTimeAsync(minutes * MIN); at += minutes * MIN; expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
    }
    expect(h.audits).toHaveLength(4); expect(h.audits[3]).toEqual({ action: 'goal-resume', by: 'a2a-net', session: S, goal: 'g-1', attempt: 1, ok: true, why: 'same-error' })
    // The next one calls no tool: what the one before it failed with is not its error.
    round(h); expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
  })

  it.each<[string, (h: ReturnType<typeof makeHarness>, s: SimSession) => void]>([
    ['ended in another one', h => { ends(h, 'something else') }], ['ended well', h => { ends(h) }], ['called no tool', h => { round(h) }],
    ['was one of another goal', (h, s) => { s.goal = { ...s.goal!, id: 'g-2' } }], ['came after the session was away', h => { h.pickup.forget(S) }],
  ])('counts from the beginning when a round in between %s', async (_what, between) => {
    const h = makeHarness(), s = h.add(S)
    ends(h, 'no way out'); ends(h, 'no way out'); between(h, s); ends(h, 'no way out'); ends(h, 'no way out'); expect(s.goal?.activation).toBe('armed')
    ends(h, 'no way out'); expect(s.goal?.activation).toBe('disarmed'); expect(h.pickup.told(S)).toMatchObject({ next: Date.now() + 15 * MIN })
  })

  it('goes on after somebody\'s words then too, and rests for longer when that did not help; for how long its model says itself is what holds', async () => {
    const h = makeHarness(); h.add(S); for (let n = 0; n < 3; n++) ends(h, 'no way out')
    await vi.advanceTimersByTimeAsync(MIN); h.startTurn(S); h.pickup.spoke(S); h.pickup.result(S, 'not in a round of its goal'); h.endTurn(S, DONE, false)
    await vi.advanceTimersByTimeAsync(AFTER_TURN_MS); expect(h.resumed).toHaveLength(1)
    ends(h, 'no way out'); expect(h.pickup.told(S)).toMatchObject({ next: Date.now() + 30 * MIN, why: 'same-error' })
    h.startTurn(S); expect(h.pickup.rest(S, 5 * MIN)).toBe(true); h.endTurn(S, DONE, false); expect(h.pickup.told(S)).toMatchObject({ next: Date.now() + 5 * MIN, why: 'rest' })
    await vi.advanceTimersByTimeAsync(5 * MIN); expect(h.resumed).toHaveLength(2)
    h.startTurn(S); expect(h.pickup.rest(S, 40 * MIN)).toBe(true); h.pickup.result(S, 'no way out'); h.endTurn(S, DONE, false); expect(h.pickup.told(S)).toMatchObject({ next: Date.now() + 40 * MIN, why: 'rest' })
  })

  it('leaves a goal that has no round left to the host, which ends it: it does not rest, and is not taken up again', async () => {
    const h = makeHarness(), s = h.add(S), last = (): void => { s.goal = { ...s.goal!, roundsStarted: 3, maxGoalRounds: 3 } }, left = (): void => { s.goal = { ...s.goal!, activation: 'armed', maxGoalRounds: 4 } }
    ends(h, 'no way out'); ends(h, 'no way out'); last(); h.startTurn(S); expect(h.pickup.rest(S, 5 * MIN)).toBe(false); h.pickup.result(S, 'no way out'); h.endTurn(S, DONE, false)
    // As it stands the host sees that it was the last one.
    expect(s.goal?.activation).toBe('armed'); expect(h.pickup.told(S)).toBeUndefined()
    // The limit came down while it rested.
    left(); round(h, 5); expect(s.goal?.activation).toBe('disarmed'); last(); expect(h.pickup.rest(S, 5 * MIN)).toBe(false); await vi.advanceTimersByTimeAsync(5 * MIN); expect(h.pickup.told(S)).toBeUndefined()
    // A failure broke off its last round.
    left(); h.startTurn(S); last(); h.endTurn(S, h.errReason('SERVER')); expect(h.pickup.told(S)).toBeUndefined()
    h.startTurn(S); h.endTurn(S, DONE); await vi.advanceTimersByTimeAsync(2 * 60 * MIN); expect(h.resumed).toEqual([]); expect(h.audits).toEqual([])
    left(); round(h, 5); await vi.advanceTimersByTimeAsync(5 * MIN); expect(h.resumed).toHaveLength(1)
  })

  it('is over when it goes on: a failure right after it is told as a first one', async () => {
    const h = makeHarness(); h.add(S); round(h, 5); await vi.advanceTimersByTimeAsync(5 * MIN)
    h.startTurn(S); h.endTurn(S, h.errReason('SERVER')); expect(h.pickup.told(S)).toEqual({ times: 0, next: Date.now() + AFTER[0]! })
  })

  it('compares all of what a tool call failed with but its numbers, and keeps none of the words', () => {
    const failed = (...texts: string[]): string | undefined => toolError({ isError: true, content: texts.map(text => ({ type: 'text', text })) }), long = 'x'.repeat(9_000)
    expect(failed('gave up after 1200 ms', 'at 05:31')).toBe(failed('gave up after 7 ms', 'at 17:02')); expect(failed(`after 9 ${long} one`)).toBe(failed(`after 1000 ${long} one`))
    expect(failed(`after 9 ${long} one`)).not.toBe(failed(`after 9 ${long} two`)); expect(failed('one', 'two')).not.toBe(failed('one')); expect(toolError({ isError: true, content: [{ type: 'image' }] })).not.toBe(failed(''))
    expect(failed('secret')).not.toContain('secret'); for (const isError of [undefined, false]) expect(toolError({ ...isError === undefined ? {} : { isError }, content: [{ type: 'text', text: 'done' }] })).toBeUndefined()
  })

  it('is still active in the owner\'s list; one that a failure broke off, or whose time has come, stands there as it did', () => {
    const goal: SessionGoal = { id: 'g-1', rounds: 3, maxRounds: 200, state: 'stopped', why: 'disarmed' }, rests = { times: 0, at: 1, next: 9, why: 'rest' } as const
    for (const why of ['rest', 'same-error', 'same-mark'] as const) expect(goalWithPickup(goal, { ...rests, why })).toStrictEqual({ id: 'g-1', rounds: 3, maxRounds: 200, state: 'active', pickup: { ...rests, why } })
    for (const pickup of [{ times: 1, next: 9 }, { times: 1, at: 1, why: 'restart' }, { times: 1, at: 1, why: 'rest' }] as const) expect(goalWithPickup(goal, pickup)).toStrictEqual({ ...goal, pickup })
    expect(goalWithPickup({ ...goal, why: 'paused' }, rests)).toMatchObject({ state: 'stopped', why: 'paused' }); expect(goalWithPickup(goal, undefined)).toBe(goal)
  })

  it('ignores plugin/harness auto-injected prompts in isTurnInput without modifying NEUTRAL_SOURCES', () => {
    expect(NEUTRAL_SOURCES.has('prompt-template-selfcheck')).toBe(false)
    for (const kind of ['prompt-template-selfcheck', 'prompt-template-schedule', 'prompt-template-lesson', 'prompt-template-event', 'agent-instructions', 'tmux-context', 'repeat-tool-reminder', 'tool-goal', 'plan-mode', 'working-directory']) {
      expect(AUTO_INJECTED_SOURCES.has(kind), kind).toBe(true)
      expect(isTurnInput({ kind }), kind).toBe(false)
    }
    expect(isTurnInput({ kind: 'user', scheduled: 'prompt-template' })).toBe(false)
    expect(isTurnInput({ kind: 'user', scheduled: 'prompt-template-selfcheck-hint' })).toBe(false)
    expect(isTurnInput({ kind: 'user', scheduled: { id: 'cron-1' } })).toBe(false)
    expect(isTurnInput({ kind: 'goal' })).toBe(false)
    expect(isTurnInput({ kind: 'goal-open' })).toBe(false)
    expect(isTurnInput({ kind: 'time-context' })).toBe(false)
    for (const src of [{ kind: 'user' }, { kind: 'user', speaker: { id: 'o1', via: 'deputy' } }, { kind: 'a2a-relay' }, { kind: 'a2a-owner-proxy' }, { kind: 'agent-message' }, { kind: 'team-message' }, { kind: 'webhook' }]) {
      expect(isTurnInput(src), JSON.stringify(src)).toBe(true)
    }
  })

  it('extracts normalized checkpoints within 24 characters after 断点 or checkpoint (last match wins)', () => {
    expect(checkpointOf('本轮无变化，断点 r175')).toBe('r175')
    expect(checkpointOf('当前断点：Rev 263，等待对方确认')).toBe('rev263')
    expect(checkpointOf('Checkpoint: Revision  12 still pending')).toBe('revision12')
    expect(checkpointOf('checkpoint R 9')).toBe('r9')
    expect(checkpointOf('断点从 r174 推进到 r175')).toBe('r175')
    expect(checkpointOf('旧断点 r170，本轮最终断点 r175')).toBe('r175')
    expect(checkpointOf(`断点${'·'.repeat(24)}r175`)).toBe('r175')
    expect(checkpointOf(`断点${'·'.repeat(25)}r175`)).toBeUndefined()
    expect(checkpointOf('只有版本号 r175 没有关键词')).toBeUndefined()
    expect(checkpointOf('断点 pr175 或 r175a 不算')).toBeUndefined()
    expect(assistantCheckpoint([
      { type: 'thinking', text: '断点 r999' },
      { type: 'text', text: '断点 r174' },
      { type: 'text', text: '收尾断点 R 175' },
    ])).toBe('r175')
    expect(argsCheckpoint({ conclusion: 'waiting', wake: '等回复，断点 rev 263', ticket: 't-1' })).toBe('rev263')
  })

  it('rests on three rounds with the same checkpoint (15/30/60m) regardless of actions, preserves count across unmarked rounds, resets on change or input, and stays separate from idle/same-error', async () => {
    const h = makeHarness(), s = h.add(S)
    const markRound = (mark?: string, opts: { acted?: boolean; waited?: boolean; input?: boolean; error?: string } = {}): void => {
      h.startTurn(S)
      if (opts.acted) h.pickup.acted(S)
      if (opts.waited) h.pickup.waited(S)
      if (opts.input) h.pickup.input(S)
      if (opts.error !== undefined) h.pickup.result(S, opts.error)
      if (mark !== undefined) h.pickup.marked(S, mark)
      h.endTurn(S, DONE, false)
    }

    // Advancing checkpoints never rest.
    for (const m of ['r175', 'r176', 'r177', 'r178']) markRound(m, { acted: true })
    expect(s.goal?.activation).toBe('armed')

    // Unmarked rounds in between neither increment nor clear; 3rd matching mark rests 15m -> 30m -> 60m -> 60m.
    markRound('rev263', { acted: true })
    markRound(undefined, { acted: true })
    markRound('rev263', { acted: true })
    markRound(undefined, { acted: true })
    expect(s.goal?.activation).toBe('armed')
    for (const delay of [...SAME_MARK_REST, SAME_MARK_REST[2]!]) {
      const t = Date.now()
      markRound('rev263', { acted: true })
      expect(s.goal?.activation).toBe('disarmed')
      expect(h.pickup.told(S)).toEqual({ times: 0, at: t, next: t + delay, why: 'same-mark' })
      await vi.advanceTimersByTimeAsync(delay)
      expect(s.goal?.activation).toBe('armed')
      expect(h.pickup.peekWoke(S)).toEqual({ goal: 'g-1', minutes: delay / MIN, cause: 'same-mark' })
      h.pickup.consumeWoke(S)
      expect(h.pickup.peekWoke(S)).toBeUndefined()
    }

    // Changing to a new mark and returning to the old mark starts over from 1.
    markRound('rev264', { acted: true })
    markRound('rev263', { acted: true })
    markRound('rev263', { acted: true })
    expect(s.goal?.activation).toBe('armed')

    // Input resets the mark streak.
    markRound('rev263', { acted: true, input: true })
    markRound('rev263', { acted: true })
    markRound('rev263', { acted: true })
    expect(s.goal?.activation).toBe('armed')
    markRound('rev263', { acted: true })
    expect(h.pickup.told(S)?.why).toBe('same-mark')
    await vi.advanceTimersByTimeAsync(SAME_MARK_REST[0]!)
    h.pickup.consumeWoke(S)

    // Separate from `same`: idle waiting fires on round 2 (30m, why:'rest') before same-mark on round 3.
    markRound('r300', { waited: true })
    const tIdle = Date.now()
    markRound('r300', { waited: true })
    expect(h.pickup.told(S)).toEqual({ times: 0, at: tIdle, next: tIdle + IDLE_REST[0]!, why: 'rest' })
    await vi.advanceTimersByTimeAsync(IDLE_REST[0]!)
    expect(h.pickup.peekWoke(S)).toEqual({ goal: 'g-1', minutes: IDLE_REST[0]! / MIN, cause: 'idle' })
    h.pickup.consumeWoke(S)

    // Changing tool errors do not clear same-mark.
    markRound('r400', { error: 'err-a' })
    markRound('r400', { error: 'err-b' })
    markRound('r400', { error: 'err-c' })
    expect(h.pickup.told(S)?.why).toBe('same-mark')
  })

  it('is what a2a_goal_rest asks for: from 5 to 60 minutes, for the session that calls it', async () => {
    type Out = { ok: boolean; until?: string; error?: string; next?: string }
    const asked: unknown[] = [], tools: Array<{ name: string; execute(args: { minutes: number }, exec?: unknown): Promise<Out>; output: { render(args: unknown, out: Out): Array<{ text: string }> } }> = []
    registerGoalRest({ ctx: { tools: { register: (tool: never) => { tools.push(tool) } } } as never, rest: (id, ms) => { asked.push([id, ms]); return id === S }, now: () => 0 })
    const [tool] = tools, call = (minutes: number, id = S): Promise<Out> => tool!.execute({ minutes }, { agent: { id } })
    expect(tool?.name).toBe('a2a_goal_rest')
    expect(await call(REST_MIN)).toEqual({ ok: true, until: '1970-01-01T00:05:00.000Z' }); expect(await call(REST_MAX)).toEqual({ ok: true, until: '1970-01-01T01:00:00.000Z' })
    for (const minutes of [REST_MIN - 1, REST_MAX + 1]) expect(await call(minutes)).toMatchObject({ ok: false, error: 'minutes must be 5 to 60' })
    expect(asked).toEqual([[S, 5 * MIN], [S, 60 * MIN]])
    const none = await call(30, 'session-none'); expect(none).toMatchObject({ ok: false, error: 'no further round of a goal would begin in this session' }); expect(await tool!.execute({ minutes: 30 })).toMatchObject({ ok: false })
    expect(tool!.output.render({}, none)[0]!.text).toMatch(/no further round[^]*Next: end the turn/); expect(tool!.output.render({}, await call(5))[0]!.text).toContain('1970-01-01T00:05:00.000Z')
  })
})
