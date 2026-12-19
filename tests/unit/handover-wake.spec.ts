/**
 * #1408 handover wake: a superagent handover that finds its seat joined but cold wakes it once (single flight),
 * retries the team's held work when the seat is up, and waits out a quiet period after a failed wake. Off, unjoined,
 * archived and live seats are left alone.
 */
import { describe, expect, it } from 'vitest'
import { createHandoverWake, type HandoverWakeDeps } from '../../src/handover-wake.ts'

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
  const flights: Array<ReturnType<typeof deferred>> = []
  const deps: HandoverWakeDeps = {
    enabled: () => true,
    joined: () => true,
    archived: () => false,
    live: () => false,
    materialize: id => { calls.materialize.push(id); const flight = deferred(); flights.push(flight); return flight.promise },
    woken: id => { calls.woken.push(id) },
    warn: message => { calls.warn.push(message) },
    now: () => clock,
    retryAfterMs: 60_000,
    ...over,
  }
  return { wake: createHandoverWake(deps), calls, flights, advance: (ms: number) => { clock += ms } }
}

const settle = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)) }

describe('#1408 handover wake', () => {
  it('leaves the seat alone when the host did not opt in, or the seat is unjoined, archived or live', () => {
    expect(harness({ enabled: () => false }).wake('s')).toBe('off')
    expect(harness({ joined: () => false }).wake('s')).toBe('not-joined')
    expect(harness({ archived: () => true }).wake('s')).toBe('archived')
    expect(harness({ live: () => true }).wake('s')).toBe('live')
    expect(harness({ materialize: () => undefined }).wake('s')).toBe('no-face')
  })

  it('#1488: is decided per seat, so a seat the host unloaded for being idle wakes even with the host not opted in', () => {
    const asked: string[] = []
    const h = harness({ enabled: id => { asked.push(id); return id === 'idle-released' } })
    expect(h.wake('cold')).toBe('off')
    expect(h.wake('idle-released')).toBe('started')
    expect(asked).toEqual(['cold', 'idle-released'])
    expect(h.calls.materialize).toEqual(['idle-released'])
  })

  it('starts one wake per seat while it runs and retries the team once the seat is up', async () => {
    const h = harness()
    expect(h.wake('seat-1')).toBe('started')
    expect(h.wake('seat-1')).toBe('waking')
    expect(h.calls.materialize).toEqual(['seat-1'])
    h.flights[0]!.resolve()
    await settle()
    expect(h.calls.woken).toEqual(['seat-1'])
    expect(h.wake('seat-1')).toBe('started')
    expect(h.calls.materialize).toEqual(['seat-1', 'seat-1'])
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
