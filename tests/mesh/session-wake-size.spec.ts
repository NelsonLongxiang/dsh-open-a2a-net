// @vitest-environment node
/** What loading a large session takes of this host's memory, in the owner's list: counted over its log, without loading it. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as counting from '../../src/log-heap-estimate.ts'
import { ASKS, HAS, host } from './owner-sessions.ts'

const MIB = 1024 * 1024, LINE = `${JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'a'.repeat(30) } })}\n`
afterEach(() => { vi.restoreAllMocks() })

/** A host that lets its sessions take 20 MiB: one that is loaded and one that is not, whose logs come only now. */
async function made(lines: number, limits: object = { wakeMemoryBudgetMiB: 20 }) {
  const memory = { rss: 6 * MIB, heapUsed: 6 * MIB, heapSizeLimit: 40 * MIB }, h = await host(limits)
  h.node.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ ...memory })) as never)
  h.unload()
  const log = (id: string, count: number): void => { const dir = join(h.home, 'sessions', 'x', id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'session.v3.jsonl'), LINE.repeat(count)) }
  log(ASKS, lines); log(HAS, lines)
  const wake = async (id: string, delegate?: string) => ((await h.call('GET', 'user/sessions', undefined, delegate)).sessions as Array<{ id: string; wake?: { takes: number } }>).find(row => row.id === id)?.wake
  /** What is said of it once its log was counted. */
  const said = async (id: string) => await vi.waitFor(async () => { const now = await wake(id); expect(now).toBeDefined(); return now! }, { timeout: 5_000 })
  return { h, memory, log, wake, said }
}

describe('what loading a large session takes, in the owner\'s list', () => {
  it('is said once its log was counted, beside what the host has for its sessions', async () => {
    const counted = vi.spyOn(counting, 'countLogHeapBytes'), { h, memory, wake, said } = await made(7_500)
    expect(await wake(HAS)).toBeUndefined()
    const { takes } = await said(HAS)
    // Less than the 20 times its size that would do without counting.
    expect(takes).toBeGreaterThanOrEqual(10); expect(takes).toBeLessThan(14)
    expect(await wake(HAS)).toStrictEqual({ takes, limit: 20 })
    expect(await said(ASKS)).toStrictEqual({ takes, limit: 20 })
    // Figures alone: whoever may list the sessions sees them.
    expect(await wake(HAS, h.token('session.list'))).toStrictEqual({ takes, limit: 20 })
    // The heap of the process is the narrower limit: 85% of 20 MiB.
    memory.heapSizeLimit = 20 * MIB
    expect(await wake(HAS)).toStrictEqual({ takes, limit: 17 })
    // Each was counted once.
    expect(counted).toHaveBeenCalledTimes(2)
  })

  it('is not said of an ordinary one, nor on a host that sets no limit, and nothing is counted for it', async () => {
    const counted = vi.spyOn(counting, 'countLogHeapBytes')
    for (const [lines, wakeMemoryBudgetMiB] of [[4_500, 20], [7_500, 0]] as const) {
      const { wake } = await made(lines, { wakeMemoryBudgetMiB })
      expect(await wake(HAS)).toBeUndefined(); expect(await wake(ASKS)).toBeUndefined()
    }
    expect(counted).not.toHaveBeenCalled()
  })

  it('grows with the log; that is counted anew when it is larger by a quarter, or smaller', async () => {
    const counted = vi.spyOn(counting, 'countLogHeapBytes'), { log, wake, said } = await made(7_500), { takes } = await said(ASKS), times = counted.mock.calls.length
    log(ASKS, 9_000)
    expect((await wake(ASKS))!.takes).toBeCloseTo(takes * 1.2, -0.5); expect(counted).toHaveBeenCalledTimes(times)
    let give = (_: number): void => undefined
    const later = () => counted.mockImplementationOnce(() => new Promise(resolve => { give = resolve }))
    later(); log(ASKS, 9_400)
    // What is known already, while it is counted anew, however often somebody looks.
    for (let looks = 0; looks < 3; looks++) expect((await wake(ASKS))!.takes).toBeGreaterThan(takes)
    await vi.waitFor(() => { expect(counted).toHaveBeenCalledTimes(times + 1) }); give(17 * MIB)
    await vi.waitFor(async () => { expect((await wake(ASKS))!.takes).toBe(17) })
    // Made empty in place: the old figure says nothing of it.
    later(); log(ASKS, 7_000)
    expect(await wake(ASKS)).toBeUndefined()
    await vi.waitFor(() => { expect(counted).toHaveBeenCalledTimes(times + 2) }); give(12 * MIB)
    await vi.waitFor(async () => { expect((await wake(ASKS))!.takes).toBe(12) })
  })

  it('is still known when the log grows on while it is being counted anew', async () => {
    const counted = vi.spyOn(counting, 'countLogHeapBytes'), { h, log, wake, said } = await made(7_500), { takes } = await said(HAS)
    let give = (_: number | undefined): void => undefined
    counted.mockImplementationOnce(() => new Promise(resolve => { give = resolve })).mockImplementation(() => new Promise(() => undefined))
    log(HAS, 9_500); expect((await wake(HAS))!.takes).toBeGreaterThan(takes)
    // It leaves memory, which has it counted once more.
    log(HAS, 9_600); h.unload()
    expect((await wake(HAS))!.takes).toBeGreaterThan(takes)
    // The first count comes to nothing: the later one is waited for all the same.
    const times = counted.mock.calls.length
    give(undefined)
    await vi.waitFor(() => { expect(counted).toHaveBeenCalledTimes(times + 1) })
    expect((await wake(HAS))!.takes).toBeGreaterThan(takes)
  })
})
