// @vitest-environment node
/** What a session takes in the heap once it is loaded, counted over its log. The logs are made up, in the forms DSH writes them. */
import { randomBytes } from 'node:crypto'
import { closeSync, openSync, readSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { countLogHeapBytes } from '../../src/log-heap-estimate.ts'
import { mkdtempSync } from '../temp-dirs.ts'

vi.mock('node:fs', async original => { const fs = await original<typeof import('node:fs')>(); return { ...fs, openSync: vi.fn(fs.openSync), readSync: vi.fn(fs.readSync), closeSync: vi.fn(fs.closeSync) } })

const home = mkdtempSync(join(tmpdir(), 'a2a-log-heap-'))
const MIB = 1024 * 1024
const events = (count: number, bytes: number, words = ''): string => Array.from({ length: count }, () => `${JSON.stringify({ type: 'assistant/message', text: randomBytes(bytes / 4).toString('hex').repeat(2) + words })}\n`).join('')
/** The figures measured on loaded sessions, with the margin for what loading takes on top. */
const takes = (text: string, perByte: number): number => 1.3 * (Buffer.byteLength(text) * perByte + (text.split('\n').length - 1) * 1_100)
const log = (name: string, ...frames: readonly string[]): string => {
  const path = join(home, name)
  writeFileSync(path, name.endsWith('.zstd') ? Buffer.concat(frames.map(frame => zstdCompressSync(frame))) : frames.join(''))
  return path
}

describe('what a session\'s log takes in the heap', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it.each([
    ['talk, a frame to a few events', 'talk.jsonl.zstd', () => Array.from({ length: 2_000 }, () => events(5, 120, '好的，已经核对')), 1.65],
    ['one frame of all there was, long pages first and tens of thousands of short words after them', 'brought.jsonl.zstd', () => ['{"format":4}\n', events(60, 60_000) + events(40_000, 40), events(5, 120)], 1.05],
    ['one that is not packed', 'plain.jsonl', () => [events(500, 4_000)], 1.05],
  ])('counts all of it: %s', async (_, name, frames, perByte) => {
    const all = frames(), counted = await countLogHeapBytes(log(name, ...all), Infinity)
    expect(Math.abs(counted! - takes(all.join(''), perByte))).toBeLessThanOrEqual(1)
  })

  it('counts characters beyond Latin-1 for the piece they stand in, so for no less than they take', async () => {
    const page = events(40, 60_000), counted = await countLogHeapBytes(log('one-word.jsonl.zstd', page, events(1, 40, '好'), page), Infinity)
    const narrow = takes(page + page, 1.05)
    expect(counted).toBeGreaterThan(narrow + 1.3 * 0.6 * 60_000)
    expect(counted).toBeLessThan(narrow + 1.3 * 0.6 * 2 * 256 * 1024)
  })

  it('counts one that is cut off or damaged up to there', async () => {
    const before = events(200, 4_000), rest = zstdCompressSync(events(200, 4_000)), path = log('cut.jsonl.zstd', before), whole = await countLogHeapBytes(path, Infinity)
    writeFileSync(path, Buffer.concat([zstdCompressSync(before), rest.subarray(0, 40)]))
    expect(await countLogHeapBytes(path, Infinity)).toBe(whole)
    writeFileSync(path, Buffer.concat([zstdCompressSync(before), randomBytes(5_000), rest]))
    expect(await countLogHeapBytes(path, Infinity)).toBe(whole)
  })

  it('ends at the most it is asked for, and reads no further', async () => {
    for (const name of ['long.jsonl', 'long.jsonl.zstd']) {
      const path = log(name, ...Array.from({ length: 100 }, () => events(10, 8_000)))
      vi.clearAllMocks()
      expect(await countLogHeapBytes(path, MIB), name).toBe(MIB)
      expect(vi.mocked(readSync).mock.calls.length, name).toBeLessThan(8)
    }
  })

  it.each(['open.jsonl', 'open.jsonl.zstd'])('leaves the host its turns, and the log closed in each of them, so that its folder can be moved: %s', async name => {
    const path = log(name, ...Array.from({ length: 100 }, () => events(10, 8_000)))
    vi.clearAllMocks()
    const open = (): number => vi.mocked(openSync).mock.calls.length - vi.mocked(closeSync).mock.calls.length
    let over = false, turns = 0
    const counted = countLogHeapBytes(path, Infinity).finally(() => { over = true })
    while (!over) {
      await new Promise(resolve => setImmediate(resolve))
      expect(open()).toBe(0)
      turns += 1
    }
    expect(await counted).toBeGreaterThan(8 * MIB)
    expect(vi.mocked(openSync).mock.calls.length).toBeGreaterThan(5)
    expect(turns).toBeGreaterThan(5)
  })

  it.each([['open.jsonl', 'open'], ['open.jsonl.zstd', 'open'], ['open.jsonl', 'read']])('says nothing of one that could not be read to its end: %s, %s', async (name, syscall) => {
    const path = log(name, ...Array.from({ length: 100 }, () => events(10, 8_000)))
    vi.clearAllMocks()
    let calls = 0
    const held = vi.mocked(syscall === 'open' ? openSync : readSync), real = held.getMockImplementation()! as (...args: unknown[]) => number
    held.mockImplementation(((...args: unknown[]) => { if (++calls === 3) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall }); return real(...args) }) as never)
    try { expect(await countLogHeapBytes(path, Infinity)).toBeUndefined() } finally { held.mockImplementation(real as never) }
    expect(calls).toBe(3)
    expect(vi.mocked(closeSync).mock.calls.length).toBe(vi.mocked(openSync).mock.results.filter(({ type }) => type === 'return').length)
    expect(await countLogHeapBytes(path, Infinity)).toBeGreaterThan(8 * MIB)
  })

  it('says nothing of one it cannot read', async () => {
    const noise = join(home, 'noise.jsonl.zstd')
    writeFileSync(noise, randomBytes(300_000))
    for (const path of [noise, log('empty.jsonl.zstd'), join(home, 'gone.jsonl.zstd'), join(home, 'gone.jsonl'), home]) expect(await countLogHeapBytes(path, Infinity), path).toBeUndefined()
  })
})
