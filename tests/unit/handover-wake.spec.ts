/**
 * #1408 handover wake: a superagent handover that finds its seat joined but cold wakes it once (single flight),
 * retries the team's held work when the seat is up, and waits out a quiet period after a failed wake. Unjoined, archived
 * and live seats are left alone.
 */
import { describe, expect, it } from 'vitest'
import { createHandoverWake, HANDOVER_WAKE_QUIET_CAP, type HandoverWakeDeps } from '../../src/handover-wake.ts'

/** A deferred promise the test settles. */
function deferred(): { promise: Promise<unknown>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((ok, fail) => { resolve = () => { ok(undefined) }; reject = fail })
  return { promise, resolve, reject }
}

function harness(over: Partial<HandoverWakeDeps> = {}) {
  const calls = { materialize: [] as string[], woken: [] as string[], warn: [] as string[] }
  let clock = 1_000
  const flights: Array<ReturnType<typeof deferred>> = [], up = new Set<string>()
  const deps: HandoverWakeDeps = {
    joined: () => true,
    archived: () => false,
    live: id => up.has(id),
    materialize: id => { calls.materialize.push(id); const flight = deferred(); flights.push(flight); return flight.promise.then(() => { up.add(id) }) },
    woken: id => { calls.woken.push(id) },
    warn: message => { calls.warn.push(message) },
    now: () => clock,
    retryAfterMs: 60_000,
    ...over,
  }
  return { wake: createHandoverWake(deps), calls, flights, up, advance: (ms: number) => { clock += ms } }
}

const settle = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)) }

describe('#1408 handover wake', () => {
  it('leaves the seat alone when it is unjoined, archived or live', () => {
    expect(harness({ joined: () => false }).wake('s')).toBe('not-joined')
    expect(harness({ archived: () => true }).wake('s')).toBe('archived')
    expect(harness({ live: () => true }).wake('s')).toBe('live')
    expect(harness({ materialize: () => undefined }).wake('s')).toBe('no-face')
  })

  it('starts one wake per seat while it runs and retries the team once the seat is up', async () => {
    const h = harness()
    expect(h.wake('seat-1')).toBe('started')
    expect(h.wake('seat-1')).toBe('waking')
    expect(h.calls.materialize).toEqual(['seat-1'])
    h.flights[0]!.resolve()
    await settle()
    expect(h.calls.woken).toEqual(['seat-1'])
    expect(h.wake('seat-1')).toBe('live')
    h.up.clear()
    expect(h.wake('seat-1')).toBe('started')
    expect(h.calls.materialize).toEqual(['seat-1', 'seat-1'])
  })

  it('a wake after which the seat is not running has failed: the team is not told to try again at once, and nor does the next one start before the quiet period is over', async () => {
    const h = harness({ live: () => false })
    expect(h.wake('seat-1')).toBe('started')
    h.flights[0]!.resolve()
    await settle()
    expect(h.calls.woken).toEqual([])
    expect(h.calls.warn.join('\n')).toContain('it is not running')
    expect(h.wake('seat-1')).toBe('cooldown')
    expect(h.calls.materialize).toEqual(['seat-1'])
  })

  it('waits out the quiet period after a failed wake, then tries again', async () => {
    const h = harness()
    expect(h.wake('seat-1')).toBe('started')
    h.flights[0]!.reject(new Error('log replay failed'))
    await settle()
    expect(h.calls.woken).toEqual([])
    expect(h.calls.warn.join('\n')).toContain('log replay failed')
    expect(h.wake('seat-1')).toBe('cooldown')
    h.advance(60_001)
    expect(h.wake('seat-1')).toBe('started')
  })

  it('never throws: a failing host read reports no-face and is said', () => {
    const h = harness({ joined: () => { throw new Error('registry gone') } })
    expect(h.wake('seat-1')).toBe('no-face')
    expect(h.calls.warn.join('\n')).toContain('registry gone')
  })
})

describe('#1502 what a failed handover wake leaves for the team\'s health', () => {
  const refusedBy = (reason: string): Error => Object.assign(new Error(`wake refused: ${reason}`), { reason })

  it('keeps the wake guard\'s reason, or wake-failed for any other failure', async () => {
    const h = harness()
    expect(h.wake.refused('seat-1')).toBeUndefined()
    expect([h.wake('seat-1'), h.wake('seat-2')]).toEqual(['started', 'started'])
    h.flights[0]!.reject(refusedBy('memory-budget'))
    h.flights[1]!.reject(new Error('log replay failed'))
    await settle()
    expect(h.wake.refused('seat-1')).toEqual({ reason: 'memory-budget', at: 1_000 })
    expect(h.wake.refused('seat-2')).toEqual({ reason: 'wake-failed', at: 1_000 })
  })

  it('keeps saying it across the quiet period while wakes keep failing, and lets it go two quiet periods after the last', async () => {
    const h = harness()
    h.wake('seat-1')
    h.flights[0]!.reject(refusedBy('memory-budget'))
    await settle()
    h.advance(60_001)
    expect(h.wake.refused('seat-1')?.reason).toBe('memory-budget')
    expect(h.wake('seat-1')).toBe('started')
    expect(h.wake.refused('seat-1')?.reason).toBe('memory-budget')
    h.flights[1]!.reject(refusedBy('heap-budget'))
    await settle()
    expect(h.wake.refused('seat-1')).toEqual({ reason: 'heap-budget', at: 61_001 })
    h.advance(119_999)
    expect(h.wake.refused('seat-1')?.reason).toBe('heap-budget')
    h.advance(1)
    expect(h.wake.refused('seat-1')).toBeUndefined()
  })

  it('lets it go once the seat wakes, or is found live, unjoined or archived', async () => {
    const live = new Set<string>(), gone = new Set<string>(), archived = new Set<string>()
    const h = harness({ live: id => live.has(id), joined: id => !gone.has(id), archived: id => archived.has(id) })
    const seats = ['woken', 'live', 'unjoined', 'archived']
    for (const seat of seats) expect(h.wake(seat)).toBe('started')
    for (const flight of h.flights) flight.reject(refusedBy('memory-budget'))
    await settle()
    for (const seat of seats) expect(h.wake.refused(seat)?.reason).toBe('memory-budget')
    h.advance(60_001)
    expect(h.wake('woken')).toBe('started')
    h.flights[4]!.resolve()
    live.add('woken'); live.add('live'); gone.add('unjoined'); archived.add('archived')
    expect([h.wake('live'), h.wake('unjoined'), h.wake('archived')]).toEqual(['live', 'not-joined', 'archived'])
    await settle()
    for (const seat of seats) expect(h.wake.refused(seat)).toBeUndefined()
  })

  it('is bounded like the quiet periods (#990)', async () => {
    const h = harness({ materialize: () => Promise.reject(refusedBy('memory-budget')) })
    for (let i = 0; i < HANDOVER_WAKE_QUIET_CAP + 3; i++) h.wake(`seat-${String(i)}`)
    await settle()
    expect(h.wake.refused('seat-0')).toBeUndefined()
    expect(h.wake.refused('seat-3')?.reason).toBe('memory-budget')
    expect(h.wake.refused(`seat-${String(HANDOVER_WAKE_QUIET_CAP + 2)}`)?.reason).toBe('memory-budget')
  })
})
