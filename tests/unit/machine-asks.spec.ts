/** Questions for a machine that opens no port: its report program waits here for them and brings the answers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MACHINE_ANSWER_MS, MACHINE_DOES_MS, MACHINE_WAIT_MS, MachineAsks } from '../../src/machine-asks.ts'
import type { EventsPage } from '../../src/session-events-page.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })
const HERE = new AbortController().signal, PAGE = { limit: 5, chars: 100 }
/** A page that is told from others by its number. */
const page = (next: number): EventsPage => ({ events: [], next })

describe('questions for a machine', () => {
  it('reach it where it waits, or as soon as it waits again, and its answers go to whoever asked', async () => {
    const asks = new MachineAsks(), waits = asks.next('m1', HERE)
    expect([asks.hears('m1'), asks.hears('m2')]).toEqual([true, false])
    // A line of its own for each kind: what waits for a page is given no words.
    expect([asks.hears('m1', 'say'), await asks.ask('m1', 's1', { text: 'hello' }, 'say')]).toEqual([false, undefined])
    const one = asks.ask('m1', 's1', { ...PAGE, before: 7, said: true }), two = asks.ask('m1', 's2', PAGE)
    const first = await waits
    expect(first).toEqual({ id: expect.any(String), session: 's1', limit: 5, chars: 100, before: 7, said: true })
    const second = await asks.next('m1', HERE)
    expect(second).toMatchObject({ session: 's2' })
    expect([asks.answer(second!.id, page(2)), asks.answer(first!.id, {}), asks.answer(first!.id, page(1)), asks.answer('made up', page(3))]).toEqual([true, true, false, false])
    // The machine could not read the first.
    expect(await Promise.all([one, two])).toEqual([{}, page(2)])
  })

  it('get no answer from a machine that is not there, that has gone, or that does not answer in time', async () => {
    const asks = new MachineAsks()
    expect(await asks.ask('m1', 's1', PAGE)).toBeUndefined()
    // It waited and nothing came; then it did not come back.
    const waits = asks.next('m1', HERE)
    await vi.advanceTimersByTimeAsync(MACHINE_WAIT_MS)
    expect(await waits).toBeUndefined()
    expect(asks.hears('m1')).toBe(true)
    const late = asks.ask('m1', 's1', PAGE)
    await vi.advanceTimersByTimeAsync(MACHINE_ANSWER_MS)
    expect(await late).toBeUndefined()
    // What nobody waits for any more is not handed out.
    const again = asks.next('m1', HERE, 'page', 1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await again).toBeUndefined()
    // Between two waits it reads a page, which may take a while.
    await vi.advanceTimersByTimeAsync(29_000)
    expect(asks.hears('m1')).toBe(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks.hears('m1')).toBe(false)
    expect(await asks.ask('m1', 's1', PAGE)).toBeUndefined()
  })

  it('are not lost when the wait they would go to has ended with its connection; of two that wait one gets it', async () => {
    const asks = new MachineAsks(), line = new AbortController(), waits = asks.next('m1', line.signal)
    line.abort()
    expect(await waits).toBeUndefined()
    const first = asks.ask('m1', 's1', PAGE), old = asks.next('m1', HERE)
    expect(await old).toMatchObject({ session: 's1' })
    asks.answer((await old)!.id, page(1))
    expect(await first).toEqual(page(1))
    // Newest waiting connection gets the ask first (LIFO) so a freshly reconnected reporter beats a potentially half-open older socket; both asks are delivered and answered.
    const waits2 = asks.next('m1', HERE), waits3 = asks.next('m1', HERE), other = asks.ask('m1', 's2', PAGE), third = asks.ask('m1', 's3', PAGE)
    const [question, next] = [await waits3, await waits2]
    expect([question, next]).toMatchObject([{ session: 's2' }, { session: 's3' }])
    asks.answer(question!.id, page(2)); asks.answer(next!.id, page(3))
    expect(await Promise.all([other, third])).toEqual([page(2), page(3)])
    expect(await asks.next('m1', AbortSignal.abort())).toBeUndefined()
  })

  it('are not kept waiting by a host that goes away', async () => {
    const asks = new MachineAsks(), waits = asks.next('m1', HERE), asked = asks.ask('m1', 's1', PAGE)
    expect(await waits).toMatchObject({ session: 's1' })
    const again = asks.next('m1', HERE)
    asks.end()
    expect(await Promise.all([again, asked])).toEqual([undefined, undefined])
  })

  it('stand in line only so long', async () => {
    const asks = new MachineAsks(), waits = asks.next('m1', HERE, 'page', 1)
    await vi.advanceTimersByTimeAsync(1); await waits
    const all = Array.from({ length: 20 }, (_, n) => asks.ask('m1', `s${String(n)}`, PAGE))
    expect(await Promise.all(all.slice(16))).toEqual([undefined, undefined, undefined, undefined])
    await vi.advanceTimersByTimeAsync(MACHINE_ANSWER_MS)
    expect(await Promise.all(all)).toEqual(Array(20).fill(undefined))
  })

  it('bring something to be done on the does line, and what came of it; an answer that cannot be read is a failure', async () => {
    const asks = new MachineAsks()
    const wPage = asks.next('m1', HERE, 'page')
    expect(asks.hears('m1', 'does')).toBe(false)
    expect(await asks.does('m1', { do: 'stop', session: 'fake:s1' })).toBeUndefined()

    const w1 = asks.next('m1', HERE, 'does')
    expect(asks.hears('m1', 'does')).toBe(true)
    const b = { mark: 'a'.repeat(64), name: 'Desk' }
    const pOpen = asks.does('m1', { do: 'open', harness: 'antigravity', folder: '/tmp/w', asksFirst: true }, 'req-open', b)
    const q1 = await w1
    expect(q1).toEqual({
      id: expect.any(String),
      does: { do: 'open', harness: 'antigravity', folder: '/tmp/w', asksFirst: true },
      request: 'req-open',
      browser: b,
    })
    expect(asks.answer(q1!.id, { did: { ok: true, id: 'antigravity:abc-1', extra: 'stripped' } })).toBe(true)
    expect(asks.answer(q1!.id, { did: { ok: true, id: 'antigravity:abc-2' } })).toBe(false)
    expect(await pOpen).toEqual({ ok: true, id: 'antigravity:abc-1' })

    // Unreadable/mismatched did -> fixed failed HarnessDid (no raw error text).
    const w2 = asks.next('m1', HERE, 'does')
    const pAns = asks.does('m1', { do: 'answer', session: 'antigravity:abc-1', key: 'k1', option: 'once' })
    const q2 = await w2
    expect(q2).toEqual({ id: expect.any(String), does: { do: 'answer', session: 'antigravity:abc-1', key: 'k1', option: 'once' } })
    expect(asks.answer(q2!.id, { did: { ok: true, taken: 'bogus' } })).toBe(true)
    expect(await pAns).toEqual({ ok: false, code: 'failed' })

    // Timeout at MACHINE_DOES_MS (30s) rather than MACHINE_ANSWER_MS (10s).
    const w3 = asks.next('m1', HERE, 'does')
    const pTimeout = asks.does('m1', { do: 'stop', session: 'fake:s1' })
    await w3
    let over = false
    const done = pTimeout.then(value => { over = true; return value })
    await vi.advanceTimersByTimeAsync(MACHINE_DOES_MS - 1)
    expect(over).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await done).toBeUndefined()

    // end() resolves waiting does() and page waits with undefined.
    const wEnd = asks.next('m2', HERE, 'does')
    const pEnd = asks.does('m2', { do: 'stop', session: 'fake:s1' })
    await wEnd
    asks.end()
    expect(await Promise.all([wPage, pEnd])).toEqual([undefined, undefined])
  })

  it('sweeps idle lines past AWAY_MS on next() while preserving live reporters', async () => {
    const asks = new MachineAsks()
    const lineCount = () => (asks as unknown as { lines: Map<string, unknown> }).lines.size
    const liveWait = asks.next('live-reporter', HERE, 'page')
    for (let i = 0; i < 10; i++) await asks.next(`old-${String(i)}`, AbortSignal.abort(), 'page')
    expect(lineCount()).toBe(11)
    await vi.advanceTimersByTimeAsync(30_001)
    const fresh = asks.next('fresh-reporter', HERE, 'page')
    expect(lineCount()).toBe(2)
    expect(asks.hears('live-reporter', 'page')).toBe(true)
    expect(asks.hears('fresh-reporter', 'page')).toBe(true)
    expect(asks.hears('old-0', 'page')).toBe(false)
    asks.end()
    expect(await Promise.all([liveWait, fresh])).toEqual([undefined, undefined])
  })
})
