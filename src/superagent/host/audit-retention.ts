/**
 * Retention for an append-only `.jsonl` audit file (#1094): keep the newest part in place, move the older rows to an
 * archive segment, never delete a row.
 *
 * The live file keeps the rows from the last `maxAgeMs` and, when it is still over `maxBytes`, only the newest
 * `maxBytes * lowWaterRatio` bytes (so the next trim is not a few rows away). The cut always falls on a row boundary, so
 * the live file starts at a row and the bounded tail reader (jsonl-tail.ts) keeps reading the newest rows first. Rows are
 * copied byte for byte in fixed chunks: no whole-file read, no re-encoding of multi-byte text.
 *
 * Order of writes: the archive segment first, then a temporary copy of the kept part, then one atomic rename over the live
 * file. A failure before the rename removes what it wrote and leaves the live file as it was; a crash can only leave a row
 * in both places, never in neither.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/audit-retention
 */
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** What to keep in the live file. */
export interface AuditRetention {
  /** Rows older than this (by their `at`) move to the archive. */
  readonly maxAgeMs: number
  /** The live file may not stay larger than this. */
  readonly maxBytes: number
  /** After a size trim the live file holds at most `maxBytes * lowWaterRatio` (0 < ratio <= 1). */
  readonly lowWaterRatio: number
  /** Where archive segments go. */
  readonly archiveDir: string
  /** Copy and scan chunk. */
  readonly chunkBytes: number
}

export interface TrimResult {
  readonly archivedBytes: number
  readonly keptBytes: number
  /** The archive segment's path. */
  readonly segment: string
}

const NEWLINE = 0x0a
/** A row longer than this is never buffered whole; it counts as unreadable and goes with the older part. */
const ROW_MAX_BYTES = 1024 * 1024

function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length)
  const got = readSync(fd, buffer, 0, length, position)
  return got === length ? buffer : buffer.subarray(0, got)
}

/** The `at` time of one row's bytes, or undefined when the row is not an audit row. */
function rowTime(row: Buffer): number | undefined {
  try {
    const at = (JSON.parse(row.toString('utf8')) as { at?: unknown } | null)?.at
    const time = typeof at === 'string' ? Date.parse(at) : Number.NaN
    return Number.isNaN(time) ? undefined : time
  } catch { return undefined }
}

/** Start of the first row at or after the cutoff. Rows before it, readable or not, are the old part. */
function ageCut(fd: number, size: number, cutoff: number, chunkBytes: number): number {
  let rowStart = 0
  let pending: Buffer[] = []
  let pendingBytes = 0
  let position = 0
  while (position < size) {
    const chunk = readAt(fd, position, Math.min(chunkBytes, size - position))
    if (chunk.length === 0) break
    let from = 0
    for (let i = chunk.indexOf(NEWLINE, from); i !== -1; i = chunk.indexOf(NEWLINE, from)) {
      const rowEnd = position + i + 1
      const oversized = pendingBytes + (i - from) > ROW_MAX_BYTES
      const time = oversized ? undefined : rowTime(Buffer.concat([...pending, chunk.subarray(from, i)]))
      if (time !== undefined && time >= cutoff) return rowStart
      pending = []
      pendingBytes = 0
      rowStart = rowEnd
      from = i + 1
    }
    if (from < chunk.length && pendingBytes < ROW_MAX_BYTES) { pending.push(chunk.subarray(from)); pendingBytes += chunk.length - from }
    position += chunk.length
  }
  // Every complete row is old. An unfinished last row is left where it is.
  return rowStart
}

/** Start of the first row at or after `from` (a row boundary at or past it). */
function boundaryAtOrAfter(fd: number, size: number, from: number, chunkBytes: number): number {
  if (from <= 0) return 0
  let position = from - 1
  while (position < size) {
    const chunk = readAt(fd, position, Math.min(chunkBytes, size - position))
    if (chunk.length === 0) break
    const hit = chunk.indexOf(NEWLINE)
    if (hit !== -1) return position + hit + 1
    position += chunk.length
  }
  return size
}

function copyRange(from: number, start: number, end: number, to: number, chunkBytes: number): void {
  for (let position = start; position < end;) {
    const chunk = readAt(from, position, Math.min(chunkBytes, end - position))
    if (chunk.length === 0) throw new Error('audit file shrank while it was being trimmed')
    let written = 0
    while (written < chunk.length) written += writeSync(to, chunk, written, chunk.length - written)
    position += chunk.length
  }
}

const stamp = (time: number | undefined): string => time === undefined ? 'unknown' : new Date(time).toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')

/** The times of the first and last row of the old part, for the segment's name. */
function span(fd: number, cut: number): string {
  const head = readAt(fd, 0, Math.min(cut, 64 * 1024))
  const first = rowTime(head.subarray(0, Math.max(0, head.indexOf(NEWLINE))))
  const tailLength = Math.min(cut, 64 * 1024)
  const tail = readAt(fd, cut - tailLength, tailLength)
  const end = tail.length > 0 && tail[tail.length - 1] === NEWLINE ? tail.length - 1 : tail.length
  const last = rowTime(tail.subarray(tail.lastIndexOf(NEWLINE, end - 1) + 1, end))
  return `${stamp(first)}_${stamp(last)}`
}

/**
 * Archive the old part of an audit file once it is past its age or size limit.
 * @param path - the live file.
 * @param retention - what to keep.
 * @param nowMs - the clock.
 * @returns what moved, or undefined when nothing was past a limit (or the file is absent or empty).
 * @throws when the archive or the replacement cannot be written; the live file is then unchanged.
 */
export function trimAuditFile(path: string, retention: AuditRetention, nowMs: number): TrimResult | undefined {
  let fd: number
  try { fd = openSync(path, 'r') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  let segment: string | undefined
  let temporary: string | undefined
  let renamed = false
  try {
    const size = fstatSync(fd).size
    if (size <= 0) return undefined
    const chunk = Math.max(1, Math.floor(retention.chunkBytes))
    const byAge = ageCut(fd, size, nowMs - retention.maxAgeMs, chunk)
    const keep = Math.floor(retention.maxBytes * Math.min(1, Math.max(0.01, retention.lowWaterRatio)))
    const bySize = size > retention.maxBytes ? boundaryAtOrAfter(fd, size, size - keep, chunk) : 0
    const cut = Math.max(byAge, bySize)
    if (cut <= 0) return undefined

    mkdirSync(retention.archiveDir, { recursive: true, mode: 0o700 })
    const base = join(retention.archiveDir, `${basenameOf(path)}.${span(fd, cut)}`)
    let out = -1
    for (let n = 0; out === -1 && n < 100; n++) {
      const candidate = `${base}${n === 0 ? '' : `.${String(n)}`}.jsonl`
      try { out = openSync(candidate, 'wx', 0o600); segment = candidate } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    if (out === -1 || segment === undefined) throw new Error('no free archive segment name')
    try { copyRange(fd, 0, cut, out, chunk) } finally { closeSync(out) }

    temporary = `${path}.${String(process.pid)}.trim.tmp`
    const next = openSync(temporary, 'w', 0o600)
    try { copyRange(fd, cut, size, next, chunk) } finally { closeSync(next) }
    closeSync(fd)
    fd = -1
    renameSync(temporary, path)
    renamed = true
    return { archivedBytes: cut, keptBytes: size - cut, segment }
  } catch (error) {
    // Before the rename the live file is untouched, so what was written here is only a duplicate: take it back.
    if (!renamed) {
      // Each step on its own: one that cannot be undone must not stop the next, and never hides the error being thrown.
      for (const leftover of [temporary, segment]) {
        if (leftover === undefined) continue
        try { rmSync(leftover, { force: true }) } catch { /* the original error is the one to report */ }
      }
    }
    throw error
  } finally {
    try { if (fd !== -1) closeSync(fd) } catch { /* already closed */ }
  }
}

const basenameOf = (path: string): string => {
  const name = path.slice(dirname(path).length + 1)
  return name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
}
