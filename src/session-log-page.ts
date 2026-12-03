/**
 * Read one page of a session's transcript from the host's session log (#951 S1). The log files and the generation rule are
 * the ones session-log reads; this adds a cursor and a small cache of parsed transcripts keyed by file, size and mtime.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-log-page
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  decodeSessionLog,
  isTranscriptBufferCapError,
  pageTranscript,
  parseTranscriptEntries,
  readTranscriptTail,
  TRANSCRIPT_MAX_FILE_BYTES,
  type TranscriptEntry,
  type TranscriptPage,
} from './session-transcript.ts'

/** A session id as the user routes take it: no path characters, hex with hyphens allowed (real ids are session-<uuid>). */
export const SESSION_ID_SHAPE = /^session-[0-9a-f][0-9a-f-]{7,63}$/i

const CACHE_MAX = 4
const CACHE_DECODED_MAX = 16 * 1024 * 1024

/**
 * The newest-generation log file of a session.
 * @param roots - the session roots (the host's sessions trees).
 * @param id - a session id that already passed SESSION_ID_SHAPE.
 * @returns the path, or undefined when the session has no log.
 */
export function findSessionLogPath(roots: readonly string[], id: string): string | undefined {
  for (const sessionsRoot of roots) {
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(sessionsRoot, entry.name, id)
      if (!existsSync(candidate)) continue
      const files = readdirSync(candidate).filter(name => name.startsWith('session.') && (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl')))
      // session.v{N}.jsonl[.zstd]: read the highest generation, zstd first at the same one.
      const generation = (name: string): number => Number(name.match(/\.v(\d+)\./)?.[1] ?? 0)
      const rank = (name: string): number => generation(name) * 2 + (name.endsWith('.zstd') ? 1 : 0)
      files.sort((a, b) => rank(b) - rank(a))
      return files[0] === undefined ? undefined : join(candidate, files[0])
    }
  }
  return undefined
}

/** Parsed transcripts of the files read lately, so paging back through one session does not decode it again each page. */
export class TranscriptCache {
  private readonly rows = new Map<string, { entries: readonly TranscriptEntry[]; textBytes: number }>()

  /** UTF-8 size of text retained in the parsed cache, excluding object overhead. */
  parsedBytesEstimate(): number {
    let bytes = 0
    for (const row of this.rows.values()) bytes += row.textBytes
    return bytes
  }

  /**
   * @param path - the log file.
   * @param size - its size now.
   * @param mtimeMs - its mtime now.
   * @param parse - parses the file when no row matches (a changed size or mtime is a different key, so a grown log is parsed again).
   * @returns the whole transcript.
   */
  entries(path: string, size: number, mtimeMs: number, parse: () => { entries: readonly TranscriptEntry[]; decodedBytes: number }): readonly TranscriptEntry[] {
    const key = `${path}|${String(size)}|${String(mtimeMs)}`
    const hit = this.rows.get(key)
    if (hit !== undefined) { this.rows.delete(key); this.rows.set(key, hit); return hit.entries }
    const parsed = parse()
    if (parsed.decodedBytes <= CACHE_DECODED_MAX) {
      for (const stale of [...this.rows.keys()].filter(k => k.startsWith(path + '|'))) this.rows.delete(stale)
      const textBytes = parsed.entries.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0)
      this.rows.set(key, { entries: parsed.entries, textBytes })
      while (this.rows.size > CACHE_MAX) this.rows.delete(this.rows.keys().next().value as string)
    }
    return parsed.entries
  }
}

export type SessionPageResult = ({ ok: true; id: string } & TranscriptPage) | { ok: false; code: 'no-log' | 'too-large' | 'unreadable'; error: string }

/** File-size threshold above which latest-page reads skip full-history decode and read only the bounded tail (#990). */
export const TRANSCRIPT_TAIL_DIRECT_BYTES = 4 * 1024 * 1024
/** Maximum trailing byte window read from disk for large plain `.jsonl` logs without loading the whole file (#990). */
export const TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES = 4 * 1024 * 1024

/** Notification emitted when a session log crosses the large-log threshold (#990). */
export interface LargeSessionLogNotice {
  readonly id: string
  readonly sizeBytes: number
  readonly thresholdBytes: number
  readonly mode: 'plain-window' | 'zstd-tail' | 'rejected'
}

/**
 * Read at most `maxWindowBytes` from the trailing end of a plain `.jsonl` file via fd offset,
 * avoiding full-file allocation on multi-tens-of-MB session logs (#990).
 */
export function readPlainJsonlTailWindow(path: string, size: number, maxWindowBytes = TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES): Buffer {
  const toRead = Math.min(size, Math.max(1, Math.floor(maxWindowBytes)))
  const offset = Math.max(0, size - toRead)
  const buf = Buffer.allocUnsafe(toRead)
  const fd = openSync(path, 'r')
  let bytesRead = 0
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, offset + bytesRead)
      if (n <= 0) break
      bytesRead += n
    }
  } finally {
    closeSync(fd)
  }
  const view = buf.subarray(0, bytesRead)
  if (offset > 0) {
    const firstNewline = view.indexOf(0x0a)
    if (firstNewline >= 0) return view.subarray(firstNewline + 1)
  }
  return view
}

export interface ReadSessionPageOptions {
  readonly roots: () => readonly string[]
  readonly cache: TranscriptCache
  /** Test seam: bounded full-file decoder (defaults to decodeSessionLog). */
  readonly decodeFull?: (buffer: Buffer) => string
  /** Test seam: bounded reverse-tail reader used when full decode hits the decompressed-size cap (#1014) or large-log fast path (#990). */
  readonly readTail?: (buffer: Buffer, options?: { limit?: number; entryCap?: number }) => TranscriptEntry[]
  /** Optional file-size threshold above which latest-page reads bypass full-file decode (#990; defaults to 4 MiB). */
  readonly tailDirectBytes?: number
  /** Optional trailing byte window read for large plain `.jsonl` logs (#990; defaults to 4 MiB). */
  readonly plainTailWindowBytes?: number
  /** Optional hook notified when a session log triggers large-log protection (#990). */
  readonly onLargeLog?: (notice: LargeSessionLogNotice) => void
}

const STATE_FALLBACK_HINT = 'use /__dsh_a2a/state for live status and description'

/**
 * Read one page of a session's transcript.
 * @param on - the session roots and the cache.
 * @param id - the session (SESSION_ID_SHAPE already checked).
 * @param page - cursor, page size and per-entry text cap.
 * @returns the page, or why there is none.
 */
export function readSessionPage(on: ReadSessionPageOptions, id: string, page: { before?: number; limit?: number; entryCap?: number }): SessionPageResult {
  try {
    const path = findSessionLogPath(on.roots(), id)
    if (path === undefined) return { ok: false, code: 'no-log', error: 'no log artifact for this session' }
    const stat = statSync(path)
    const tailDirect = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(on.tailDirectBytes ?? TRANSCRIPT_TAIL_DIRECT_BYTES)))
    const plainWindow = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(on.plainTailWindowBytes ?? TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES)))
    const isZstd = path.endsWith('.zstd')
    const decodeFull = on.decodeFull ?? decodeSessionLog
    const readTail = on.readTail ?? readTranscriptTail
    // #990: for latest-page reads on large plain JSONL logs, read only a bounded trailing fd window so multi-tens-of-MB
    // logs never allocate a full-file Buffer or inflate full history into V8 heap (even above TRANSCRIPT_MAX_FILE_BYTES).
    if (page.before === undefined && !isZstd && stat.size > tailDirect) {
      const tailEntries = readTail(readPlainJsonlTailWindow(path, stat.size, plainWindow), { limit: page.limit, entryCap: page.entryCap })
      on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
      return { ok: true, id, ...pageTranscript(tailEntries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
    }
    if (stat.size > TRANSCRIPT_MAX_FILE_BYTES) {
      on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: TRANSCRIPT_MAX_FILE_BYTES, mode: 'rejected' })
      return { ok: false, code: 'too-large', error: `session log exceeds the size cap (${STATE_FALLBACK_HINT})` }
    }
    // #990: for latest-page reads on large compressed logs, bypass full-history decode + parseTranscriptEntries
    // and decode only the newest zstd frames backwards via readTail.
    if (page.before === undefined && isZstd && stat.size > tailDirect) {
      const tailEntries = readTail(readFileSync(path), { limit: page.limit, entryCap: page.entryCap })
      on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
      return { ok: true, id, ...pageTranscript(tailEntries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
    }
    let raw: Buffer | undefined
    try {
      const entries = on.cache.entries(path, stat.size, stat.mtimeMs, () => {
        raw = readFileSync(path)
        const text = decodeFull(raw)
        return { entries: parseTranscriptEntries(text), decodedBytes: text.length }
      })
      return { ok: true, id, ...pageTranscript(entries, page) }
    } catch (error) {
      // #1014: when a long-lived log's cumulative decompressed size exceeds the full-decode cap
      // (which previously surfaced as "Cannot create a Buffer larger than N bytes" on the trailing frame),
      // decode only the newest tail frames backwards for latest-page reads (no --before cursor).
      if (isTranscriptBufferCapError(error)) {
        if (page.before === undefined) {
          const tailEntries = readTail(raw ?? readFileSync(path), { limit: page.limit, entryCap: page.entryCap })
          return { ok: true, id, ...pageTranscript(tailEntries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
        }
        const reason = error instanceof Error ? error.message : String(error)
        return {
          ok: false,
          code: 'unreadable',
          error: `transcript failed: ${reason} (log exceeds full-decode cap for --before paging; omit --before with --limit 1 --chars 200 to read the latest tail, or ${STATE_FALLBACK_HINT})`,
        }
      }
      throw error
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, code: 'unreadable', error: `transcript failed: ${reason} (${STATE_FALLBACK_HINT})` }
  }
}
