// @vitest-environment node
/**
 * #1014: user session read must not fail with `ERR_BUFFER_TOO_LARGE` ("Cannot create a Buffer larger than N bytes")
 * when a long-lived session log exceeds the full-decode budget or ends with a very long trailing entry.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  createSessionLogDecoder,
  createSessionLogTailReader,
  pageTranscript,
  parseTranscriptEntries,
  readTranscriptTail,
  TRANSCRIPT_PAGE_CHARS_MAX,
} from '../../src/session-transcript.ts'
import { readPlainJsonlTailSlice, readPlainJsonlTailWindow, readSessionPage, TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES, TranscriptCache, type LargeSessionLogNotice } from '../../src/session-log-page.ts'
import { memberTurnFrom, personMessageFrom } from '../../src/superagent/session-reads.ts'

const ID = 'session-1014abcdef012345'

const userLine = (text: string, time: number) =>
  JSON.stringify({ type: 'user/message', time, data: { content: [{ type: 'text', text }] } })

const assistantLine = (text: string, time: number) =>
  JSON.stringify({ type: 'assistant/message', time, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })

const toolOnlyLine = (time: number) =>
  JSON.stringify({ type: 'tool/call', time, data: { name: 'bash', input: 'x'.repeat(300) } })

function writeSessionLog(fileName: string, body: Buffer): string {
  const root = mkdtempSync(join(tmpdir(), 'sa-1014-'))
  const dir = join(root, 'b1', ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, fileName), body)
  return root
}

describe('#1014: bounded tail reading for large / long-trailing session logs', () => {
  it('reproduces ERR_BUFFER_TOO_LARGE on full decode, and returns truncated --limit 1 --chars 200 via reverse-tail decode', () => {
    // 5 older frames (~3 KB each = 15 KB) + 1 trailing frame with a 4 KB assistant reply (~19 KB total > 8 KB cap).
    // Forward decode exhausts the 8 KB cap and throws ERR_BUFFER_TOO_LARGE ("Cannot create a Buffer larger than N bytes").
    const cap = 8192
    const olderFrames = Array.from({ length: 5 }, (_, i) =>
      zstdCompressSync(assistantLine(`old-turn-${String(i)}-` + 'a'.repeat(2800), i + 1) + '\n'),
    )
    const trailingText = 'LATEST_MARKER_' + 'z'.repeat(4000)
    const lastFrame = zstdCompressSync(assistantLine(trailingText, 99) + '\n')
    const combined = Buffer.concat([...olderFrames, lastFrame])

    const decodeFull = createSessionLogDecoder(zstdDecompressSync, cap)
    expect(() => decodeFull(combined)).toThrow(expect.objectContaining({ code: 'ERR_BUFFER_TOO_LARGE' }))

    const spy = vi.fn((bytes: Uint8Array, opts: { maxOutputLength: number }) => zstdDecompressSync(bytes, opts))
    const readTail = createSessionLogTailReader(spy, cap)
    const root = writeSessionLog('session.v3.jsonl.zstd', combined)

    const page = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull, readTail }, ID, { limit: 1, entryCap: 200 })
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok')
    expect(page.tailOnly).toBe(true)
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]!.role).toBe('assistant')
    expect(page.entries[0]!.text.startsWith('LATEST_MARKER_')).toBe(true)
    expect(page.entries[0]!.text.length).toBe(201) // 200 chars + ellipsis
    expect(page.entries[0]!.text.endsWith('…')).toBe(true)
    // Only the probe call + the single newest frame were decoded — older frames were never touched.
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('walks backwards past tool-only trailing frames until limit entries are found, and stops cleanly on cap', () => {
    const cap = 4096
    const f0 = zstdCompressSync(userLine('very-old-' + 'q'.repeat(3800), 1) + '\n')
    const f1 = zstdCompressSync(assistantLine('target-reply-' + 'r'.repeat(500), 2) + '\n')
    const f2 = zstdCompressSync(toolOnlyLine(3) + '\n')
    const combined = Buffer.concat([f0, f1, f2])

    const readTail = createSessionLogTailReader(zstdDecompressSync, cap)
    const entries = readTail(combined, { limit: 2, entryCap: 50 })
    // f2 has no text, f1 yields 1 entry, f0 would exceed cap so reader stops cleanly and returns the collected entry.
    expect(entries).toHaveLength(1)
    expect(entries[0]!.text.startsWith('target-reply-')).toBe(true)
    expect(entries[0]!.text.length).toBe(51)
  })

  it('reads plain .jsonl logs with a very long trailing entry using --limit 1 --chars 200', () => {
    const lines = [
      userLine('first-' + 'a'.repeat(5000), 1),
      assistantLine('LONG_PLAIN_TAIL_' + 'b'.repeat(120_000), 2),
    ].join('\n') + '\n'
    const root = writeSessionLog('session.jsonl', Buffer.from(lines, 'utf8'))

    const page = readSessionPage({ roots: () => [root], cache: new TranscriptCache() }, ID, { limit: 1, entryCap: 200 })
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok')
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]!.text.startsWith('LONG_PLAIN_TAIL_')).toBe(true)
    expect(page.entries[0]!.text.length).toBe(201)
    expect(page.entries[0]!.text.endsWith('…')).toBe(true)

    // Also works when plain log exceeds a tight outputCap across older lines.
    const tightTail = createSessionLogTailReader(zstdDecompressSync, 2048)
    const plainOverCap = Buffer.from([
      userLine('old-' + 'm'.repeat(3000), 1),
      assistantLine('NEW_PLAIN_' + 'n'.repeat(600), 2),
    ].join('\n') + '\n', 'utf8')
    const got = tightTail(plainOverCap, { limit: 1, entryCap: 100 })
    expect(got).toHaveLength(1)
    expect(got[0]!.text.startsWith('NEW_PLAIN_')).toBe(true)
    expect(got[0]!.text.length).toBe(101)
  })

  it('returns an actionable error with /__dsh_a2a/state workaround when unreadable or when --before cannot decode over-cap log', () => {
    const cap = 4096
    const hugeSingleFrame = zstdCompressSync(assistantLine('x'.repeat(10_000), 1) + '\n')
    const root = writeSessionLog('session.v3.jsonl.zstd', hugeSingleFrame)
    const decodeFull = createSessionLogDecoder(zstdDecompressSync, cap)
    const readTail = createSessionLogTailReader(zstdDecompressSync, cap)

    const failedLatest = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull, readTail }, ID, { limit: 1, entryCap: 200 })
    expect(failedLatest.ok).toBe(false)
    if (failedLatest.ok) throw Error('expected failure')
    expect(failedLatest.code).toBe('unreadable')
    expect(failedLatest.error).toContain('/__dsh_a2a/state')

    const failedBefore = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull, readTail }, ID, { before: 10, limit: 1, entryCap: 200 })
    expect(failedBefore.ok).toBe(false)
    if (failedBefore.ok) throw Error('expected failure')
    expect(failedBefore.error).toContain('/__dsh_a2a/state')
    expect(failedBefore.error).toContain('--limit 1 --chars 200')
  })

  it('keeps default readTranscriptTail working on concatenated zstd frames', () => {
    const buf = Buffer.concat([
      zstdCompressSync(userLine('one', 1) + '\n'),
      zstdCompressSync(assistantLine('two-' + 'w'.repeat(600), 2) + '\n'),
    ])
    const entries = readTranscriptTail(buf, { limit: 1, entryCap: 200 })
    expect(entries).toHaveLength(1)
    expect(entries[0]!.text.startsWith('two-')).toBe(true)
    expect(entries[0]!.text.length).toBe(201)
  })
})

describe('#990: avoid full-history memory amplification on large session logs and live events', () => {
  it('bypasses full-file zstd decode on latest-page reads above tailDirectBytes and notifies onLargeLog', () => {
    const olderFrames = Array.from({ length: 6 }, (_, i) =>
      zstdCompressSync(assistantLine(`old-${String(i)}-` + 'a'.repeat(400), i + 1) + '\n'),
    )
    const lastFrame = zstdCompressSync(assistantLine('NEWEST_ZSTD_' + 'z'.repeat(600), 99) + '\n')
    const combined = Buffer.concat([...olderFrames, lastFrame])
    const root = writeSessionLog('session.v3.jsonl.zstd', combined)

    const decodeFull = vi.fn((buf: Buffer) => createSessionLogDecoder(zstdDecompressSync)(buf))
    const decompressSpy = vi.fn((bytes: Uint8Array, opts: { maxOutputLength: number }) => zstdDecompressSync(bytes, opts))
    const readTail = createSessionLogTailReader(decompressSpy)
    const notices: LargeSessionLogNotice[] = []

    const page = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), decodeFull, readTail, tailDirectBytes: 128, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 1, entryCap: 120 },
    )
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok')
    expect(page.tailOnly).toBe(true)
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]!.text.startsWith('NEWEST_ZSTD_')).toBe(true)
    expect(page.entries[0]!.text.length).toBe(121)
    // Full-history decoder must NEVER be invoked on latest-page read above threshold.
    expect(decodeFull).not.toHaveBeenCalled()
    // Only the probe call + the single newest frame were decompressed.
    expect(decompressSpy).toHaveBeenCalledTimes(2)
    expect(notices).toEqual([{ id: ID, sizeBytes: combined.length, thresholdBytes: 128, mode: 'zstd-tail' }])

    // Explicit --before cursor still falls back to full paged decode when under hard cap.
    const paged = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), decodeFull, readTail, tailDirectBytes: 128 },
      ID,
      { before: 3, limit: 2, entryCap: 120 },
    )
    expect(paged.ok).toBe(true)
    expect(decodeFull).toHaveBeenCalledTimes(1)
  })

  it('reads only a bounded trailing fd window for large plain .jsonl logs without calling decodeFull', () => {
    const lines = [
      ...Array.from({ length: 40 }, (_, i) => assistantLine(`old-${String(i)}-` + 'x'.repeat(200), i + 1)),
      userLine('PENULTIMATE_TURN', 100),
      assistantLine('FINAL_TURN_WINDOW', 101),
    ].join('\n') + '\n'
    const buf = Buffer.from(lines, 'utf8')
    const root = writeSessionLog('session.jsonl', buf)
    const logPath = join(root, 'b1', ID, 'session.jsonl')

    // Direct window helper reads strictly <= window bytes and strips any torn leading line.
    const win = readPlainJsonlTailWindow(logPath, buf.length, 512)
    expect(win.length).toBeLessThanOrEqual(512)
    expect(win.toString('utf8')).toContain('FINAL_TURN_WINDOW')
    expect(win.toString('utf8')).not.toContain('old-0-')

    const decodeFull = vi.fn()
    const notices: LargeSessionLogNotice[] = []
    const page = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), decodeFull, tailDirectBytes: 1024, plainTailWindowBytes: 1024, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 2, entryCap: 200 },
    )
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok')
    expect(page.tailOnly).toBe(true)
    expect(page.entries.map(e => e.text)).toEqual(['PENULTIMATE_TURN', 'FINAL_TURN_WINDOW'])
    expect(decodeFull).not.toHaveBeenCalled()
    expect(notices).toEqual([{ id: ID, sizeBytes: buf.length, thresholdBytes: 1024, mode: 'plain-window' }])
  })

  it('bounds retained entry text in parseTranscriptEntries to TRANSCRIPT_PAGE_CHARS_MAX without altering pageTranscript output', () => {
    const huge = 'HEAD_' + 'q'.repeat(100_000) + '_TAIL'
    const log = `${userLine('short', 1)}\n${assistantLine(huge, 2)}\n`
    const parsed = parseTranscriptEntries(log)
    expect(parsed).toHaveLength(2)
    expect(parsed[1]!.text.length).toBeLessThanOrEqual(TRANSCRIPT_PAGE_CHARS_MAX + 1)
    expect(pageTranscript(parsed, { entryCap: 500 }).entries[1]!.text.length).toBe(501)
    expect(pageTranscript(parsed, { entryCap: TRANSCRIPT_PAGE_CHARS_MAX }).entries[1]!.text.length).toBe(TRANSCRIPT_PAGE_CHARS_MAX + 1)
    expect(pageTranscript(parsed, { entryCap: 99_999 }).entries[1]!.text.length).toBe(TRANSCRIPT_PAGE_CHARS_MAX + 1)
    expect(pageTranscript(parsed, { entryCap: TRANSCRIPT_PAGE_CHARS_MAX }).entries[1]!.text.endsWith('……')).toBe(false)
  })

  it('personMessageFrom and memberTurnFrom scan events in reverse without mutating or copying frozen arrays', () => {
    const events = Object.freeze([
      { type: 'user/message', time: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
      { type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'reply-1' }] } } },
      { type: 'user/message', time: 3, data: { id: 'm2', source: { kind: 'user' }, content: [{ type: 'text', text: 'latest-owner' }] } },
      { type: 'assistant/message', time: 4, data: { message: { content: [{ type: 'text', text: 'reply-2' }] } } },
    ])
    expect(personMessageFrom(events)).toEqual({ id: 'm2', atMs: 3, text: 'latest-owner' })
    expect(memberTurnFrom('session-1', events, undefined)).toEqual({ quiet: true, text: 'reply-2' })
  })

  it('R1: default 4 MiB plain window never hides a single oversized latest assistant line (with or without trailing newline)', () => {
    // Exact reviewer counterexample shape: a single valid assistant JSONL line slightly larger than the default 4 MiB window.
    const text = 'SYNTHETIC_LATEST_' + 'z'.repeat(TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES + 256)
    const line = assistantLine(text, 777)
    for (const trailingNewline of [true, false]) {
      const buf = Buffer.from(trailingNewline ? `${line}\n` : line, 'utf8')
      expect(buf.length).toBeGreaterThan(TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES)
      const root = writeSessionLog('session.jsonl', buf)
      const logPath = join(root, 'b1', ID, 'session.jsonl')

      // Direct single-window slice reports droppedLeadingLine=true and returns an empty complete buffer (never a torn fragment).
      const slice = readPlainJsonlTailSlice(logPath, buf.length, TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES)
      expect(slice.droppedLeadingLine).toBe(true)
      expect(slice.buffer.length).toBe(0)

      // Actual default readSessionPage expands within bounded ceiling and preserves the latest message.
      const page = readSessionPage({ roots: () => [root], cache: new TranscriptCache() }, ID, { limit: 1, entryCap: 200 })
      expect(page.ok, `trailingNewline=${String(trailingNewline)}`).toBe(true)
      if (!page.ok) throw Error('expected ok')
      expect(page.total).toBe(1)
      expect(page.entries).toHaveLength(1)
      expect(page.entries[0]!.role).toBe('assistant')
      expect(page.entries[0]!.text.startsWith('SYNTHETIC_LATEST_')).toBe(true)
      expect(page.entries[0]!.text.length).toBe(201)
    }
  })

  it('R1: tool-only tail burst expands within bounded ceiling to recover the newest visible message, and fails closed with too-large past ceiling', () => {
    const toolLine = (i: number) => JSON.stringify({ type: 'tool/result', time: i, data: { output: 't'.repeat(240) } })
    const log = [
      assistantLine('EARLIER_VISIBLE_REPLY', 10),
      ...Array.from({ length: 12 }, (_, i) => toolLine(20 + i)),
    ].join('\n') // no trailing newline on purpose
    const buf = Buffer.from(log, 'utf8')
    const root = writeSessionLog('session.jsonl', buf)

    // Initial 1024 B window only sees tool lines; doubling up to 8192 B recovers the visible assistant message.
    const recovered = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 512, plainTailWindowBytes: 1024, plainTailMaxWindowBytes: 8192 },
      ID,
      { limit: 1, entryCap: 200 },
    )
    expect(recovered.ok).toBe(true)
    if (!recovered.ok) throw Error('expected ok')
    expect(recovered.entries.map(e => e.text)).toEqual(['EARLIER_VISIBLE_REPLY'])

    // When even the hard bounded ceiling cannot reach any visible entry (offset > 0), fail closed with too-large instead of returning empty ok:true.
    const notices: LargeSessionLogNotice[] = []
    const rejected = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 512, plainTailWindowBytes: 1024, plainTailMaxWindowBytes: 2048, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 1, entryCap: 200 },
    )
    expect(rejected.ok).toBe(false)
    if (rejected.ok) throw Error('expected too-large')
    expect(rejected.code).toBe('too-large')
    expect(rejected.error).toContain('bounded 2048-byte tail window')
    expect(notices).toEqual([{ id: ID, sizeBytes: buf.length, thresholdBytes: 2048, mode: 'rejected' }])
  })

  it('R1: oversized single trailing line exceeding hard bounded ceiling fails closed with too-large (both with and without trailing newline)', () => {
    const oversized = assistantLine('TOO_BIG_FOR_CEILING_' + 'y'.repeat(4000), 99)
    for (const trailingNewline of [true, false]) {
      const buf = Buffer.from(trailingNewline ? `${oversized}\n` : oversized, 'utf8')
      const root = writeSessionLog('session.jsonl', buf)
      const page = readSessionPage(
        { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 512, plainTailWindowBytes: 1024, plainTailMaxWindowBytes: 2048 },
        ID,
        { limit: 1, entryCap: 200 },
      )
      expect(page.ok, `trailingNewline=${String(trailingNewline)}`).toBe(false)
      if (page.ok) throw Error('expected too-large')
      expect(page.code).toBe('too-large')
    }
  })

  it('R1: a genuine tool-only log that fits completely inside the bounded ceiling still returns ok:true with 0 entries', () => {
    const toolOnly = Array.from({ length: 8 }, (_, i) => JSON.stringify({ type: 'tool/result', time: i, data: { output: 'k'.repeat(200) } })).join('\n')
    const root = writeSessionLog('session.jsonl', Buffer.from(toolOnly, 'utf8'))
    const page = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 512, plainTailWindowBytes: 1024, plainTailMaxWindowBytes: 8192 },
      ID,
      { limit: 1, entryCap: 200 },
    )
    expect(page).toMatchObject({ ok: true, id: ID, total: 0, entries: [] })
    expect('tailOnly' in page && page.tailOnly).toBeFalsy()
  })
})
