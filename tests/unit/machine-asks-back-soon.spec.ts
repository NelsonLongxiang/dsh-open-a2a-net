// @vitest-environment node
/**
 * Fast recovery after silent network drop (`TASK-180` / `PATCH-178/2-back-soon.diff`):
 * 1. Reporter long-poll timeout tightened from 60 s to 30 s (host replies by 25 s).
 *    After a line was established (received an ask or stayed open >= 1 s), a drop gets ONE fast 1 s retry
 *    before falling back to `--interval` (`every * 1000`), resetting on the next established `ok: true`;
 *    unestablished drops and immediate-empty responses keep full `--interval` / 1 s throttle.
 * 2. Host `MachineAsks` dispatches to the most recently arrived waiting connection first (LIFO)
 *    and skips any waiter whose connection is already closed (`!alive()` / aborted).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MachineAsks } from '../../src/machine-asks.ts'

const dirs: string[] = []
const tmp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }

afterEach(() => {
  vi.useRealTimers()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('host MachineAsks newest-first & skip-closed dispatch (TASK-180)', () => {
  it('dispatches to the most recently arrived waiter first (LIFO)', async () => {
    let clock = Date.parse('2026-12-29T11:00:00.000Z')
    const asks = new MachineAsks(() => clock)
    const ac1 = new AbortController(), ac2 = new AbortController(), ac3 = new AbortController()

    const w1 = asks.next('rep-1', ac1.signal, 'page', 25_000)
    clock += 1_000
    const w2 = asks.next('rep-1', ac2.signal, 'page', 25_000)
    clock += 1_000
    const w3 = asks.next('rep-1', ac3.signal, 'page', 25_000)

    const pAsk1 = asks.ask('rep-1', 'claude-code:s1', { seq: 1 }, 'page', 5_000)
    const got3 = await w3
    expect(got3).toBeDefined()
    expect((got3 as unknown as { seq: number }).seq).toBe(1)
    expect(asks.answer(got3!.id, { ok: 1 })).toBe(true)
    expect(await pAsk1).toEqual({ ok: 1 })

    const pAsk2 = asks.ask('rep-1', 'claude-code:s1', { seq: 2 }, 'page', 5_000)
    const got2 = await w2
    expect(got2).toBeDefined()
    expect((got2 as unknown as { seq: number }).seq).toBe(2)
    expect(asks.answer(got2!.id, { ok: 2 })).toBe(true)
    expect(await pAsk2).toEqual({ ok: 2 })

    const pAsk3 = asks.ask('rep-1', 'claude-code:s1', { seq: 3 }, 'page', 5_000)
    const got1 = await w1
    expect(got1).toBeDefined()
    expect((got1 as unknown as { seq: number }).seq).toBe(3)
    expect(asks.answer(got1!.id, { ok: 3 })).toBe(true)
    expect(await pAsk3).toEqual({ ok: 3 })

    asks.end()
  })

  it('skips closed waiters (alive() === false) and delivers to the newest live waiter or queues for the next live poll', async () => {
    let clock = Date.parse('2026-12-29T11:00:00.000Z')
    const asks = new MachineAsks(() => clock)
    const ac1 = new AbortController(), ac2 = new AbortController(), ac3 = new AbortController()
    let alive1 = true, alive2 = true, alive3 = true

    const w1 = asks.next('rep-1', ac1.signal, 'page', 25_000, () => alive1)
    const w2 = asks.next('rep-1', ac2.signal, 'page', 25_000, () => alive2)
    const w3 = asks.next('rep-1', ac3.signal, 'page', 25_000, () => alive3)

    // Newest waiter's socket closed silently before abort event fired
    alive3 = false

    const pAsk1 = asks.ask('rep-1', 'claude-code:s1', { seq: 10 }, 'page', 5_000)
    expect(await w3).toBeUndefined()
    const got2 = await w2
    expect(got2).toBeDefined()
    expect((got2 as unknown as { seq: number }).seq).toBe(10)
    expect(asks.answer(got2!.id, { ok: 10 })).toBe(true)
    expect(await pAsk1).toEqual({ ok: 10 })

    // Remaining waiter also closes -> ask falls back into line.asks instead of being dropped
    alive1 = false
    const pAsk2 = asks.ask('rep-1', 'claude-code:s1', { seq: 20 }, 'page', 5_000)
    expect(await w1).toBeUndefined()

    // An already-closed next() call must NOT consume the queued ask
    const acDead = new AbortController()
    expect(await asks.next('rep-1', acDead.signal, 'page', 25_000, () => false)).toBeUndefined()

    // A fresh live waiter picks up the queued ask cleanly
    const acFresh = new AbortController()
    const gotFresh = await asks.next('rep-1', acFresh.signal, 'page', 25_000, () => true)
    expect(gotFresh).toBeDefined()
    expect((gotFresh as unknown as { seq: number }).seq).toBe(20)
    expect(asks.answer(gotFresh!.id, { ok: 20 })).toBe(true)
    expect(await pAsk2).toEqual({ ok: 20 })

    asks.end()
  })
})

describe('reporter serve() 30s timeout and one-shot fast retry for established lines (TASK-180)', () => {
  it('uses 30_000 ms timeout, waits full --interval before line is established, grants one 1 s fast retry after established drop, falls back to --interval, and resets on recovery', async () => {
    vi.useFakeTimers()
    const { reporter } = await import('../../cli/reporter.mjs')
    const home = tmp('t180-home-'), folder = tmp('t180-cli-')
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const askedTimeouts: number[] = []
    const retryTimes: number[] = []
    let step = 0
    // Park the first 2 of the 3 page pollers; trace the 3rd so timing is exact.
    let parked = 0

    const call = async (method: string, path: string, _body?: unknown, ms?: number) => {
      if (path === '/__dsh_a2a/user/sessions' && method === 'POST') return { ok: true, count: 0 }
      if (path.startsWith('/__dsh_a2a/user/sessions/asked') && method === 'GET') {
        askedTimeouts.push(ms ?? -1)
        if (parked < 2) {
          parked += 1
          return await new Promise(() => undefined)
        }
        retryTimes.push(Date.now())
        step += 1
        // 1: Drop BEFORE established -> must wait full --interval (60s)
        if (step === 1) throw new Error('initial drop')
        // 2: Immediate empty ok (<1s) -> must NOT mark established, pauses 1s
        if (step === 2) return { ok: true }
        // 3: Drop still unestablished -> must wait full --interval (60s)
        if (step === 3) throw new Error('still unestablished drop')
        // 4: Held open 1.5s then ok -> establishes line (fastUsed=false)
        if (step === 4) {
          await new Promise(r => setTimeout(r, 1_500))
          return { ok: true }
        }
        // 5: Drop after established -> ONE fast 1s retry
        if (step === 5) throw new Error('drop after established 1')
        // 6: Still down -> falls back to full --interval (60s)
        if (step === 6) throw new Error('drop after established 2')
        // 7: Recovers after 1.5s -> resets fastUsed=false
        if (step === 7) {
          await new Promise(r => setTimeout(r, 1_500))
          return { ok: true }
        }
        // 8: Drops again -> gets ONE fast 1s retry again
        if (step === 8) throw new Error('drop after recovery')
        return await new Promise(() => undefined)
      }
      return { ok: true }
    }

    const rep = reporter({
      homeName: 'test-home',
      machine: { id: 'aabbccddeeff', name: 'TestMac' },
      home: '112233445566',
      files: home,
      folder,
      call,
      sources: [],
    })

    const running = rep.on(60)
    try {
      // Total needed: 60 + 1 + 60 + 1.5 + 1 + 60 + 1.5 + 1 = 186s
      for (let i = 0; i < 200; i++) await vi.advanceTimersByTimeAsync(1_000)
    } finally {
      spy.mockRestore()
    }

    // All GET /asked calls must use 30_000 ms timeout (not 60_000)
    expect(askedTimeouts.length).toBeGreaterThanOrEqual(9)
    expect(askedTimeouts.every(ms => ms === 30_000)).toBe(true)

    const gaps = retryTimes.slice(1).map((t, i) => t - retryTimes[i]!)
    expect(gaps.slice(0, 8)).toEqual([
      60_000, // step 1->2: unestablished drop waits full --interval
      1_000,  // step 2->3: immediate empty ok throttled 1s
      60_000, // step 3->4: still unestablished drop waits full --interval
      1_500,  // step 4->5: established (held 1.5s) -> immediate next poll
      1_000,  // step 5->6: established drop gets ONE fast 1s retry
      60_000, // step 6->7: second consecutive drop falls back to full --interval
      1_500,  // step 7->8: recovered (held 1.5s) -> resets fastUsed
      1_000,  // step 8->9: post-recovery drop gets fast 1s retry again
    ])

    void running
  })
})
