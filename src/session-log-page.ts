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
  readTranscriptZstdTailFromFile,
  readTranscriptZstdWindowFromFile,
  TRANSCRIPT_MAX_FILE_BYTES,
  TRANSCRIPT_MAX_STREAMING_TAIL_BYTES,
  TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES,
  TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES,
  type TranscriptEntry,
  type TranscriptLines,
  type TranscriptPage,
  type ZstdFileTailResult,
  type ZstdFileWindowResult,
} from './session-transcript.ts'

/** A session id as the user routes take it: no path characters, hex with hyphens allowed (real ids are session-<uuid>). */
export const SESSION_ID_SHAPE = /^session-[0-9a-f][0-9a-f-]{7,63}$/i

const CACHE_MAX = 4
// Charge each cached transcript by its source’s decoded size. A single file can use the whole budget.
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
  private readonly rows = new Map<string, { entries: readonly TranscriptEntry[]; textBytes: number; decodedBytes: number; truncated: boolean }>()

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
   * @param form - tells two forms of one transcript apart.
   * @returns the whole transcript.
   */
  entries(path: string, size: number, mtimeMs: number, parse: () => { entries: readonly TranscriptEntry[]; decodedBytes: number }, form = ''): readonly TranscriptEntry[] {
    return this.window(path, size, mtimeMs, `full${form}`, () => ({ ...parse(), truncated: false })).entries
  }

  /**
   * Cache a bounded trailing-window parse under the same CACHE_MAX and cumulative CACHE_DECODED_MAX caps (#1369),
   * so repeated `--before` paging inside an oversized log reuses the decoded window without re-reading disk.
   */
  window(
    path: string,
    size: number,
    mtimeMs: number,
    variant: string,
    parse: () => { entries: readonly TranscriptEntry[]; decodedBytes: number; truncated: boolean },
  ): { entries: readonly TranscriptEntry[]; truncated: boolean } {
    const versionPrefix = `${path}|${String(size)}|${String(mtimeMs)}|`
    const key = `${versionPrefix}${variant}`
    const hit = this.rows.get(key)
    if (hit !== undefined) { this.rows.delete(key); this.rows.set(key, hit); return { entries: hit.entries, truncated: hit.truncated } }
    const parsed = parse()
    if (parsed.decodedBytes <= CACHE_DECODED_MAX) {
      let decodedBytes = parsed.decodedBytes
      for (const [cachedKey, row] of this.rows) {
        if (cachedKey.startsWith(path + '|') && !cachedKey.startsWith(versionPrefix)) this.rows.delete(cachedKey)
        else decodedBytes += row.decodedBytes
      }
      this.rows.set(key, {
        entries: parsed.entries,
        textBytes: parsed.entries.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0),
        decodedBytes: parsed.decodedBytes,
        truncated: parsed.truncated,
      })
      for (const [oldestKey, row] of this.rows) {
        if (this.rows.size <= CACHE_MAX && decodedBytes <= CACHE_DECODED_MAX) break
        this.rows.delete(oldestKey)
        decodedBytes -= row.decodedBytes
      }
    }
    return { entries: parsed.entries, truncated: parsed.truncated }
  }
}

/** Actionable next step returned when `--before` asks for history outside the bounded trailing window (#1369). */
export const WINDOW_EXCEEDED_NEXT = 'omit before to read the newest trailing window page (then page back with its from cursor), or use GET /__dsh_a2a/user/session/state?id=<id>'

export type SessionPageResult =
  | ({ ok: true; id: string } & TranscriptPage)
  | { ok: false; code: 'no-log' | 'too-large' | 'window-exceeded' | 'unreadable'; error: string; next?: string }

/** File-size threshold above which latest-page reads skip full-history decode and read only the bounded tail (#990). */
export const TRANSCRIPT_TAIL_DIRECT_BYTES = 4 * 1024 * 1024
/** Initial trailing byte window read from disk for large plain `.jsonl` logs without loading the whole file (#990). */
export const TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES = 4 * 1024 * 1024
/** Hard bounded ceiling for expanding a plain `.jsonl` tail window when the latest line or tool burst spans past the initial window (#990). */
export const TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES = 16 * 1024 * 1024

/** Notification emitted when a session log crosses the large-log threshold (#990). */
export interface LargeSessionLogNotice {
  readonly id: string
  readonly sizeBytes: number
  readonly thresholdBytes: number
  readonly mode: 'plain-window' | 'zstd-tail' | 'rejected'
}

/** One trailing byte slice read from a plain `.jsonl` file, tracking whether any leading bytes were skipped (#990). */
export interface PlainJsonlTailSlice {
  readonly buffer: Buffer
  readonly offset: number
  readonly droppedLeadingLine: boolean
}

/**
 * Read at most `maxWindowBytes` from the trailing end of a plain `.jsonl` file via fd offset,
 * avoiding full-file allocation on multi-tens-of-MB session logs (#990).
 * When `offset > 0`, any partial leading line before the first newline is dropped; if the window
 * contains no newline at all (a single line larger than the window), `buffer` is empty and
 * `droppedLeadingLine` is `true` so callers never silently mistake a torn fragment for an empty log.
 */
export function readPlainJsonlTailSlice(path: string, size: number, maxWindowBytes = TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES): PlainJsonlTailSlice {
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
    if (firstNewline < 0) return { buffer: Buffer.alloc(0), offset, droppedLeadingLine: true }
    return { buffer: view.subarray(firstNewline + 1), offset, droppedLeadingLine: true }
  }
  return { buffer: view, offset: 0, droppedLeadingLine: false }
}

export interface ReadSessionPageOptions {
  readonly roots: () => readonly string[]
  readonly cache: TranscriptCache
  /** Test seam: bounded full-file decoder (defaults to decodeSessionLog). */
  readonly decodeFull?: (buffer: Buffer) => string
  /** Test seam: bounded reverse-tail reader used when full decode hits the decompressed-size cap (#1014) or buffer-based tests. */
  readonly readTail?: (buffer: Buffer, options?: { limit?: number; entryCap?: number; lines?: TranscriptLines }) => TranscriptEntry[]
  /** Test seam: bounded fd-based streaming zstd tail reader used for large `.jsonl.zstd` latest-page reads without full-file `readFileSync` (#990). */
  readonly readZstdFileTail?: (path: string, fileSize: number, options?: { limit?: number; entryCap?: number; lines?: TranscriptLines }) => ZstdFileTailResult
  /** Test seam: bounded fd-based trailing-window reader for paginated reads of >64 MiB `.jsonl.zstd` logs (#1369). */
  readonly readZstdFileWindow?: (path: string, fileSize: number, options?: { windowBytes?: number; maxWindowBytes?: number; lines?: TranscriptLines }) => ZstdFileWindowResult
  /** Optional file-size threshold above which latest-page reads bypass full-file decode (#990; defaults to 4 MiB). */
  readonly tailDirectBytes?: number
  /** Optional initial trailing byte window read for large plain `.jsonl` logs (#990; defaults to 4 MiB). */
  readonly plainTailWindowBytes?: number
  /** Optional hard bounded ceiling for plain `.jsonl` tail-window expansion (#990; defaults to 16 MiB). */
  readonly plainTailMaxWindowBytes?: number
  /** Optional initial decompressed trailing window budget for >64 MiB `.jsonl.zstd` pagination (#1369; defaults to 4 MiB). */
  readonly zstdTailWindowBytes?: number
  /** Optional hard decompressed trailing window ceiling for >64 MiB `.jsonl.zstd` pagination (#1369; defaults to 16 MiB). */
  readonly zstdTailMaxWindowBytes?: number
  /** Optional hook notified when a session log triggers large-log protection (#990). */
  readonly onLargeLog?: (notice: LargeSessionLogNotice) => void
}

const STATE_FALLBACK_HINT = 'use /__dsh_a2a/state for live status and description'
const ZSTD_TOO_LARGE_ERROR = 'session log exceeds the size cap (256 MiB): zstd 无法从尾部反向定位，所以整份拒读'

class PlainWindowEmptyError extends Error {
  constructor(readonly capWindow: number) { super('plain window empty') }
}

class NotZstdWindowError extends Error {
  constructor() { super('not zstd') }
}

class ZstdWindowEmptyError extends Error {
  constructor() { super('zstd window empty') }
}

function isTooLargeScanError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('frame-scan cap') || msg.includes('streaming file-size cap') || msg.includes('compressed-size cap')
}

function pageFromWindow(
  id: string,
  entries: readonly TranscriptEntry[],
  truncated: boolean,
  page: { before?: number; limit?: number; entryCap?: number },
): SessionPageResult {
  if (page.before !== undefined) {
    const before = Math.floor(page.before)
    if (truncated && (!Number.isFinite(before) || before <= 0 || before > entries.length)) {
      return {
        ok: false,
        code: 'window-exceeded',
        error: `requested page (before=${String(before)}) is outside the bounded trailing window (${String(entries.length)} entries available in tail; ${WINDOW_EXCEEDED_NEXT})`,
        next: WINDOW_EXCEEDED_NEXT,
      }
    }
  }
  return {
    ok: true,
    id,
    ...pageTranscript(entries, page),
    ...(truncated ? { tailOnly: true } : {}),
  }
}

/**
 * Read one page of a session's transcript.
 * @param on - the session roots and the cache.
 * @param id - the session (SESSION_ID_SHAPE already checked).
 * @param page - cursor, page size, per-entry text cap, and `lines: 'keep'` for texts with their line breaks.
 * @returns the page, or why there is none.
 */
export function readSessionPage(on: ReadSessionPageOptions, id: string, page: { before?: number; limit?: number; entryCap?: number; lines?: TranscriptLines }): SessionPageResult {
  const { lines } = page, newest = { limit: page.limit, entryCap: page.entryCap, ...(lines !== undefined ? { lines } : {}) }
  // The two forms of one transcript are kept side by side.
  const form = lines === undefined ? '' : `:${lines}`
  try {
    const path = findSessionLogPath(on.roots(), id)
    if (path === undefined) return { ok: false, code: 'no-log', error: 'no log artifact for this session' }
    const stat = statSync(path)
    const isZstd = path.endsWith('.zstd')
    const tailDirect = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(on.tailDirectBytes ?? TRANSCRIPT_TAIL_DIRECT_BYTES)))
    const plainWindow = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(on.plainTailWindowBytes ?? TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES)))
    const plainMaxWindow = Math.max(plainWindow, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(on.plainTailMaxWindowBytes ?? TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES)))
    const zstdWindow = Math.max(1, Math.min(TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES, Math.floor(on.zstdTailWindowBytes ?? TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES)))
    const zstdMaxWindow = Math.max(zstdWindow, Math.min(TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES, Math.floor(on.zstdTailMaxWindowBytes ?? TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES)))

    const readPlainWindowPage = (): SessionPageResult => {
      try {
        const win = on.cache.window(path, stat.size, stat.mtimeMs, `plain-window:${String(plainWindow)}:${String(plainMaxWindow)}${form}`, () => {
          const capWindow = Math.min(stat.size, plainMaxWindow)
          let windowBytes = Math.min(stat.size, plainWindow)
          while (true) {
            const slice = readPlainJsonlTailSlice(path, stat.size, windowBytes)
            const entries = slice.buffer.length === 0 ? [] : parseTranscriptEntries(slice.buffer.toString('utf8'), lines)
            if (entries.length > 0 || slice.offset === 0) {
              return { entries, decodedBytes: slice.buffer.length, truncated: slice.offset > 0 }
            }
            if (windowBytes >= capWindow) throw new PlainWindowEmptyError(capWindow)
            windowBytes = Math.min(capWindow, windowBytes * 2)
          }
        })
        on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
        return pageFromWindow(id, win.entries, win.truncated, page)
      } catch (error) {
        if (error instanceof PlainWindowEmptyError) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: error.capWindow, mode: 'rejected' })
          return {
            ok: false,
            code: 'too-large',
            error: `no visible transcript entry fits within the bounded ${String(error.capWindow)}-byte tail window (${STATE_FALLBACK_HINT})`,
          }
        }
        throw error
      }
    }

    // #1369: files over the 64 MiB full-file cap are never rejected outright by whole-file size.
    // Both latest-page reads and `--before` paging operate on a deterministic memory-bounded trailing window;
    // requesting history outside that window returns `window-exceeded` with an explicit next step.
    if (stat.size > TRANSCRIPT_MAX_FILE_BYTES) {
      if (!isZstd) return readPlainWindowPage()
      if (stat.size > TRANSCRIPT_MAX_STREAMING_TAIL_BYTES) {
        on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: TRANSCRIPT_MAX_STREAMING_TAIL_BYTES, mode: 'rejected' })
        return { ok: false, code: 'too-large', error: `${ZSTD_TOO_LARGE_ERROR} (${STATE_FALLBACK_HINT})` }
      }
      if (page.before === undefined && on.readZstdFileTail !== undefined) {
        let tail: ZstdFileTailResult
        try {
          tail = on.readZstdFileTail(path, stat.size, newest)
        } catch (error) {
          if (isTooLargeScanError(error)) {
            on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
            return { ok: false, code: 'too-large', error: `${error instanceof Error ? error.message : String(error)} (${STATE_FALLBACK_HINT})` }
          }
          throw error
        }
        if (tail.isZstd) {
          if (tail.entries.length === 0 && tail.droppedFrames > 0) {
            on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
            return {
              ok: false,
              code: 'too-large',
              error: `no visible transcript entry fits within the bounded trailing zstd frame window (${STATE_FALLBACK_HINT})`,
            }
          }
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
          return { ok: true, id, ...pageTranscript(tail.entries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
        }
        return readPlainWindowPage()
      }
      const readZstdWindow = on.readZstdFileWindow ?? readTranscriptZstdWindowFromFile
      try {
        const win = on.cache.window(path, stat.size, stat.mtimeMs, `zstd-window:${String(zstdWindow)}:${String(zstdMaxWindow)}${form}`, () => {
          const decoded = readZstdWindow(path, stat.size, { windowBytes: zstdWindow, maxWindowBytes: zstdMaxWindow, ...(lines !== undefined ? { lines } : {}) })
          if (!decoded.isZstd) throw new NotZstdWindowError()
          if (decoded.entries.length === 0 && decoded.truncated) throw new ZstdWindowEmptyError()
          return { entries: decoded.entries, decodedBytes: decoded.decompressedBytes, truncated: decoded.truncated }
        })
        on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
        return pageFromWindow(id, win.entries, win.truncated, page)
      } catch (error) {
        if (error instanceof NotZstdWindowError) return readPlainWindowPage()
        if (error instanceof ZstdWindowEmptyError) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
          return {
            ok: false,
            code: 'too-large',
            error: `no visible transcript entry fits within the bounded trailing zstd frame window (${STATE_FALLBACK_HINT})`,
          }
        }
        if (isTooLargeScanError(error) || isTranscriptBufferCapError(error)) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
          return { ok: false, code: 'too-large', error: `${error instanceof Error ? error.message : String(error)} (${STATE_FALLBACK_HINT})` }
        }
        throw error
      }
    }

    const useFdZstdTail = page.before === undefined && isZstd && (on.readZstdFileTail !== undefined || on.readTail === undefined)
    const decodeFull = on.decodeFull ?? decodeSessionLog
    const readTail = on.readTail ?? readTranscriptTail
    // #990: for latest-page reads on large plain JSONL logs, read a bounded trailing fd window so multi-tens-of-MB
    // logs never allocate a full-file Buffer or inflate full history into V8 heap. If a single oversized trailing record
    // or a tool-only tail burst leaves no visible entry in the initial window, double up to `plainMaxWindow` and fail
    // closed with `too-large` instead of silently returning an empty transcript when earlier bytes were skipped.
    if (page.before === undefined && !isZstd && stat.size > tailDirect) {
      const capWindow = Math.min(stat.size, plainMaxWindow)
      let windowBytes = Math.min(stat.size, plainWindow)
      while (true) {
        const slice = readPlainJsonlTailSlice(path, stat.size, windowBytes)
        const tailEntries = slice.buffer.length === 0 ? [] : readTail(slice.buffer, newest)
        if (tailEntries.length > 0) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
          return {
            ok: true,
            id,
            ...pageTranscript(tailEntries, { limit: page.limit, entryCap: page.entryCap }),
            ...(slice.offset > 0 ? { tailOnly: true } : {}),
          }
        }
        if (slice.offset === 0) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
          return { ok: true, id, ...pageTranscript([], { limit: page.limit, entryCap: page.entryCap }) }
        }
        if (windowBytes >= capWindow) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: capWindow, mode: 'rejected' })
          return {
            ok: false,
            code: 'too-large',
            error: `no visible transcript entry fits within the bounded ${String(capWindow)}-byte tail window (${STATE_FALLBACK_HINT})`,
          }
        }
        windowBytes = Math.min(capWindow, windowBytes * 2)
      }
    }
    // #990: for latest-page reads on large compressed logs (including 50–256 MiB session.v4.jsonl.zstd),
    // walk zstd frame headers directly via fd without `readFileSync` and decode only the newest trailing frames.
    if (page.before === undefined && isZstd && stat.size > tailDirect) {
      if (useFdZstdTail) {
        const readZstdTail = on.readZstdFileTail ?? readTranscriptZstdTailFromFile
        let tail: ZstdFileTailResult
        try {
          tail = readZstdTail(path, stat.size, newest)
        } catch (error) {
          if (isTooLargeScanError(error)) {
            on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
            return { ok: false, code: 'too-large', error: `${error instanceof Error ? error.message : String(error)} (${STATE_FALLBACK_HINT})` }
          }
          throw error
        }
        if (tail.isZstd) {
          if (tail.entries.length === 0 && tail.droppedFrames > 0) {
            on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
            return {
              ok: false,
              code: 'too-large',
              error: `no visible transcript entry fits within the bounded trailing zstd frame window (${STATE_FALLBACK_HINT})`,
            }
          }
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
          return { ok: true, id, ...pageTranscript(tail.entries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
        }
        if (stat.size > TRANSCRIPT_MAX_FILE_BYTES) {
          on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: TRANSCRIPT_MAX_FILE_BYTES, mode: 'rejected' })
          return { ok: false, code: 'too-large', error: `session log exceeds the size cap (${STATE_FALLBACK_HINT})` }
        }
        const fallbackSlice = readPlainJsonlTailSlice(path, stat.size, Math.min(stat.size, plainWindow))
        const fallbackEntries = fallbackSlice.buffer.length === 0 ? [] : readTail(fallbackSlice.buffer, newest)
        on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
        return { ok: true, id, ...pageTranscript(fallbackEntries, { limit: page.limit, entryCap: page.entryCap }), ...(fallbackSlice.offset > 0 ? { tailOnly: true } : {}) }
      }
      const tailEntries = readTail(readFileSync(path), newest)
      on.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
      return { ok: true, id, ...pageTranscript(tailEntries, { limit: page.limit, entryCap: page.entryCap }), tailOnly: true }
    }
    let raw: Buffer | undefined
    try {
      const entries = on.cache.entries(path, stat.size, stat.mtimeMs, () => {
        raw = readFileSync(path)
        const text = decodeFull(raw)
        return { entries: parseTranscriptEntries(text, lines), decodedBytes: Buffer.byteLength(text, 'utf8') }
      }, form)
      return { ok: true, id, ...pageTranscript(entries, page) }
    } catch (error) {
      // #1014: when a long-lived log's cumulative decompressed size exceeds the full-decode cap
      // (which previously surfaced as "Cannot create a Buffer larger than N bytes" on the trailing frame),
      // decode only the newest tail frames backwards for latest-page reads (no --before cursor).
      if (isTranscriptBufferCapError(error)) {
        if (page.before === undefined) {
          const tailEntries = readTail(raw ?? readFileSync(path), newest)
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

/**
 * Bounded tail reader for `/__dsh_a2a/session-log` and `/a2a/log` (#990):
 * avoids full-file `readFileSync` on large `.jsonl` and `.jsonl.zstd` logs (including 50–256 MiB
 * `session.v4.jsonl.zstd` files) by delegating to the same fd-based tail paths as `readSessionPage`.
 */
export function readSessionLogTailBounded(
  roots: readonly string[],
  id: string,
  limit: number,
  options: {
    readonly tailDirectBytes?: number
    readonly plainTailWindowBytes?: number
    readonly plainTailMaxWindowBytes?: number
    readonly readZstdFileTail?: (path: string, fileSize: number, opts?: { limit?: number; entryCap?: number }) => ZstdFileTailResult
    readonly onLargeLog?: (notice: LargeSessionLogNotice) => void
  } = {},
): { ok: true; id: string; messages: Array<{ role: string; text: string; time?: number }> } | { ok: false; error: string } {
  const path = findSessionLogPath(roots, id)
  if (path === undefined) return { ok: false, error: 'no log artifact for this session' }
  const stat = statSync(path)
  const isZstd = path.endsWith('.zstd')
  const tailDirect = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(options.tailDirectBytes ?? TRANSCRIPT_TAIL_DIRECT_BYTES)))
  const plainWindow = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(options.plainTailWindowBytes ?? TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES)))
  const plainMaxWindow = Math.max(plainWindow, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(options.plainTailMaxWindowBytes ?? TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES)))
  if (isZstd) {
    if (stat.size > TRANSCRIPT_MAX_STREAMING_TAIL_BYTES) {
      options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: TRANSCRIPT_MAX_STREAMING_TAIL_BYTES, mode: 'rejected' })
      return { ok: false, error: ZSTD_TOO_LARGE_ERROR }
    }
    const readZstdTail = options.readZstdFileTail ?? readTranscriptZstdTailFromFile
    let tail: ZstdFileTailResult
    try {
      tail = readZstdTail(path, stat.size, { limit })
    } catch (error) {
      if (isTooLargeScanError(error)) {
        options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      throw error
    }
    if (tail.isZstd) {
      if (tail.entries.length === 0 && tail.droppedFrames > 0) {
        options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'rejected' })
        return { ok: false, error: 'no visible transcript entry fits within the bounded trailing zstd frame window' }
      }
      if (stat.size > tailDirect) options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'zstd-tail' })
      return { ok: true, id, messages: tail.entries.map(entry => ({ role: entry.role, text: entry.text, ...(entry.time !== undefined ? { time: entry.time } : {}) })) }
    }
    // Misnamed non-zstd file falls through to bounded plain handling below.
  }
  // #1369: plain `.jsonl` logs over 64 MiB read strictly via the bounded trailing fd window below
  // (never rejected upfront by whole-file size, and never full-file `readFileSync`).
  if (stat.size > tailDirect) {
    const capWindow = Math.min(stat.size, plainMaxWindow)
    let windowBytes = Math.min(stat.size, plainWindow)
    while (true) {
      const slice = readPlainJsonlTailSlice(path, stat.size, windowBytes)
      const entries = slice.buffer.length === 0 ? [] : readTranscriptTail(slice.buffer, { limit })
      if (entries.length > 0 || slice.offset === 0) {
        options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: tailDirect, mode: 'plain-window' })
        return { ok: true, id, messages: entries.map(entry => ({ role: entry.role, text: entry.text, ...(entry.time !== undefined ? { time: entry.time } : {}) })) }
      }
      if (windowBytes >= capWindow) {
        options.onLargeLog?.({ id, sizeBytes: stat.size, thresholdBytes: capWindow, mode: 'rejected' })
        return { ok: false, error: `no visible transcript entry fits within the bounded ${String(capWindow)}-byte tail window` }
      }
      windowBytes = Math.min(capWindow, windowBytes * 2)
    }
  }
  const entries = readTranscriptTail(readFileSync(path), { limit })
  return { ok: true, id, messages: entries.map(entry => ({ role: entry.role, text: entry.text, ...(entry.time !== undefined ? { time: entry.time } : {}) })) }
}
