// @vitest-environment node
/**
 * #1014: user session read must not fail with `ERR_BUFFER_TOO_LARGE` ("Cannot create a Buffer larger than N bytes")
 * when a long-lived session log exceeds the full-decode budget or ends with a very long trailing entry.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { closeSync, mkdirSync, openSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  createSessionLogDecoder,
  createSessionLogTailReader,
  createSessionLogZstdFileTailReader,
  createSessionLogZstdFileWindowReader,
  pageTranscript,
  parseTranscriptEntries,
  readTranscriptTail,
  readTranscriptZstdTailFromFile,
  readTranscriptZstdWindowFromFile,
  scanZstdFrames,
  scanZstdFramesFromFd,
  TRANSCRIPT_MAX_FILE_BYTES,
  TRANSCRIPT_MAX_STREAMING_TAIL_BYTES,
  TRANSCRIPT_PAGE_CHARS_MAX,
  TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES,
} from '../../src/session-transcript.ts'
import {
  readPlainJsonlTailSlice,
  readSessionLogTailBounded,
  readSessionPage,
  TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES,
  TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES,
  TranscriptCache,
  WINDOW_EXCEEDED_NEXT,
  type LargeSessionLogNotice,
} from '../../src/session-log-page.ts'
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

describe('a page with the line breaks of what was said', () => {
  const texts = (...parts: string[]) => parts.map(text => ({ type: 'text', text }))
  const asked = JSON.stringify({ type: 'user/message', time: 1, data: { content: texts('first:', '- x\n  - y') } })
  const answer = JSON.stringify({ type: 'assistant/message', time: 2, data: { message: { content: texts('\r\n \n  | a | b |\r\n  |---|---|\r  | 1 |\t2 |\n', 'after it  \n') } } })
  const kept = '  | a | b |\n  |---|---|\n  | 1 |\t2 |\n\nafter it', flat = '| a | b | |---|---| | 1 | 2 | after it'
  const log = `${asked}\n${answer}\n`, packed = Buffer.concat([zstdCompressSync(`${asked}\n`), zstdCompressSync(`${answer}\n`)])
  it.each([
    ['the whole log', 'session.jsonl', Buffer.from(log), {}, {}],
    ['the whole packed log', 'session.v4.jsonl.zstd', packed, {}, {}],
    ['the tail of a large log', 'session.jsonl', Buffer.from(log), { tailDirectBytes: 16 }, {}],
    ['the tail of a large packed log', 'session.v4.jsonl.zstd', packed, { tailDirectBytes: 16 }, {}],
    ['the tail of a packed log in memory', 'session.v4.jsonl.zstd', packed, { tailDirectBytes: 16, readTail: readTranscriptTail }, {}],
    ['the tail of a log that does not unpack whole', 'session.v4.jsonl.zstd', packed, { decodeFull: () => { throw Object.assign(new Error('Cannot create a Buffer larger than 8 bytes'), { code: 'ERR_BUFFER_TOO_LARGE' }) } }, {}],
    ['the tail of a log that only its name calls packed', 'session.v4.jsonl.zstd', Buffer.from(log), { tailDirectBytes: 16 }, {}],
    ['an older page', 'session.jsonl', Buffer.from(log), {}, { before: 2 }],
  ] as const)('%s', (_what, file, body, on, page) => {
    const root = writeSessionLog(file, body as Buffer), cache = new TranscriptCache()
    const read = (more: object) => {
      const got = readSessionPage({ roots: () => [root], cache, ...on }, ID, { limit: 5, entryCap: 200, ...page, ...more })
      if (!got.ok) throw Error(got.error)
      return got.entries.map(entry => entry.text)
    }
    // Asked for in turns: the two forms do not get into each other's way, whichever was read first.
    for (let i = 0; i < 2; i += 1) {
      expect(read({ lines: 'keep' })).toEqual(['first:\n- x\n  - y', kept])
      expect(read({})).toEqual(['first: - x - y', flat])
    }
    expect(read({ lines: 'keep', entryCap: 12 })).toEqual(['first:\n- x\n ' + '…', '  | a | b |\n…'])
  })

  it('a text that begins with millions of empty lines', () => {
    const root = writeSessionLog('session.jsonl', Buffer.from(`${userLine('\n'.repeat(4_000_000) + 'said\nat last', 1)}\n`))
    const read = (more: object) => { const got = readSessionPage({ roots: () => [root], cache: new TranscriptCache() }, ID, { limit: 1, ...more }); return got.ok ? got.entries.map(entry => entry.text) : got.error }
    expect([read({ lines: 'keep' }), read({})]).toEqual([['said\nat last'], ['said at last']])
  })

  it('the window over a log that is too large to be read whole, and an older page in it', () => {
    const root = writeSessionLog('session.jsonl', Buffer.alloc(0)), fd = openSync(join(root, 'b1', ID, 'session.jsonl'), 'w')
    try { writeSync(fd, `\n${log}`, TRANSCRIPT_MAX_FILE_BYTES) } finally { closeSync(fd) }
    const cache = new TranscriptCache()
    const read = (more: object) => {
      const got = readSessionPage({ roots: () => [root], cache }, ID, { limit: 5, ...more })
      return got.ok ? got.entries.map(entry => entry.text) : got.error
    }
    expect([read({ lines: 'keep' }), read({}), read({ lines: 'keep', before: 1 }), read({ before: 1 })])
      .toEqual([['first:\n- x\n  - y', kept], ['first: - x - y', flat], ['first:\n- x\n  - y'], ['first: - x - y']])
  })
})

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
  it('evicts the least-recent transcript when the combined decoded size exceeds 16 MiB', () => {
    const cache = new TranscriptCache()
    const a = vi.fn(() => ({ entries: [{ role: 'user' as const, text: 'a' }], decodedBytes: 8 * 1024 * 1024 }))
    const b = vi.fn(() => ({ entries: [{ role: 'user' as const, text: 'bb' }], decodedBytes: 8 * 1024 * 1024 }))
    const c = vi.fn(() => ({ entries: [{ role: 'user' as const, text: 'ccc' }], decodedBytes: 8 * 1024 * 1024 }))

    const first = cache.entries('a', 10, 1, a)
    const second = cache.entries('b', 10, 1, b)
    expect(cache.parsedBytesEstimate()).toBe(3) // exact fit retains both
    expect(cache.entries('a', 10, 1, a)).toBe(first) // refresh recency
    expect(cache.entries('c', 10, 1, c)[0]?.text).toBe('ccc')
    expect(cache.parsedBytesEstimate()).toBe(4) // b was evicted
    expect(cache.entries('a', 10, 1, a)).toBe(first)
    expect(cache.entries('b', 10, 1, b)).not.toBe(second)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)
  })

  it('charges decoded UTF-8 bytes across multibyte logs read through pagination', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-990-utf8-'))
    const ids = [ID, 'session-990abcdef0123456']
    const text = userLine('字'.repeat(3 * 1024 * 1024), 1) + '\n'
    const bytes = Buffer.byteLength(text, 'utf8')
    expect(bytes).toBeLessThan(16 * 1024 * 1024)
    expect(bytes * 2).toBeGreaterThan(16 * 1024 * 1024)
    expect(text.length * 2).toBeLessThan(16 * 1024 * 1024)
    const compressed = zstdCompressSync(text)
    for (const id of ids) {
      const dir = join(root, 'b1', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), compressed)
    }
    const decodeFull = vi.fn(createSessionLogDecoder())
    const on = { roots: () => [root], cache: new TranscriptCache(), decodeFull }
    const read = (id: string) => {
      const page = readSessionPage(on, id, { before: 1, limit: 1, entryCap: 3 })
      expect(page).toMatchObject({ ok: true, id, entries: [{ role: 'user', text: '字字字…' }] })
    }

    read(ids[0]!)
    read(ids[0]!)
    expect(decodeFull).toHaveBeenCalledTimes(1)
    read(ids[1]!)
    read(ids[1]!)
    expect(decodeFull).toHaveBeenCalledTimes(2)
    read(ids[0]!)
    expect(decodeFull).toHaveBeenCalledTimes(3)
  })

  it('reclaims a superseded version before applying the cache budget', () => {
    const cache = new TranscriptCache()
    const parse = vi.fn(() => ({ entries: [{ role: 'user' as const, text: 'a' }], decodedBytes: 8 * 1024 * 1024 }))
    const b = cache.entries('b', 10, 1, parse)
    cache.entries('a', 10, 1, parse)
    cache.entries('a', 11, 2, parse)
    expect(cache.entries('b', 10, 1, parse)).toBe(b)
    expect(cache.parsedBytesEstimate()).toBe(2)
    expect(parse).toHaveBeenCalledTimes(3)
  })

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
    const win = readPlainJsonlTailSlice(logPath, buf.length, 512).buffer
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

function deterministicIncompressibleText(bytes: number): string {
  // Deterministic LCG base64 payload: incompressible by zstd so each frame stays ~64 KiB on disk.
  const raw = Buffer.allocUnsafe(bytes)
  let state = 0x12345678
  for (let i = 0; i < bytes; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    raw[i] = (state >>> 24) & 0xff
  }
  return raw.toString('base64')
}

describe('#990: fd-based streaming zstd tail reads avoid full-file Buffer allocation on 50–100+ MiB session.v4.jsonl.zstd', () => {
  it('reads a >70 MiB concatenated session.v4.jsonl.zstd without full-file readFileSync and decodes only the newest frame', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-990-zstd-'))
    const dir = join(root, 'b1', ID)
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'session.v4.jsonl.zstd')

    // Build one valid ~64 KiB incompressible zstd frame and repeat it to exceed both 50 MiB and the 64 MiB full-file cap.
    const fillerFrame = zstdCompressSync(assistantLine('old-history-' + deterministicIncompressibleText(48 * 1024), 1) + '\n')
    expect(fillerFrame.length).toBeGreaterThan(45 * 1024)
    const repeatCount = Math.ceil((TRANSCRIPT_MAX_FILE_BYTES + 6 * 1024 * 1024) / fillerFrame.length)
    const latestFrame = zstdCompressSync(assistantLine('LATEST_V4_990_TAIL_MARKER_\n' + 'z'.repeat(300), 999) + '\n')

    const fd = openSync(logPath, 'w')
    try {
      for (let i = 0; i < repeatCount; i++) writeSync(fd, fillerFrame)
      writeSync(fd, latestFrame)
    } finally {
      closeSync(fd)
    }

    const sizeBytes = statSync(logPath).size
    expect(sizeBytes).toBeGreaterThan(TRANSCRIPT_MAX_FILE_BYTES)

    // Direct fd tail reader scans headers only and decompresses strictly the 1 newest frame.
    const direct = readTranscriptZstdTailFromFile(logPath, sizeBytes, { limit: 1, entryCap: 120 })
    expect(direct.isZstd).toBe(true)
    expect(direct.framesScanned).toBe(repeatCount + 1)
    expect(direct.framesDecoded).toBe(1)
    expect(direct.truncated).toBe(true)
    expect(direct.payloadBytesRead).toBe(latestFrame.length)
    expect(direct.headerBytesRead).toBeLessThan(sizeBytes / 4)
    expect(direct.entries).toHaveLength(1)
    expect(direct.entries[0]!.text.startsWith('LATEST_V4_990_TAIL_MARKER_')).toBe(true)
    expect(direct.entries[0]!.text.length).toBe(121)

    // readSessionPage default path serves latest page on >64 MiB session.v4.jsonl.zstd without full-file decode.
    const decodeFull = vi.fn()
    const notices: LargeSessionLogNotice[] = []
    const page = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), decodeFull, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 1, entryCap: 120 },
    )
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok on streaming >64 MiB zstd tail')
    expect(page.tailOnly).toBe(true)
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]!.text.startsWith('LATEST_V4_990_TAIL_MARKER_')).toBe(true)
    expect(decodeFull).not.toHaveBeenCalled()
    expect(notices).toEqual([{ id: ID, sizeBytes, thresholdBytes: 4 * 1024 * 1024, mode: 'zstd-tail' }])

    // #1369: explicit --before cursor inside the trailing window succeeds without full-file decode;
    // requesting history outside the trailing window returns `window-exceeded` with an actionable next step.
    expect(page.from).toBeGreaterThan(0)
    const pagedInWindow = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull }, ID, { before: page.from, limit: 2 })
    expect(pagedInWindow.ok).toBe(true)
    if (!pagedInWindow.ok) throw Error('expected ok paging within >64 MiB zstd trailing window')
    expect(pagedInWindow.tailOnly).toBe(true)
    expect(pagedInWindow.to).toBe(page.from)
    expect(pagedInWindow.entries).toHaveLength(2)
    const kept = new TranscriptCache(), last = (more: object) => { const got = readSessionPage({ roots: () => [root], cache: kept, decodeFull }, ID, { limit: 1, ...more }); return got.ok ? got.entries[0]!.text.slice(0, 30) : got.error }
    expect([last({ lines: 'keep' }), last({})]).toEqual(['LATEST_V4_990_TAIL_MARKER_\nzzz', 'LATEST_V4_990_TAIL_MARKER_ zzz'])
    expect(decodeFull).not.toHaveBeenCalled()

    const beyondStart = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull }, ID, { before: 0, limit: 2 })
    expect(beyondStart).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    const beyondEnd = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), decodeFull }, ID, { before: page.total + 10, limit: 2 })
    expect(beyondEnd).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    expect(decodeFull).not.toHaveBeenCalled()

    // /__dsh_a2a/session-log & /a2a/log bounded tail path also serves the >64 MiB session.v4.jsonl.zstd without readFileSync.
    const tailRoute = readSessionLogTailBounded([root], ID, 1)
    expect(tailRoute.ok).toBe(true)
    if (!tailRoute.ok) throw Error('expected ok on readSessionLogTailBounded')
    expect(tailRoute.messages).toHaveLength(1)
    expect(tailRoute.messages[0]!.text.startsWith('LATEST_V4_990_TAIL_MARKER_')).toBe(true)
  }, 20_000)

  it('matches scanZstdFrames byte ranges on fd (including torn trailing frame) and fails closed on scan cap or dropped-frame tool-only tail', () => {
    const f0 = zstdCompressSync(assistantLine('OLD_VISIBLE_ENTRY', 1) + '\n')
    const f1 = zstdCompressSync(toolOnlyLine(2) + '\n')
    const f2 = zstdCompressSync(toolOnlyLine(3) + '\n')
    const f3 = zstdCompressSync(toolOnlyLine(4) + '\n')
    const torn = f0.subarray(0, Math.floor(f0.length / 2))
    const combined = Buffer.concat([f0, f1, f2, f3, torn])
    const root = writeSessionLog('session.v4.jsonl.zstd', combined)
    const logPath = join(root, 'b1', ID, 'session.v4.jsonl.zstd')

    const fd = openSync(logPath, 'r')
    try {
      const fdScan = scanZstdFramesFromFd(fd, combined.length)
      expect(fdScan.frames).toEqual(scanZstdFrames(combined))
      expect(fdScan.framesScanned).toBe(4)
      expect(fdScan.droppedFrames).toBe(0)
      expect(fdScan.hitScanLimit).toBe(false)
    } finally {
      closeSync(fd)
    }

    // Ring buffer retains only newest 2 tool-only frames (dropping f0): must fail closed with too-large, not empty ok:true.
    const tightRetain = createSessionLogZstdFileTailReader(zstdDecompressSync, 1024 * 1024, { maxRetainedFrames: 2 })
    const notices: LargeSessionLogNotice[] = []
    const dropped = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 64, readZstdFileTail: tightRetain, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 1 },
    )
    expect(dropped).toMatchObject({ ok: false, code: 'too-large' })
    expect(notices).toEqual([{ id: ID, sizeBytes: combined.length, thresholdBytes: 64, mode: 'rejected' }])

    // Hitting maxScanFrames before EOF must fail closed with too-large instead of returning stale middle frames.
    const tightScan = createSessionLogZstdFileTailReader(zstdDecompressSync, 1024 * 1024, { maxScanFrames: 2 })
    const capped = readSessionPage(
      { roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 64, readZstdFileTail: tightScan },
      ID,
      { limit: 1 },
    )
    expect(capped).toMatchObject({ ok: false, code: 'too-large' })
  })

  it('readSessionLogTailBounded uses bounded plain-window tail on large plain .jsonl and fails closed when ceiling has no visible entries', () => {
    const lines = [
      assistantLine('ANCIENT_LINE_' + 'a'.repeat(500), 1),
      ...Array.from({ length: 12 }, (_, i) => toolOnlyLine(i + 2)),
      assistantLine('LATEST_PLAIN_TAIL', 99),
    ].join('\n') + '\n'
    const root = writeSessionLog('session.jsonl', Buffer.from(lines, 'utf8'))
    const ok = readSessionLogTailBounded([root], ID, 1, { tailDirectBytes: 256, plainTailWindowBytes: 512, plainTailMaxWindowBytes: 4096 })
    expect(ok).toEqual({ ok: true, id: ID, messages: [{ role: 'assistant', text: 'LATEST_PLAIN_TAIL', time: 99 }] })

    const toolBurst = [
      assistantLine('OLD_VISIBLE', 1),
      ...Array.from({ length: 16 }, (_, i) => JSON.stringify({ type: 'tool/result', time: i + 2, data: { output: 'k'.repeat(250) } })),
    ].join('\n') + '\n'
    const root2 = writeSessionLog('session.jsonl', Buffer.from(toolBurst, 'utf8'))
    const rejected = readSessionLogTailBounded([root2], ID, 1, { tailDirectBytes: 256, plainTailWindowBytes: 512, plainTailMaxWindowBytes: 1024 })
    expect(rejected.ok).toBe(false)
  })

  it('reads >200,000-frame append-only zstd log under 64 MiB without false scan-cap rejection and preserves chronological order (M8)', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-990-many-frames-'))
    const dir = join(root, 'b1', ID)
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'session.v4.jsonl.zstd')

    // Build a minimal valid zstd frame (~25 bytes) and repeat 210,000 times (~5.2 MiB, well under 64 MiB) + 4 trailing visible frames.
    const tinyToolFrame = zstdCompressSync('{"t":1}\n')
    const chunk5000 = Buffer.concat(Array.from({ length: 5000 }, () => tinyToolFrame))
    const tailFrames = [
      zstdCompressSync(assistantLine('TAIL_ORDER_1', 101) + '\n'),
      zstdCompressSync(assistantLine('TAIL_ORDER_2', 102) + '\n'),
      zstdCompressSync(assistantLine('TAIL_ORDER_3', 103) + '\n'),
      zstdCompressSync(assistantLine('TAIL_ORDER_4', 104) + '\n'),
    ]
    const fd = openSync(logPath, 'w')
    try {
      for (let i = 0; i < 42; i++) writeSync(fd, chunk5000) // 210,000 frames
      for (const f of tailFrames) writeSync(fd, f)
    } finally {
      closeSync(fd)
    }
    const sizeBytes = statSync(logPath).size
    expect(sizeBytes).toBeLessThan(TRANSCRIPT_MAX_FILE_BYTES)

    // Default streaming tail reader succeeds on >200,000 frames and returns newest 3 entries oldest-to-newest (M8).
    const direct = readTranscriptZstdTailFromFile(logPath, sizeBytes, { limit: 3 })
    expect(direct.isZstd).toBe(true)
    expect(direct.framesScanned).toBe(210_004)
    expect(direct.framesDecoded).toBe(3)
    expect(direct.entries.map(e => e.text)).toEqual(['TAIL_ORDER_2', 'TAIL_ORDER_3', 'TAIL_ORDER_4'])

    // Page and bounded-tail routes both succeed and match exact chronological tail order.
    const page = readSessionPage({ roots: () => [root], cache: new TranscriptCache(), tailDirectBytes: 1024 }, ID, { limit: 3 })
    expect(page.ok).toBe(true)
    if (!page.ok) throw Error('expected ok')
    expect(page.entries.map(e => e.text)).toEqual(['TAIL_ORDER_2', 'TAIL_ORDER_3', 'TAIL_ORDER_4'])

    const bounded = readSessionLogTailBounded([root], ID, 3, { tailDirectBytes: 1024 })
    expect(bounded.ok).toBe(true)
    if (!bounded.ok) throw Error('expected ok')
    expect(bounded.messages.map(m => m.text)).toEqual(['TAIL_ORDER_2', 'TAIL_ORDER_3', 'TAIL_ORDER_4'])
  }, 20_000)

  it('fd scanner accurately parses checksummed frames (M1), RLE blocks (M3), and dictionary-ID flags 1/2/3 (M16) and enforces single-frame/streaming/bounded caps (M6/M10/M13/M14)', () => {
    // M1 (checksummed frame) + M3 (RLE-compressible repetitive payload) + trailing frame.
    const checksumFrame = zstdCompressSync(assistantLine('CHECKSUM_FRAME', 1) + '\n', {
      params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    })
    const rleFrame = zstdCompressSync(assistantLine('RLE_' + 'A'.repeat(16_384), 2) + '\n')
    const finalFrame = zstdCompressSync(assistantLine('AFTER_CHECKSUM_AND_RLE', 3) + '\n')
    const combined = Buffer.concat([checksumFrame, rleFrame, finalFrame])
    const root = writeSessionLog('session.v4.jsonl.zstd', combined)
    const logPath = join(root, 'b1', ID, 'session.v4.jsonl.zstd')

    const fd = openSync(logPath, 'r')
    try {
      const scan = scanZstdFramesFromFd(fd, combined.length)
      expect(scan.frames).toEqual(scanZstdFrames(combined))
      expect(scan.frames).toHaveLength(3)
    } finally {
      closeSync(fd)
    }
    const tail = readTranscriptZstdTailFromFile(logPath, combined.length, { limit: 2 })
    expect(tail.entries.map(e => e.text)).toEqual([expect.stringMatching(/^RLE_A+/), 'AFTER_CHECKSUM_AND_RLE'])

    // M3 explicit synthetic RLE block (blockType=1, blockSize=4096 -> 1 payload byte) + M16 synthetic dictIdFlag 1/2/3 frames.
    const makeSyntheticFrame = (dictFlag: 0 | 1 | 2 | 3, rleBlock: boolean): Buffer => {
      const magic = Buffer.alloc(4)
      magic.writeUInt32LE(0xfd2fb528, 0)
      // singleSegment=1 (0x20), contentSizeFlag=0 (1-byte FCS), dictFlag in low 2 bits
      const fhd = Buffer.from([0x20 | dictFlag])
      const dictBytes = dictFlag === 3 ? 4 : dictFlag
      const dictBuf = Buffer.alloc(dictBytes, 0x55)
      const fcsBuf = Buffer.from([0x04])
      const blockHdr = Buffer.alloc(3)
      // lastBlock=1, blockType = 1 (RLE, 1 byte payload) or 0 (raw, 4 bytes payload), blockSize = 4096 (RLE) or 4 (raw)
      const hdrVal = rleBlock ? (1 | (1 << 1) | (4096 << 3)) : (1 | (0 << 1) | (4 << 3))
      blockHdr.writeUIntLE(hdrVal, 0, 3)
      const payload = rleBlock ? Buffer.from([0x41]) : Buffer.from([0x41, 0x42, 0x43, 0x44])
      return Buffer.concat([magic, fhd, dictBuf, fcsBuf, blockHdr, payload])
    }
    const synBuf = Buffer.concat([
      makeSyntheticFrame(0, true),
      makeSyntheticFrame(1, false),
      makeSyntheticFrame(2, false),
      makeSyntheticFrame(3, false),
      finalFrame,
    ])
    const synPath = join(root, 'b1', ID, 'synthetic.zstd')
    writeFileSync(synPath, synBuf)
    const synFd = openSync(synPath, 'r')
    try {
      const synScan = scanZstdFramesFromFd(synFd, synBuf.length)
      expect(synScan.frames).toEqual(scanZstdFrames(synBuf))
      expect(synScan.frames).toHaveLength(5)
    } finally {
      closeSync(synFd)
    }

    // M6: single compressed frame exceeding maxSingleFrameBytes is rejected.
    const tightSingle = createSessionLogZstdFileTailReader(zstdDecompressSync, 1024 * 1024, { maxSingleFrameBytes: 8 })
    expect(() => tightSingle(logPath, combined.length, { limit: 1 })).toThrow('compressed-size cap')

    // M10: file exceeding maxFileBytes is rejected.
    const tightFile = createSessionLogZstdFileTailReader(zstdDecompressSync, 1024 * 1024, { maxFileBytes: 16 })
    expect(() => tightFile(logPath, combined.length, { limit: 1 })).toThrow('streaming file-size cap')

    // M14: readSessionLogTailBounded rejects empty visible window when frames were dropped by the ring buffer.
    const toolOnlyTail = Buffer.concat([
      zstdCompressSync(assistantLine('DROPPED_OLD', 1) + '\n'),
      zstdCompressSync(toolOnlyLine(2) + '\n'),
      zstdCompressSync(toolOnlyLine(3) + '\n'),
    ])
    const rootDropped = writeSessionLog('session.v4.jsonl.zstd', toolOnlyTail)
    const tightRetain = createSessionLogZstdFileTailReader(zstdDecompressSync, 1024 * 1024, { maxRetainedFrames: 2 })
    const boundedDropped = readSessionLogTailBounded([rootDropped], ID, 1, { readZstdFileTail: tightRetain })
    expect(boundedDropped.ok).toBe(false)
    if (boundedDropped.ok) throw Error('expected bounded failure on dropped tool-only tail')
    expect(boundedDropped.error).toContain('no visible transcript entry')

    // M13: readSessionLogTailBounded and readSessionPage reject a >256 MiB sparse zstd file immediately with an explicit zstd tail-seek reason.
    const sparseRoot = mkdtempSync(join(tmpdir(), 'sa-990-sparse-'))
    const sparseDir = join(sparseRoot, 'b1', ID)
    mkdirSync(sparseDir, { recursive: true })
    const sparsePath = join(sparseDir, 'session.v4.jsonl.zstd')
    writeFileSync(sparsePath, Buffer.alloc(0))
    truncateSync(sparsePath, TRANSCRIPT_MAX_STREAMING_TAIL_BYTES + 1024)
    const sparseOut = readSessionLogTailBounded([sparseRoot], ID, 1)
    expect(sparseOut).toEqual({ ok: false, error: 'session log exceeds the size cap (256 MiB): zstd 无法从尾部反向定位，所以整份拒读' })
    const sparsePage = readSessionPage({ roots: () => [sparseRoot], cache: new TranscriptCache() }, ID, { limit: 1 })
    expect(sparsePage.ok).toBe(false)
    if (sparsePage.ok) throw Error('expected too-large on >256 MiB zstd file')
    expect(sparsePage.code).toBe('too-large')
    expect(sparsePage.error).toContain('zstd 无法从尾部反向定位，所以整份拒读')
  })
})

describe('#1369: trailing-window pagination on >64 MiB plain and zstd session logs', () => {
  it('reads latest page and pages backward within the bounded trailing window on a >64 MiB plain .jsonl log, refusing beyond-window cursors with window-exceeded', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-1369-plain-'))
    const dir = join(root, 'b1', ID)
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'session.jsonl')

    // Write >66 MiB of real valid JSONL lines followed by numbered tail entries so the file exceeds TRANSCRIPT_MAX_FILE_BYTES.
    const fillerLine = assistantLine('ancient-plain-' + 'a'.repeat(4000), 1) + '\n'
    const fillerChunk = Buffer.from(fillerLine.repeat(256), 'utf8') // ~1 MiB per chunk
    const chunksNeeded = Math.ceil((TRANSCRIPT_MAX_FILE_BYTES + 2 * 1024 * 1024) / fillerChunk.length)
    const tailLines = Array.from({ length: 12 }, (_, i) =>
      (i % 2 === 0 ? userLine(`PLAIN_TAIL_MSG_${String(i).padStart(2, '0')}`, 1000 + i) : assistantLine(`PLAIN_TAIL_MSG_${String(i).padStart(2, '0')}`, 1000 + i)),
    ).join('\n') + '\n'

    const fd = openSync(logPath, 'w')
    try {
      for (let i = 0; i < chunksNeeded; i++) writeSync(fd, fillerChunk)
      writeSync(fd, Buffer.from(tailLines, 'utf8'))
    } finally {
      closeSync(fd)
    }

    const sizeBytes = statSync(logPath).size
    expect(sizeBytes).toBeGreaterThan(TRANSCRIPT_MAX_FILE_BYTES)

    const cache = new TranscriptCache()
    const decodeFull = vi.fn()
    const notices: LargeSessionLogNotice[] = []

    // 1. Latest page (no before): returns newest 3 entries via bounded trailing window without decodeFull.
    const latest = readSessionPage(
      { roots: () => [root], cache, decodeFull, onLargeLog: n => notices.push(n) },
      ID,
      { limit: 3, entryCap: 200 },
    )
    expect(latest.ok).toBe(true)
    if (!latest.ok) throw Error('expected ok on >64 MiB plain latest page')
    expect(latest.tailOnly).toBe(true)
    expect(latest.entries.map(e => e.text)).toEqual(['PLAIN_TAIL_MSG_09', 'PLAIN_TAIL_MSG_10', 'PLAIN_TAIL_MSG_11'])
    expect(latest.from).toBeGreaterThan(0)
    expect(latest.to).toBe(latest.total)
    expect(decodeFull).not.toHaveBeenCalled()
    expect(notices[0]).toEqual({ id: ID, sizeBytes, thresholdBytes: 4 * 1024 * 1024, mode: 'plain-window' })

    // 2. Page backward within trailing window using `before: latest.from`.
    const prev = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: latest.from, limit: 3, entryCap: 200 })
    expect(prev.ok).toBe(true)
    if (!prev.ok) throw Error('expected ok paging backward inside >64 MiB plain trailing window')
    expect(prev.tailOnly).toBe(true)
    expect(prev.total).toBe(latest.total)
    expect(prev.to).toBe(latest.from)
    expect(prev.entries.map(e => e.text)).toEqual(['PLAIN_TAIL_MSG_06', 'PLAIN_TAIL_MSG_07', 'PLAIN_TAIL_MSG_08'])
    expect(decodeFull).not.toHaveBeenCalled()

    // 3. Partial page at window start returns all entries locatable inside the window (0..1).
    const partial = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: 2, limit: 5, entryCap: 200 })
    expect(partial.ok).toBe(true)
    if (!partial.ok) throw Error('expected ok on partial boundary page inside plain trailing window')
    expect(partial.tailOnly).toBe(true)
    expect(partial.from).toBe(0)
    expect(partial.to).toBe(2)
    expect(partial.entries).toHaveLength(2)

    // 4. Paging beyond the trailing window (before=0 or before>total) returns explicit `window-exceeded` + next hint.
    const pastStart = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: 0, limit: 3 })
    expect(pastStart).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    if (pastStart.ok) throw Error('expected window-exceeded on before=0')
    expect(pastStart.error).toContain('before=0')
    expect(pastStart.error).toContain('omit before')

    const pastEnd = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: latest.total + 5, limit: 3 })
    expect(pastEnd).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    expect(decodeFull).not.toHaveBeenCalled()

    // 5. Cache memory stays strictly bounded by the trailing window ceiling.
    expect(cache.parsedBytesEstimate()).toBeLessThanOrEqual(TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES)

    // 6. readSessionLogTailBounded (/session-log & /a2a/log) also reads >64 MiB plain .jsonl via trailing window.
    const boundedTail = readSessionLogTailBounded([root], ID, 2)
    expect(boundedTail.ok).toBe(true)
    if (!boundedTail.ok) throw Error('expected ok on readSessionLogTailBounded for >64 MiB plain .jsonl')
    expect(boundedTail.messages.map(m => m.text)).toEqual(['PLAIN_TAIL_MSG_10', 'PLAIN_TAIL_MSG_11'])
  }, 20_000)

  it('reads latest page and pages backward within the bounded trailing window on a >64 MiB .jsonl.zstd log, enforcing window memory bounds and refusing beyond-window cursors with window-exceeded', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-1369-zstd-'))
    const dir = join(root, 'b1', ID)
    mkdirSync(dir, { recursive: true })
    const logPath = join(dir, 'session.v4.jsonl.zstd')

    // Build >66 MiB concatenated zstd frames followed by 10 numbered trailing frames.
    const fillerFrame = zstdCompressSync(assistantLine('ancient-zstd-' + deterministicIncompressibleText(48 * 1024), 1) + '\n')
    const repeatCount = Math.ceil((TRANSCRIPT_MAX_FILE_BYTES + 2 * 1024 * 1024) / fillerFrame.length)
    const numberedTailFrames = Array.from({ length: 10 }, (_, i) =>
      zstdCompressSync((i % 2 === 0 ? userLine(`ZSTD_TAIL_MSG_${String(i).padStart(2, '0')}`, 2000 + i) : assistantLine(`ZSTD_TAIL_MSG_${String(i).padStart(2, '0')}`, 2000 + i)) + '\n'),
    )

    const fd = openSync(logPath, 'w')
    try {
      for (let i = 0; i < repeatCount; i++) writeSync(fd, fillerFrame)
      for (const frame of numberedTailFrames) writeSync(fd, frame)
    } finally {
      closeSync(fd)
    }

    const sizeBytes = statSync(logPath).size
    expect(sizeBytes).toBeGreaterThan(TRANSCRIPT_MAX_FILE_BYTES)

    // Direct window reader respects the 4 MiB decompressed window budget.
    const directWin = readTranscriptZstdWindowFromFile(logPath, sizeBytes)
    expect(directWin.isZstd).toBe(true)
    expect(directWin.truncated).toBe(true)
    expect(directWin.decompressedBytes).toBeLessThanOrEqual(TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES)
    expect(directWin.entries.length).toBeGreaterThanOrEqual(10)
    expect(directWin.entries.slice(-3).map(e => e.text)).toEqual(['ZSTD_TAIL_MSG_07', 'ZSTD_TAIL_MSG_08', 'ZSTD_TAIL_MSG_09'])

    const cache = new TranscriptCache()
    const decodeFull = vi.fn()

    // 1. Latest page (no before): returns newest 3 entries via bounded zstd trailing window.
    const latest = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { limit: 3, entryCap: 200 })
    expect(latest.ok).toBe(true)
    if (!latest.ok) throw Error('expected ok on >64 MiB zstd latest page')
    expect(latest.tailOnly).toBe(true)
    expect(latest.entries.map(e => e.text)).toEqual(['ZSTD_TAIL_MSG_07', 'ZSTD_TAIL_MSG_08', 'ZSTD_TAIL_MSG_09'])
    expect(latest.from).toBeGreaterThan(0)
    expect(decodeFull).not.toHaveBeenCalled()

    // 2. Page backward within trailing window using `before: latest.from`.
    const prev = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: latest.from, limit: 3, entryCap: 200 })
    expect(prev.ok).toBe(true)
    if (!prev.ok) throw Error('expected ok paging backward inside >64 MiB zstd trailing window')
    expect(prev.tailOnly).toBe(true)
    expect(prev.total).toBe(latest.total)
    expect(prev.to).toBe(latest.from)
    expect(prev.entries.map(e => e.text)).toEqual(['ZSTD_TAIL_MSG_04', 'ZSTD_TAIL_MSG_05', 'ZSTD_TAIL_MSG_06'])
    expect(decodeFull).not.toHaveBeenCalled()

    // 3. Partial page at window start returns entries locatable inside the window.
    const partial = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: 2, limit: 5, entryCap: 200 })
    expect(partial.ok).toBe(true)
    if (!partial.ok) throw Error('expected ok on partial boundary page inside zstd trailing window')
    expect(partial.from).toBe(0)
    expect(partial.to).toBe(2)
    expect(partial.entries).toHaveLength(2)

    // 4. Paging beyond the trailing window returns explicit `window-exceeded` + next hint.
    const pastStart = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: 0, limit: 3 })
    expect(pastStart).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    const pastEnd = readSessionPage({ roots: () => [root], cache, decodeFull }, ID, { before: latest.total + 5, limit: 3 })
    expect(pastEnd).toMatchObject({ ok: false, code: 'window-exceeded', next: WINDOW_EXCEEDED_NEXT })
    expect(decodeFull).not.toHaveBeenCalled()

    // 5. Window reader fails closed when tight window ceiling cannot find any visible entry.
    const tightWin = createSessionLogZstdFileWindowReader(zstdDecompressSync, 1024 * 1024, { maxRetainedFrames: 2 })
    const toolTail = Buffer.concat([
      zstdCompressSync(assistantLine('DROPPED', 1) + '\n'),
      zstdCompressSync(toolOnlyLine(2) + '\n'),
      zstdCompressSync(toolOnlyLine(3) + '\n'),
    ])
    const toolPath = join(dir, 'tool-only.zstd')
    writeFileSync(toolPath, toolTail)
    const emptyWin = tightWin(toolPath, toolTail.length)
    expect(emptyWin.isZstd).toBe(true)
    expect(emptyWin.entries).toHaveLength(0)
    expect(emptyWin.truncated).toBe(true)
  }, 20_000)
})
