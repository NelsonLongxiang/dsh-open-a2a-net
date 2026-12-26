// @vitest-environment node
/** A packed log that is looked at again and again, as a page does that stays open: what was walked through once is not walked through again, and what is told is always what stands in the log. */
import { mkdtempSync } from '../temp-dirs.ts'
import { randomBytes } from 'node:crypto'
import { appendFileSync, copyFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { dshEventsPage, type EventsPage } from '../../src/session-events-page.ts'

const read = vi.hoisted(() => ({ bytes: 0, about: undefined as ((length: number, from: number) => void) | undefined }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, readSync: (...args: Parameters<typeof fs.readSync>) => { read.about?.(args[3] as number, args[4] as number); const got = fs.readSync(...args); read.bytes += got; return got } }
})

/** One piece as the host writes it: a line, about a kilobyte that does not pack well. */
const piece = (seq: number, text = randomBytes(700).toString('base64'), checked = 0): Buffer =>
  zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'user/message', seq, time: 1000 + seq, data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })}\n`), { params: { [constants.ZSTD_c_checksumFlag]: checked } })
const pieces = (from: number, to: number): Buffer => Buffer.concat(Array.from({ length: to - from }, (_, n) => piece(from + n)))
const at = (name: string): string => join(mkdtempSync(join(tmpdir(), 'a2a-walked-')), name)
const log = (count: number): string => { const path = at('session.v4.jsonl.zstd'); writeFileSync(path, pieces(0, count)); return path }
/** A page and how many bytes of the log it took. */
const look = (path: string, before?: number): { page: EventsPage; bytes: number } => { read.bytes = 0; const page = dshEventsPage(path, { limit: 5, chars: 4000, ...(before === undefined ? {} : { before }) }); return { page, bytes: read.bytes } }
/** What stands there, read by somebody who never saw this log. */
const anew = (path: string, before?: number): EventsPage => { const copy = at('copy.zstd'); copyFileSync(path, copy); return look(copy, before).page }
const seqs = (page: EventsPage): number[] => page.events.map(event => event.seq)

it('a log that is written on to is walked through once, and then only what came since', () => {
  const path = log(600), first = look(path)
  expect(seqs(first.page)).toEqual([595, 596, 597, 598, 599]); expect(first.bytes).toBeGreaterThan(400_000)
  const second = look(path); expect(second.page).toEqual(first.page); expect(second.bytes).toBeLessThan(20_000)
  appendFileSync(path, pieces(600, 603))
  const third = look(path); expect(seqs(third.page)).toEqual([598, 599, 600, 601, 602]); expect(third.bytes).toBeLessThan(20_000)
  // An older page looks for its place among the pieces, and opens some of them on the way.
  const older = look(path, 300); expect(seqs(older.page)).toEqual([295, 296, 297, 298, 299]); expect(older.page).toEqual(anew(path, 300)); expect(older.bytes).toBeLessThan(40_000)
})

/** One whose last byte is a zero, as that of a checksum may be. */
const endsInZero = (seq: number): Buffer => { for (let n = 0; ; n++) { const packed = piece(seq, String(n), 1); if (packed.at(-1) === 0) return packed } }

it('a log that is being written, was cut or was made anew is told as it stands', () => {
  const path = log(40), next = piece(40), zero = Buffer.concat([pieces(0, 4), endsInZero(4)])
  const change: Array<[string, () => void, number[]]> = [
    ['as it is', () => {}, [35, 36, 37, 38, 39]],
    ['half of a piece', () => { appendFileSync(path, next.subarray(0, 300)) }, [35, 36, 37, 38, 39]],
    ['the rest of it', () => { appendFileSync(path, next.subarray(300)) }, [36, 37, 38, 39, 40]],
    ['cut within a piece', () => { truncateSync(path, pieces(0, 1).length * 20) }, []],
    ['another in its place, as long as that one', () => { writeFileSync(path, randomBytes(0)); writeFileSync(path, pieces(100, 140)) }, [135, 136, 137, 138, 139]],
    ['a longer one moved there', () => { const other = at('other.zstd'); writeFileSync(other, pieces(200, 290)); renameSync(other, path) }, [285, 286, 287, 288, 289]],
    ['one that ends in a zero', () => { writeFileSync(path, zero) }, [0, 1, 2, 3, 4]],
    ['cut by that zero', () => { truncateSync(path, zero.length - 1) }, [0, 1, 2, 3]],
    ['nothing in it', () => { writeFileSync(path, '') }, []],
    ['begun again', () => { appendFileSync(path, pieces(0, 3)) }, [0, 1, 2]],
  ]
  for (const [what, make, now] of change) {
    make()
    const { page } = look(path); expect(page, what).toEqual(anew(path))
    if (what !== 'cut within a piece') expect(seqs(page), what).toEqual(now)
  }
})

it('one that the host cuts back just as it was walked through is told as it stands the next time', () => {
  const path = log(30), whole = readFileSync(path).length; appendFileSync(path, pieces(30, 40)); const size = readFileSync(path).length
  let cut = 0; read.about = (length, from) => { if (from + length === size && length === 32) { cut++; truncateSync(path, whole) } }
  // What this one tells is of no matter: the log was cut under its hands.
  try { look(path) } catch { /* it cannot be read any more */ } finally { read.about = undefined }
  const tells = (): unknown => { try { return look(path).page } catch (error) { return error } }
  expect(cut).toBe(1); expect(tells()).toEqual(anew(path)); expect(seqs(look(path).page)).toEqual([25, 26, 27, 28, 29])
})

it('the eight logs looked at last are known, and no more', () => {
  const [first, second, ...others] = Array.from({ length: 9 }, () => log(60)), known = (path: string): boolean => look(path).bytes < 20_000
  for (const path of [first!, second!, ...others.slice(0, -1)]) expect(known(path)).toBe(false)
  expect(known(first!)).toBe(true); expect(known(others.at(-1)!)).toBe(false)
  expect(known(first!)).toBe(true); expect(known(second!)).toBe(false)
})
