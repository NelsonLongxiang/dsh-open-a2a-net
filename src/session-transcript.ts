/**
 * Session transcript reader (0.6.11): lets the workbench inspector show the
 * tail of a LOCAL session's own conversation log, inline, with no navigation
 * (owner ruling 2026-10-20: no jumps, responsive only). Remote nodes' logs
 * live on their machines — this module deliberately only reads this host's
 * <dshHome>/sessions tree.
 *
 * Log layout (dsh session-persistence-jsonl): each session dir holds one
 * append-only JSONL artifact per FORMAT GENERATION — session.jsonl.zstd,
 * session.v2.jsonl.zstd, session.v3.jsonl.zstd… (generation, not rotation:
 * a migration writes the next file and new events append there). The zstd
 * artifacts are CONCATENATED independent frames — the writer appends one
 * self-contained checksummed frame per durable batch, and node:zlib's public
 * decoder stops after the first frame, so a reader must split frames
 * structurally and decode each with zstdDecompressSync.
 *
 * Event records (JSONL lines) this extractor cares about:
 *   {"type":"user/message","seq","time","data":{"content":[{"type":"text","text"}]}}
 *   {"type":"assistant/message","seq","time","data":{"message":{"role":"assistant","content":[{"type":"text"|"reasoning"|"tool-call",…}]}}}
 * reasoning and tool-call segments are skipped; only human-visible text is a
 * transcript entry.
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { IndexedEvents } from './session-events.ts'

/** One human-readable transcript entry. */
export interface TranscriptEntry {
  role: 'user' | 'assistant'
  text: string
  /** The text goes on where this one ends in an ellipsis. */
  cut?: true
  /** The number of its line in the log: the place a page of events has for it (src/session-events-page.ts). */
  seq?: number
  time?: number
}
/** What becomes of a text on its way to a page. */
type Shape = (text: string) => Pick<TranscriptEntry, 'text' | 'cut'>

/**
 * Where a transcript line came from, as far as the host log itself proves (#931 R1a).
 * The host records a producer `kind` on user messages and does not distinguish owner
 * from member at this layer, so the projection keeps the raw kind and never translates
 * it; `unknown` means the log did not say, and a caller must not guess.
 */
export type TranscriptOrigin = { readonly kind: 'unknown' } | { readonly kind: string }

/** One tool invocation as the log records it, paired with its result when the same call id appears. */
export interface TranscriptToolCall {
  readonly callId: string
  readonly name: string
  /** Present only when the matching tool/result says the call failed. */
  readonly error?: { readonly code: string }
}

/**
 * One turn of a transcript with the provenance the host log can actually support:
 * the turn number the events carry, each line's origin, and the tool calls with
 * their failures attributed by call id. Anything the log does not state is null or
 * `unknown` — never inferred.
 */
export interface TranscriptTurn {
  readonly turn: number | null
  readonly lines: ReadonlyArray<{ readonly role: 'user' | 'assistant'; readonly text: string; readonly origin: TranscriptOrigin; readonly time?: number }>
  readonly toolCalls: readonly TranscriptToolCall[]
}

/** Hard caps so a pathological log cannot balloon memory or the response. */
export const TRANSCRIPT_MAX_FILE_BYTES = 64 * 1024 * 1024
/** Hard ceiling for fd-based streaming zstd tail reads, which never allocate a full-file Buffer (#990). */
export const TRANSCRIPT_MAX_STREAMING_TAIL_BYTES = 256 * 1024 * 1024
/** Maximum newest zstd frame ranges retained in memory during fd-based tail scanning (#990). */
export const TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES = 4096
/** Initial decompressed trailing window budget for paginated reads of >64 MiB `.jsonl.zstd` logs (#1369). */
export const TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES = 4 * 1024 * 1024
/** Hard decompressed trailing window ceiling when the initial zstd window holds no visible entries (#1369). */
export const TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES = 16 * 1024 * 1024
export const TRANSCRIPT_MAX_DECOMPRESSED_BYTES = 160 * 1024 * 1024
export const TRANSCRIPT_ENTRY_TEXT_CAP = 500
export const TRANSCRIPT_DEFAULT_LIMIT = 20
export const TRANSCRIPT_MAX_LIMIT = 100

const ZSTD_MAGIC = 0xfd2fb528

/** Byte range of one structurally complete zstd frame. */
export interface FrameRange { start: number; end: number }

/** Structural result of walking concatenated zstd frames directly on an open fd (#990). */
export interface ZstdFdScanResult {
  readonly frames: readonly FrameRange[]
  readonly framesScanned: number
  readonly droppedFrames: number
  readonly hitScanLimit: boolean
  readonly headerBytesRead: number
}

/** Bounded result of reading the newest transcript entries from a `.jsonl.zstd` file via fd (#990). */
export interface ZstdFileTailResult {
  readonly isZstd: boolean
  readonly entries: readonly TranscriptEntry[]
  readonly framesScanned: number
  readonly framesDecoded: number
  readonly droppedFrames: number
  readonly headerBytesRead: number
  readonly payloadBytesRead: number
  readonly truncated: boolean
}

/** Bounded trailing-window result for paginated reads of large `.jsonl.zstd` logs (#1369). */
export interface ZstdFileWindowResult extends ZstdFileTailResult {
  readonly decompressedBytes: number
}

function readExactFromFd(fd: number, target: Buffer, length: number, position: number): number {
  let got = 0
  while (got < length) {
    const n = readSync(fd, target, got, length - got, position + got)
    if (n <= 0) break
    got += n
  }
  return got
}

/**
 * Walk concatenated zstd frame headers directly over an open fd without loading block payloads into RAM (#990).
 * Retains at most the newest `maxRetained` complete frame ranges in a bounded ring buffer. `from`: where a frame begins.
 */
export function scanZstdFramesFromFd(
  fd: number,
  fileSize: number,
  maxRetained = TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES,
  maxScan = Number.POSITIVE_INFINITY,
  from = 0,
): ZstdFdScanResult {
  const retainedCap = Math.max(1, Math.floor(maxRetained))
  const scanCap = Number.isFinite(maxScan) ? Math.max(1, Math.floor(maxScan)) : Number.POSITIVE_INFINITY
  const ring: FrameRange[] = []
  let ringHead = 0
  let framesScanned = 0
  let droppedFrames = 0
  let headerBytesRead = 0
  let offset = from
  // Most frames of a session log are about a kilobyte long: one read brings the headers of several.
  const held = Buffer.allocUnsafe(8 * 1024)
  let heldFrom = 0, heldBytes = 0, at = 0
  const readHeader = (pos: number, len: number): boolean => {
    if (pos + len > fileSize) return false
    if (pos + len > heldFrom + heldBytes) {
      heldFrom = pos
      heldBytes = readExactFromFd(fd, held, Math.min(held.length, fileSize - pos), pos)
      headerBytesRead += heldBytes
    }
    at = pos - heldFrom
    return at + len <= heldBytes
  }
  while (offset + 4 <= fileSize && framesScanned < scanCap) {
    if (!readHeader(offset, 4)) break
    if (held.readUInt32LE(at) !== ZSTD_MAGIC) break
    const start = offset
    offset += 4
    if (!readHeader(offset, 1)) break
    const descriptor = held.readUInt8(at)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    let complete = false
    let reserved = false
    while (offset + 3 <= fileSize) {
      if (!readHeader(offset, 3)) break
      const blockHeader = held.readUIntLE(at, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) { reserved = true; break }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (offset + payloadBytes > fileSize) break
      offset += payloadBytes
      if (lastBlock) { complete = true; break }
    }
    if (reserved || !complete) break
    if (checksum) offset += 4
    if (offset > fileSize) break
    framesScanned += 1
    if (ring.length < retainedCap) {
      ring.push({ start, end: offset })
    } else {
      ring[ringHead] = { start, end: offset }
      ringHead = (ringHead + 1) % retainedCap
      droppedFrames += 1
    }
  }
  const frames = droppedFrames === 0 ? ring : [...ring.slice(ringHead), ...ring.slice(0, ringHead)]
  const hitScanLimit = framesScanned >= scanCap && offset + 4 <= fileSize
  return { frames, framesScanned, droppedFrames, hitScanLimit, headerBytesRead }
}

/**
 * Walk concatenated zstd frames structurally (no block decoding) and return
 * their byte ranges. Malformed structure rejects; EOF inside a final frame is
 * dropped from the result (a torn tail frame decodes to nothing usable).
 */
export function scanZstdFrames(buffer: Buffer): FrameRange[] {
  const frames: FrameRange[] = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
    const start = offset
    offset += 4
    if (offset >= buffer.length) break
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    let complete = false
    while (offset + 3 <= buffer.length) {
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) return frames // reserved block type: stop before it
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (offset + payloadBytes > buffer.length) break
      offset += payloadBytes
      if (lastBlock) { complete = true; break }
    }
    if (!complete) break
    if (checksum) offset += 4
    if (offset > buffer.length) break
    frames.push({ start, end: offset })
  }
  return frames
}

/**
 * Decode a session log artifact to text. Plain .jsonl passes through; .zstd
 * artifacts are split into frames and decoded frame by frame (node's public
 * decoder is single-frame).
 */
type BoundedZstdDecoder = (input: Uint8Array, options: { maxOutputLength: number }) => Buffer
// A fixed harmless 16-byte plaintext frame. Never probe support using an untrusted log.
const OUTPUT_LIMIT_PROBE = Buffer.from('KLUv/SAQgQAAY2FwYWJpbGl0eS1wcm9iZQ==', 'base64')

/** Codec seam for tests; budgets may only tighten the shipped hard caps. */
export function createSessionLogDecoder(decoder: BoundedZstdDecoder | undefined = zstdDecompressSync, outputCap = TRANSCRIPT_MAX_DECOMPRESSED_BYTES): (buffer: Buffer) => string {
  if (!Number.isSafeInteger(outputCap) || outputCap < 1 || outputCap > TRANSCRIPT_MAX_DECOMPRESSED_BYTES) throw Error('invalid decompressed-size cap')
  let limitSupported: boolean | undefined
  function requireOutputLimit(): void {
    if (limitSupported === undefined) {
      limitSupported = false
      if (typeof decoder === 'function') {
        try { decoder(OUTPUT_LIMIT_PROBE, { maxOutputLength: 1 }) }
        catch (error) { limitSupported = (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' }
      }
    }
    if (!limitSupported) throw Error('zstd decoder does not enforce maxOutputLength; refusing compressed log')
  }
  return (buffer) => {
    if (buffer.length > TRANSCRIPT_MAX_FILE_BYTES) throw Error('session log exceeds the file-size cap')
    const frames = scanZstdFrames(buffer)
    if (frames.length === 0) {
      if (buffer.length > outputCap) throw Error('session log exceeds the decompressed-size cap')
      return buffer.toString('utf8')
    }
    requireOutputLimit()
    const parts: string[] = []
    let total = 0
    for (const frame of frames) {
      const remaining = outputCap - total
      if (remaining <= 0) throw Error('session log exceeds the decompressed-size cap')
      // The codec enforces this BEFORE producing an oversized Buffer, including a single huge frame.
      const chunk = decoder!(buffer.subarray(frame.start, frame.end), { maxOutputLength: remaining })
      total += chunk.length
      if (total > outputCap) throw Error('session log exceeds the decompressed-size cap')
      parts.push(chunk.toString('utf8'))
    }
    return parts.join('')
  }
}

export const decodeSessionLog = createSessionLogDecoder()

/** True when a decode error came from hitting the decompressed-size or Buffer-allocation cap (#1014). */
export function isTranscriptBufferCapError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') return true
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('decompressed-size cap') || msg.includes('Cannot create a Buffer larger than')
}

function parseEntryLine(line: string, shape: Shape): TranscriptEntry | undefined {
  if (line.trim() === '') return undefined
  let record: unknown
  try { record = JSON.parse(line) } catch { return undefined }
  if (typeof record !== 'object' || record === null) return undefined
  const event = record as { type?: unknown; data?: unknown; seq?: unknown; time?: unknown }
  const at = { ...(typeof event.seq === 'number' ? { seq: event.seq } : {}), time: typeof event.time === 'number' ? event.time : undefined }
  if (event.type === 'user/message') {
    const data = event.data as { content?: Array<{ type?: string; text?: unknown }> } | undefined
    const text = (data?.content ?? [])
      .filter(seg => seg?.type === 'text' && typeof seg.text === 'string')
      .map(seg => seg.text as string)
      .join('\n')
    if (text.trim() !== '') return { role: 'user', ...shape(text), ...at }
  } else if (event.type === 'assistant/message') {
    const data = event.data as { message?: { content?: Array<{ type?: string; text?: unknown }> } } | undefined
    const text = (data?.message?.content ?? [])
      .filter(seg => seg?.type === 'text' && typeof seg.text === 'string')
      .map(seg => seg.text as string)
      .join('\n')
    if (text.trim() !== '') return { role: 'assistant', ...shape(text), ...at }
  }
  return undefined
}

/**
 * Project a decoded session log into turns carrying only what the host log proves (#931 R1a):
 * the turn number each event carries, the raw source.kind of a user message (never translated
 * into owner/member — the host does not record that distinction here), and tool calls paired
 * with their failures by call id. A line or a call the log does not account for stays unknown
 * or unpaired; nothing is inferred from wording, team names or neighbouring lines.
 */
export function projectTranscriptProvenance(logText: string, shape: (text: string) => string = text => text): TranscriptTurn[] {
  const records = logText.split('\n').flatMap(line => {
    if (line.trim() === '') return []
    try { return [JSON.parse(line) as unknown] } catch { return [] }
  })
  return projectTranscriptEvents(records, shape)
}

/** {@link projectTranscriptProvenance} over events already parsed, such as a loaded session's own (#931 R1d). */
export function projectTranscriptEvents(events: IndexedEvents, shape: (text: string) => string = text => text): TranscriptTurn[] {
  interface Open { turn: number | null; lines: TranscriptTurn['lines'][number][]; calls: Map<string, TranscriptToolCall> }
  const opened: Open[] = []
  let current: Open | undefined
  const openTurn = (turn: number | null): Open => {
    if (current !== undefined && current.turn === turn) return current
    current = { turn, lines: [], calls: new Map() }
    opened.push(current)
    return current
  }
  for (const record of events) {
    if (typeof record !== 'object' || record === null) continue
    const event = record as { type?: unknown; time?: unknown; data?: unknown }
    const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as Record<string, unknown>
    const time = typeof event.time === 'number' ? event.time : undefined
    const carriedTurn = typeof data.turn === 'number' ? data.turn : null
    if (event.type === 'turn/start' || event.type === 'turn/end') { openTurn(carriedTurn); continue }
    const bucket = current ?? openTurn(carriedTurn)
    if (event.type === 'user/message') {
      const content = Array.isArray(data.content) ? data.content as Array<{ type?: string; text?: unknown }> : []
      const text = content.filter(seg => seg?.type === 'text' && typeof seg.text === 'string').map(seg => seg.text as string).join(' ')
      if (text.trim() === '') continue
      const kind = (data.source as { kind?: unknown } | undefined)?.kind
      const origin: TranscriptOrigin = typeof kind === 'string' && kind !== '' ? { kind } : { kind: 'unknown' }
      bucket.lines.push({ role: 'user', text: shape(text), origin, ...(time !== undefined ? { time } : {}) })
    } else if (event.type === 'assistant/message') {
      const message = data.message as { content?: Array<{ type?: string; text?: unknown }> } | undefined
      const content = Array.isArray(message?.content) ? message.content : []
      const text = content.filter(seg => seg?.type === 'text' && typeof seg.text === 'string').map(seg => seg.text as string).join(' ')
      if (text.trim() === '') continue
      bucket.lines.push({ role: 'assistant', text: shape(text), origin: { kind: 'model' }, ...(time !== undefined ? { time } : {}) })
    } else if (event.type === 'tool/call') {
      if (typeof data.callId !== 'string' || typeof data.name !== 'string') continue
      bucket.calls.set(data.callId, { callId: data.callId, name: data.name })
    } else if (event.type === 'tool/result') {
      const message = data.message as { toolCallId?: unknown; isError?: unknown } | undefined
      if (typeof message?.toolCallId !== 'string' || message.isError !== true) continue
      const call = bucket.calls.get(message.toolCallId)
      if (call === undefined) continue
      const code = (data.error as { code?: unknown } | undefined)?.code
      bucket.calls.set(message.toolCallId, { ...call, error: { code: typeof code === 'string' && code !== '' ? code : 'unknown' } })
    }
  }
  return opened
    .filter(turn => turn.lines.length > 0 || turn.calls.size > 0)
    .map(turn => ({ turn: turn.turn, lines: turn.lines, toolCalls: [...turn.calls.values()] }))
}

/** Bounded tail result of {@link projectRecentTranscriptEvents} (#990). */
export interface RecentTranscriptProjection {
  readonly turns: TranscriptTurn[]
  readonly totalTurns: number
  readonly lastActivityAt?: number
}

const hasNonBlankTextBlock = (blocks: unknown): boolean => {
  if (!Array.isArray(blocks)) return false
  for (const seg of blocks as Array<{ type?: string; text?: unknown }>) {
    if (seg?.type === 'text' && typeof seg.text === 'string' && /\S/.test(seg.text)) return true
  }
  return false
}

/**
 * #990: bounded tail variant of {@link projectTranscriptEvents}.
 * Pass 1 walks events without allocating or concatenating message text to count non-empty turns, find the newest
 * turn's latest line timestamp, and locate the exact event-index slice of the newest `maxTurns` non-empty turns.
 * Pass 2 materializes only that tail slice (and skips text concatenation entirely when `includeText` is false).
 */
export function projectRecentTranscriptEvents(
  events: IndexedEvents,
  options: { readonly maxTurns: number; readonly includeText?: boolean; readonly shape?: (text: string) => string },
): RecentTranscriptProjection {
  const maxTurns = Math.max(0, Math.floor(options.maxTurns))
  const includeText = options.includeText !== false
  const shape = options.shape ?? (text => text)

  // Pass 1: zero-text structural scan matching projectTranscriptEvents's exact turn-opening & non-empty rules.
  let currentTurn: number | null | undefined
  let currentStart = -1
  let currentHasContent = false
  let currentLastLineTime: number | undefined
  let totalTurns = 0
  let lastActivityAt: number | undefined
  const tailStarts: number[] = []
  let tailHead = 0

  const recordNonEmptyTurn = (startIdx: number, lastTime: number | undefined): void => {
    totalTurns += 1
    lastActivityAt = lastTime
    if (maxTurns <= 0) return
    if (tailStarts.length < maxTurns) {
      tailStarts.push(startIdx)
    } else {
      tailStarts[tailHead] = startIdx
      tailHead = (tailHead + 1) % maxTurns
    }
  }
  const flushCurrent = (): void => {
    if (currentStart >= 0 && currentHasContent) {
      recordNonEmptyTurn(currentStart, currentLastLineTime)
    }
  }
  const openTurn = (turn: number | null, idx: number): void => {
    if (currentStart >= 0 && currentTurn === turn) return
    flushCurrent()
    currentTurn = turn
    currentStart = idx
    currentHasContent = false
    currentLastLineTime = undefined
  }

  for (let i = 0; i < events.length; i += 1) {
    const record = events.at(i)
    if (typeof record !== 'object' || record === null) continue
    const event = record as { type?: unknown; time?: unknown; data?: unknown }
    const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as Record<string, unknown>
    const time = typeof event.time === 'number' ? event.time : undefined
    const carriedTurn = typeof data.turn === 'number' ? data.turn : null
    if (event.type === 'turn/start' || event.type === 'turn/end') { openTurn(carriedTurn, i); continue }
    if (currentStart < 0) openTurn(carriedTurn, i)
    if (event.type === 'user/message') {
      if (!hasNonBlankTextBlock(data.content)) continue
      currentHasContent = true
      if (time !== undefined) currentLastLineTime = currentLastLineTime === undefined ? time : Math.max(currentLastLineTime, time)
    } else if (event.type === 'assistant/message') {
      const message = data.message as { content?: unknown } | undefined
      if (!hasNonBlankTextBlock(message?.content)) continue
      currentHasContent = true
      if (time !== undefined) currentLastLineTime = currentLastLineTime === undefined ? time : Math.max(currentLastLineTime, time)
    } else if (event.type === 'tool/call') {
      if (typeof data.callId !== 'string' || typeof data.name !== 'string') continue
      currentHasContent = true
    }
  }
  flushCurrent()

  if (maxTurns <= 0 || totalTurns === 0 || tailStarts.length === 0) {
    return { turns: [], totalTurns, ...(lastActivityAt !== undefined ? { lastActivityAt } : {}) }
  }

  const sliceStart = tailStarts.length < maxTurns ? tailStarts[0]! : tailStarts[tailHead]!
  // Pass 2: materialize ONLY the tail slice [sliceStart .. events.length).
  interface Open { turn: number | null; lines: TranscriptTurn['lines'][number][]; calls: Map<string, TranscriptToolCall> }
  const opened: Open[] = []
  let current: Open | undefined
  const openTailTurn = (turn: number | null): Open => {
    if (current !== undefined && current.turn === turn) return current
    current = { turn, lines: [], calls: new Map() }
    opened.push(current)
    return current
  }
  for (let i = sliceStart; i < events.length; i += 1) {
    const record = events.at(i)
    if (typeof record !== 'object' || record === null) continue
    const event = record as { type?: unknown; time?: unknown; data?: unknown }
    const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as Record<string, unknown>
    const time = typeof event.time === 'number' ? event.time : undefined
    const carriedTurn = typeof data.turn === 'number' ? data.turn : null
    if (event.type === 'turn/start' || event.type === 'turn/end') { openTailTurn(carriedTurn); continue }
    const bucket = current ?? openTailTurn(carriedTurn)
    if (event.type === 'user/message') {
      const content = Array.isArray(data.content) ? data.content as Array<{ type?: string; text?: unknown }> : []
      if (!includeText) {
        if (!hasNonBlankTextBlock(content)) continue
        const kind = (data.source as { kind?: unknown } | undefined)?.kind
        const origin: TranscriptOrigin = typeof kind === 'string' && kind !== '' ? { kind } : { kind: 'unknown' }
        bucket.lines.push({ role: 'user', text: '', origin, ...(time !== undefined ? { time } : {}) })
        continue
      }
      const text = content.filter(seg => seg?.type === 'text' && typeof seg.text === 'string').map(seg => seg.text as string).join(' ')
      if (text.trim() === '') continue
      const kind = (data.source as { kind?: unknown } | undefined)?.kind
      const origin: TranscriptOrigin = typeof kind === 'string' && kind !== '' ? { kind } : { kind: 'unknown' }
      bucket.lines.push({ role: 'user', text: shape(text), origin, ...(time !== undefined ? { time } : {}) })
    } else if (event.type === 'assistant/message') {
      const message = data.message as { content?: Array<{ type?: string; text?: unknown }> } | undefined
      const content = Array.isArray(message?.content) ? message.content : []
      if (!includeText) {
        if (!hasNonBlankTextBlock(content)) continue
        bucket.lines.push({ role: 'assistant', text: '', origin: { kind: 'model' }, ...(time !== undefined ? { time } : {}) })
        continue
      }
      const text = content.filter(seg => seg?.type === 'text' && typeof seg.text === 'string').map(seg => seg.text as string).join(' ')
      if (text.trim() === '') continue
      bucket.lines.push({ role: 'assistant', text: shape(text), origin: { kind: 'model' }, ...(time !== undefined ? { time } : {}) })
    } else if (event.type === 'tool/call') {
      if (typeof data.callId !== 'string' || typeof data.name !== 'string') continue
      bucket.calls.set(data.callId, { callId: data.callId, name: data.name })
    } else if (event.type === 'tool/result') {
      const message = data.message as { toolCallId?: unknown; isError?: unknown } | undefined
      if (typeof message?.toolCallId !== 'string' || message.isError !== true) continue
      const call = bucket.calls.get(message.toolCallId)
      if (call === undefined) continue
      const code = (data.error as { code?: unknown } | undefined)?.code
      bucket.calls.set(message.toolCallId, { ...call, error: { code: typeof code === 'string' && code !== '' ? code : 'unknown' } })
    }
  }
  const turns = opened
    .filter(turn => turn.lines.length > 0 || turn.calls.size > 0)
    .slice(-maxTurns)
    .map(turn => ({ turn: turn.turn, lines: turn.lines, toolCalls: [...turn.calls.values()] }))
  return { turns, totalTurns, ...(lastActivityAt !== undefined ? { lastActivityAt } : {}) }
}

/**
 * Bounded tail reader (#1014): decodes zstd frames (or plain JSONL lines) from the NEWEST end backwards,
 * truncating each entry to `entryCap` immediately during parsing and stopping once `limit` entries are found.
 * Earlier frames cannot starve the trailing frame's decompression budget (`ERR_BUFFER_TOO_LARGE`).
 */
export function createSessionLogTailReader(
  decoder: BoundedZstdDecoder | undefined = zstdDecompressSync,
  outputCap = TRANSCRIPT_MAX_DECOMPRESSED_BYTES,
): (buffer: Buffer, options?: TailOptions) => TranscriptEntry[] {
  if (!Number.isSafeInteger(outputCap) || outputCap < 1 || outputCap > TRANSCRIPT_MAX_DECOMPRESSED_BYTES) throw Error('invalid decompressed-size cap')
  let limitSupported: boolean | undefined
  function requireOutputLimit(): void {
    if (limitSupported === undefined) {
      limitSupported = false
      if (typeof decoder === 'function') {
        try { decoder(OUTPUT_LIMIT_PROBE, { maxOutputLength: 1 }) }
        catch (error) { limitSupported = (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' }
      }
    }
    if (!limitSupported) throw Error('zstd decoder does not enforce maxOutputLength; refusing compressed log')
  }
  return (buffer, options = {}) => {
    if (buffer.length > TRANSCRIPT_MAX_FILE_BYTES) throw Error('session log exceeds the file-size cap')
    const limit = Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(options.limit ?? TRANSCRIPT_DEFAULT_LIMIT)))
    const cap = Math.max(1, Math.min(TRANSCRIPT_PAGE_CHARS_MAX, Math.floor(options.entryCap ?? TRANSCRIPT_ENTRY_TEXT_CAP)))
    const shape: Shape = text => clampEntry(text, cap, options.lines)
    const frames = scanZstdFrames(buffer)
    if (frames.length === 0) {
      // Plain JSONL: scan backwards by newline without decoding the whole file at once.
      const tail: TranscriptEntry[] = []
      let end = buffer.length
      let scannedBytes = 0
      while (end > 0 && tail.length < limit) {
        const nl = buffer.lastIndexOf(0x0a, end - 1)
        const start = nl < 0 ? 0 : nl + 1
        const lineLen = end - start
        if (lineLen > 0) {
          if (scannedBytes + lineLen > outputCap) {
            if (tail.length > 0) break
            throw Error('single session log line exceeds the decompressed-size cap')
          }
          scannedBytes += lineLen
          const entry = parseEntryLine(buffer.subarray(start, end).toString('utf8'), shape)
          if (entry !== undefined) tail.push(entry)
        }
        end = nl
      }
      return tail.reverse()
    }
    requireOutputLimit()
    const collectedNewestFirst: TranscriptEntry[] = []
    let total = 0
    for (let idx = frames.length - 1; idx >= 0 && collectedNewestFirst.length < limit; idx--) {
      const frame = frames[idx]!
      const remaining = outputCap - total
      if (remaining <= 0) {
        if (collectedNewestFirst.length > 0) break
        throw Error('session log exceeds the decompressed-size cap')
      }
      let chunk: Buffer
      try {
        chunk = decoder!(buffer.subarray(frame.start, frame.end), { maxOutputLength: remaining })
      } catch (error) {
        if (isTranscriptBufferCapError(error)) {
          if (collectedNewestFirst.length > 0) break
          throw Error(`single session log frame exceeds the decompressed-size cap (${error instanceof Error ? error.message : String(error)})`)
        }
        throw error
      }
      total += chunk.length
      const frameEntries = collectEntries(chunk.toString('utf8'), shape)
      for (let k = frameEntries.length - 1; k >= 0 && collectedNewestFirst.length < limit; k--) {
        collectedNewestFirst.push(frameEntries[k]!)
      }
    }
    return collectedNewestFirst.reverse()
  }
}

export const readTranscriptTail = createSessionLogTailReader()

/**
 * Bounded fd-based tail reader for concatenated `.jsonl.zstd` logs (#990):
 * scans frame headers directly on disk without calling `readFileSync`, then reads and decompresses
 * only the newest trailing frames backwards until `limit` visible entries are collected.
 */
export function createSessionLogZstdFileTailReader(
  decoder: BoundedZstdDecoder | undefined = zstdDecompressSync,
  outputCap = TRANSCRIPT_MAX_DECOMPRESSED_BYTES,
  limits: {
    readonly maxFileBytes?: number
    readonly maxRetainedFrames?: number
    readonly maxScanFrames?: number
    readonly maxSingleFrameBytes?: number
  } = {},
): (path: string, fileSize: number, options?: TailOptions) => ZstdFileTailResult {
  if (!Number.isSafeInteger(outputCap) || outputCap < 1 || outputCap > TRANSCRIPT_MAX_DECOMPRESSED_BYTES) throw Error('invalid decompressed-size cap')
  const maxFileBytes = Math.max(1, Math.min(TRANSCRIPT_MAX_STREAMING_TAIL_BYTES, Math.floor(limits.maxFileBytes ?? TRANSCRIPT_MAX_STREAMING_TAIL_BYTES)))
  const maxRetainedFrames = Math.max(1, Math.min(TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES, Math.floor(limits.maxRetainedFrames ?? TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES)))
  const maxScanFrames = limits.maxScanFrames !== undefined && Number.isFinite(limits.maxScanFrames) ? Math.max(1, Math.floor(limits.maxScanFrames)) : Number.POSITIVE_INFINITY
  const maxSingleFrameBytes = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(limits.maxSingleFrameBytes ?? TRANSCRIPT_MAX_FILE_BYTES)))
  let limitSupported: boolean | undefined
  function requireOutputLimit(): void {
    if (limitSupported === undefined) {
      limitSupported = false
      if (typeof decoder === 'function') {
        try { decoder(OUTPUT_LIMIT_PROBE, { maxOutputLength: 1 }) }
        catch (error) { limitSupported = (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' }
      }
    }
    if (!limitSupported) throw Error('zstd decoder does not enforce maxOutputLength; refusing compressed log')
  }
  return (path, fileSize, options = {}) => {
    if (fileSize > maxFileBytes) throw Error('session log exceeds the streaming file-size cap')
    const limit = Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(options.limit ?? TRANSCRIPT_DEFAULT_LIMIT)))
    const cap = Math.max(1, Math.min(TRANSCRIPT_PAGE_CHARS_MAX, Math.floor(options.entryCap ?? TRANSCRIPT_ENTRY_TEXT_CAP)))
    const shape: Shape = text => clampEntry(text, cap, options.lines)
    const fd = openSync(path, 'r')
    try {
      const scan = scanZstdFramesFromFd(fd, fileSize, maxRetainedFrames, maxScanFrames)
      if (scan.hitScanLimit) throw Error('session log exceeds the frame-scan cap')
      if (scan.frames.length === 0) {
        return {
          isZstd: false,
          entries: [],
          framesScanned: 0,
          framesDecoded: 0,
          droppedFrames: 0,
          headerBytesRead: scan.headerBytesRead,
          payloadBytesRead: 0,
          truncated: false,
        }
      }
      requireOutputLimit()
      const collectedNewestFirst: TranscriptEntry[] = []
      let totalDecompressed = 0
      let framesDecoded = 0
      let payloadBytesRead = 0
      let reachedStart = true
      for (let idx = scan.frames.length - 1; idx >= 0; idx--) {
        if (collectedNewestFirst.length >= limit) {
          reachedStart = false
          break
        }
        const frame = scan.frames[idx]!
        const frameLen = frame.end - frame.start
        if (frameLen <= 0 || frameLen > maxSingleFrameBytes) {
          if (collectedNewestFirst.length > 0) { reachedStart = false; break }
          throw Error('single session log frame exceeds the compressed-size cap')
        }
        const remaining = outputCap - totalDecompressed
        if (remaining <= 0) {
          if (collectedNewestFirst.length > 0) { reachedStart = false; break }
          throw Error('session log exceeds the decompressed-size cap')
        }
        const frameBuf = Buffer.allocUnsafe(frameLen)
        const got = readExactFromFd(fd, frameBuf, frameLen, frame.start)
        payloadBytesRead += got
        if (got < frameLen) break
        let chunk: Buffer
        try {
          chunk = decoder!(frameBuf, { maxOutputLength: remaining })
        } catch (error) {
          if (isTranscriptBufferCapError(error)) {
            if (collectedNewestFirst.length > 0) { reachedStart = false; break }
            throw Error(`single session log frame exceeds the decompressed-size cap (${error instanceof Error ? error.message : String(error)})`)
          }
          throw error
        }
        framesDecoded += 1
        totalDecompressed += chunk.length
        const frameEntries = collectEntries(chunk.toString('utf8'), shape)
        for (let k = frameEntries.length - 1; k >= 0; k--) {
          if (collectedNewestFirst.length >= limit) {
            reachedStart = false
            break
          }
          collectedNewestFirst.push(frameEntries[k]!)
        }
      }
      return {
        isZstd: true,
        entries: collectedNewestFirst.reverse(),
        framesScanned: scan.framesScanned,
        framesDecoded,
        droppedFrames: scan.droppedFrames,
        headerBytesRead: scan.headerBytesRead,
        payloadBytesRead,
        truncated: scan.droppedFrames > 0 || !reachedStart,
      }
    } finally {
      closeSync(fd)
    }
  }
}

export const readTranscriptZstdTailFromFile = createSessionLogZstdFileTailReader()

/**
 * Bounded fd-based trailing-window reader for paginated reads of large `.jsonl.zstd` logs (#1369):
 * walks frame headers on disk without `readFileSync`, then decompresses newest frames backwards
 * up to `windowBytes` (expanding to `maxWindowBytes` only if the initial window has zero visible
 * entries) so both latest-page and `--before` paging operate on a deterministic memory-bounded tail.
 */
export function createSessionLogZstdFileWindowReader(
  decoder: BoundedZstdDecoder | undefined = zstdDecompressSync,
  outputCap = TRANSCRIPT_MAX_DECOMPRESSED_BYTES,
  limits: {
    readonly maxFileBytes?: number
    readonly maxRetainedFrames?: number
    readonly maxScanFrames?: number
    readonly maxSingleFrameBytes?: number
  } = {},
): (path: string, fileSize: number, options?: { windowBytes?: number; maxWindowBytes?: number; lines?: TranscriptLines }) => ZstdFileWindowResult {
  if (!Number.isSafeInteger(outputCap) || outputCap < 1 || outputCap > TRANSCRIPT_MAX_DECOMPRESSED_BYTES) throw Error('invalid decompressed-size cap')
  const maxFileBytes = Math.max(1, Math.min(TRANSCRIPT_MAX_STREAMING_TAIL_BYTES, Math.floor(limits.maxFileBytes ?? TRANSCRIPT_MAX_STREAMING_TAIL_BYTES)))
  const maxRetainedFrames = Math.max(1, Math.min(TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES, Math.floor(limits.maxRetainedFrames ?? TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES)))
  const maxScanFrames = limits.maxScanFrames !== undefined && Number.isFinite(limits.maxScanFrames) ? Math.max(1, Math.floor(limits.maxScanFrames)) : Number.POSITIVE_INFINITY
  const maxSingleFrameBytes = Math.max(1, Math.min(TRANSCRIPT_MAX_FILE_BYTES, Math.floor(limits.maxSingleFrameBytes ?? TRANSCRIPT_MAX_FILE_BYTES)))
  let limitSupported: boolean | undefined
  function requireOutputLimit(): void {
    if (limitSupported === undefined) {
      limitSupported = false
      if (typeof decoder === 'function') {
        try { decoder(OUTPUT_LIMIT_PROBE, { maxOutputLength: 1 }) }
        catch (error) { limitSupported = (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' }
      }
    }
    if (!limitSupported) throw Error('zstd decoder does not enforce maxOutputLength; refusing compressed log')
  }
  return (path, fileSize, options = {}) => {
    if (fileSize > maxFileBytes) throw Error('session log exceeds the streaming file-size cap')
    const winBudget = Math.max(1, Math.min(outputCap, Math.floor(options.windowBytes ?? TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES)))
    const maxBudget = Math.max(winBudget, Math.min(outputCap, Math.floor(options.maxWindowBytes ?? TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES)))
    const shape: Shape = text => clampEntry(text, TRANSCRIPT_PAGE_CHARS_MAX, options.lines)
    const fd = openSync(path, 'r')
    try {
      const scan = scanZstdFramesFromFd(fd, fileSize, maxRetainedFrames, maxScanFrames)
      if (scan.hitScanLimit) throw Error('session log exceeds the frame-scan cap')
      if (scan.frames.length === 0) {
        return {
          isZstd: false,
          entries: [],
          framesScanned: 0,
          framesDecoded: 0,
          droppedFrames: 0,
          headerBytesRead: scan.headerBytesRead,
          payloadBytesRead: 0,
          decompressedBytes: 0,
          truncated: false,
        }
      }
      requireOutputLimit()
      const collectedNewestFirst: TranscriptEntry[] = []
      let totalDecompressed = 0
      let framesDecoded = 0
      let payloadBytesRead = 0
      let reachedStart = true
      for (let idx = scan.frames.length - 1; idx >= 0; idx--) {
        if (collectedNewestFirst.length > 0 && totalDecompressed >= winBudget) {
          reachedStart = false
          break
        }
        const budget = collectedNewestFirst.length > 0 ? winBudget : maxBudget
        const remaining = budget - totalDecompressed
        if (remaining <= 0) {
          reachedStart = false
          break
        }
        const frame = scan.frames[idx]!
        const frameLen = frame.end - frame.start
        if (frameLen <= 0 || frameLen > maxSingleFrameBytes) {
          if (collectedNewestFirst.length > 0) { reachedStart = false; break }
          throw Error('single session log frame exceeds the compressed-size cap')
        }
        const frameBuf = Buffer.allocUnsafe(frameLen)
        const got = readExactFromFd(fd, frameBuf, frameLen, frame.start)
        payloadBytesRead += got
        if (got < frameLen) break
        let chunk: Buffer
        try {
          chunk = decoder!(frameBuf, { maxOutputLength: remaining })
        } catch (error) {
          if (isTranscriptBufferCapError(error)) {
            if (collectedNewestFirst.length > 0) { reachedStart = false; break }
            throw Error(`single session log frame exceeds the decompressed-size cap (${error instanceof Error ? error.message : String(error)})`)
          }
          throw error
        }
        framesDecoded += 1
        totalDecompressed += chunk.length
        const frameEntries = collectEntries(chunk.toString('utf8'), shape)
        for (let k = frameEntries.length - 1; k >= 0; k--) {
          collectedNewestFirst.push(frameEntries[k]!)
        }
      }
      return {
        isZstd: true,
        entries: collectedNewestFirst.reverse(),
        framesScanned: scan.framesScanned,
        framesDecoded,
        droppedFrames: scan.droppedFrames,
        headerBytesRead: scan.headerBytesRead,
        payloadBytesRead,
        decompressedBytes: totalDecompressed,
        truncated: scan.droppedFrames > 0 || !reachedStart,
      }
    } finally {
      closeSync(fd)
    }
  }
}

export const readTranscriptZstdWindowFromFile = createSessionLogZstdFileWindowReader()

const flatten = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** What a page does with line breaks: without it each text is one line, with `keep` it stands as it was written. */
export type TranscriptLines = 'keep'
interface TailOptions { readonly limit?: number; readonly entryCap?: number; readonly lines?: TranscriptLines }

/** The text as it was written, without empty lines before it and blanks behind it. */
function asWritten(text: string): string {
  const whole = text.replace(/\r\n?/g, '\n').trimEnd()
  return whole.slice(whole.lastIndexOf('\n', whole.search(/\S/)) + 1)
}

function clampEntry(text: string, cap = TRANSCRIPT_ENTRY_TEXT_CAP, lines?: TranscriptLines): ReturnType<Shape> {
  return within(lines === 'keep' ? asWritten(text) : flatten(text), cap)
}

export const within = (text: string, cap: number): ReturnType<Shape> => text.length > cap ? { text: cutAt(text, cap) + '…', cut: true } : { text }

/** The first `cap` UTF-16 units, without leaving half of a surrogate pair at the end (#951 review N3). */
function cutAt(text: string, cap: number): string {
  const head = text.slice(0, cap)
  return /[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head
}

/**
 * Every human-visible turn of a decoded session log, oldest first, each text shaped by `shape`.
 * User lines come from user/message data.content[].text; assistant lines from
 * assistant/message data.message.content[] segments of type "text" (reasoning
 * and tool calls are working detail, not transcript).
 */
function collectEntries(logText: string, shape: Shape): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  for (const line of logText.split('\n')) {
    const entry = parseEntryLine(line, shape)
    if (entry !== undefined) entries.push(entry)
  }
  return entries
}

/**
 * Extract the last `limit` human-visible turns from a decoded session log.
 */
export function extractTranscript(logText: string, limit = TRANSCRIPT_DEFAULT_LIMIT): TranscriptEntry[] {
  return collectEntries(logText, text => clampEntry(text)).slice(-limit)
}

/** All turns with whitespace flattened (kept with `lines`) and bounded to TRANSCRIPT_PAGE_CHARS_MAX (#990), so cached transcripts never retain multi-MB entries beyond what pageTranscript can emit. */
export function parseTranscriptEntries(logText: string, lines?: TranscriptLines): TranscriptEntry[] {
  return collectEntries(logText, text => clampEntry(text, TRANSCRIPT_PAGE_CHARS_MAX, lines))
}

/** The largest per-entry text a page may ask for (#951); the default stays the historical cap. */
export const TRANSCRIPT_PAGE_CHARS_MAX = 4000

/** One page of a transcript: entries carry their index in the whole transcript. */
export interface TranscriptPage {
  readonly total: number
  readonly from: number
  readonly to: number
  /** The cursor pointed past the end (the log changed under the reader): the page is the newest one, re-read from here. */
  readonly stale: boolean
  /** True when the full log exceeded the decompressed-size cap and only the bounded newest tail was decoded (#1014). */
  readonly tailOnly?: boolean
  readonly entries: ReadonlyArray<TranscriptEntry & { readonly i: number }>
}

/**
 * The `limit` entries just before index `before` (the newest when `before` is absent).
 * Entries are only appended to a session log, so an index keeps meaning the same entry while the log grows.
 * @param entries - the whole transcript, oldest first (see parseTranscriptEntries).
 * @param page - the cursor, the page size and the per-entry text cap.
 * @returns the page.
 */
export function pageTranscript(entries: readonly TranscriptEntry[], page: { before?: number; limit?: number; entryCap?: number } = {}): TranscriptPage {
  const total = entries.length
  const limit = Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(page.limit ?? TRANSCRIPT_DEFAULT_LIMIT)))
  const cap = Math.max(1, Math.min(TRANSCRIPT_PAGE_CHARS_MAX, Math.floor(page.entryCap ?? TRANSCRIPT_ENTRY_TEXT_CAP)))
  const stale = page.before !== undefined && page.before > total
  const to = page.before === undefined ? total : Math.min(Math.max(0, Math.floor(page.before)), total)
  const from = Math.max(0, to - limit)
  const shown = entries.slice(from, to).map((entry, k) => ({ ...entry, ...within(entry.text, cap), i: from + k }))
  return { total, from, to, stale, entries: shown }
}
