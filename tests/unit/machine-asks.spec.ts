/** Questions for a machine that opens no port: its report program waits here for them and brings the answers. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MACHINE_ANSWER_MS, MACHINE_WAIT_MS, MachineAsks } from '../../src/machine-asks.ts'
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
    const waits2 = asks.next('m1', HERE), waits3 = asks.next('m1', HERE), other = asks.ask('m1', 's2', PAGE), third = asks.ask('m1', 's3', PAGE)
    const [question, next] = [await waits2, await waits3]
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
})
