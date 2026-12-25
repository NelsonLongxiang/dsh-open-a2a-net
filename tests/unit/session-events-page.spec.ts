// @vitest-environment node
/** A page of what a session did (`format=events`): the three events of a DSH log, read from the end of the log of either harness. */
import { mkdtempSync } from '../temp-dirs.ts'
import { closeSync, openSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { dshEventsPage, dshSaid, eventsPage, eventsPageOf, readEventsPage, type EventsAsked, type EventsPage, type PageEvent } from '../../src/session-events-page.ts'

/** How many packed pieces of a log were opened. */
const opened = vi.hoisted(() => ({ pieces: 0, takes: 0 }))
vi.mock('node:zlib', async original => { const zlib = await original<typeof import('node:zlib')>(); return { ...zlib, zstdDecompressSync: (...args: Parameters<typeof zlib.zstdDecompressSync>) => { opened.pieces++; if (opened.takes > 0) vi.setSystemTime(Date.now() + opened.takes); return zlib.zstdDecompressSync(...args) } } })

const ALL: EventsAsked = { limit: 200, chars: 4000 }
const claudeCodeEventsPage = eventsPageOf['claude-code']!, antigravityEventsPage = eventsPageOf.antigravity!
const file = (name: string, body: string | Buffer): string => { const path = join(mkdtempSync(join(tmpdir(), 'a2a-events-')), name); writeFileSync(path, body); return path }
const jsonl = (rows: readonly unknown[]): string => rows.map(row => JSON.stringify(row) + '\n').join('')
/** Every page from the end of a log to its beginning. */
const walk = (read: (asked: EventsAsked) => EventsPage, asked: EventsAsked): readonly EventsPage[] => {
  const pages: EventsPage[] = []
  for (let before: number | undefined; pages.length < 100;) { const page = read({ ...asked, ...(before !== undefined ? { before } : {}) }); pages.push(page); if (page.next === undefined) break; before = page.next }
  return pages
}
const words = (event: PageEvent): string => ((event.type === 'user/message' ? event.data : event.data.message) as { content: Array<{ text?: string }> }).content.map(block => block.text ?? '').join('|')

const text = (words: string): unknown => ({ type: 'text', text: words })
const said = (kind: string, words: string): unknown => ({ type: 'user/message', data: { content: [text(words)], source: { kind } } })
const answered = (...content: unknown[]): unknown => ({ type: 'assistant/message', data: { message: { role: 'assistant', content } } })
const called = (id: string, args = '{}'): unknown => ({ type: 'tool-call', id, name: 'count', arguments: args })
const result = (id: string, words: string, isError?: true): unknown => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, ...(isError ? { isError } : {}), content: [text(words)] } } })
/** Two turns: a person asks, two tools are used, an answer; the host puts the time in; another session asks, one tool, an answer. */
const DSH = [
  { type: 'session/start', data: {} }, said('user', 'count\n  the boxes'), answered({ type: 'reasoning', text: 'first the left' }, called('c1', '{"side":"left"}')), { type: 'tool/call', data: { callId: 'c1' } }, result('c1', 'three'),
  answered(text('now the right'), called('c2')), result('c2', 'no such side', true), answered(text('three on the left')), said('time-context', 'it is noon'),
  said('a2a-relay', 'and the lids?'), answered(called('c3')), result('c3', 'five'), answered(text('five lids'), { type: 'image', data: 'xxxx' }),
].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
const plain = (): string => file('session.v4.jsonl', jsonl(DSH))
/** The same log as the host writes it: packed pieces of a few lines each. */
const packed = (): string => file('session.v4.jsonl.zstd', Buffer.concat([[0, 3], [3, 4], [4, 9], [9, 13]].map(([from, to]) => zstdCompressSync(Buffer.from(jsonl(DSH.slice(from, to)))))))

describe('what a DSH session said last', () => {
  const after = [...DSH, answered(text('  six 😀😀'), called('c4'), text('of them\n')), result('c4', 'six'), answered({ type: 'reasoning', text: 'so many' }, called('c5')), answered(text(' \n')), said('user', 'thanks')].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
  const odd = [...after, { ...(answered(text('when?')) as object), seq: 18 }, null]
  it.each([['the events of a loaded one', odd], ['a plain log', file('session.jsonl', `${jsonl(odd)}{"seq":`)], ['a packed log', file('session.jsonl.zstd', Buffer.concat([after.slice(0, 14), after.slice(14), odd.slice(-2)].map(rows => zstdCompressSync(Buffer.from(jsonl(rows))))))]] as const)('stands before the steps, the thoughts and the words of others that came later (%s)', (_where, from) => {
    expect(dshSaid(from, 2000)).toEqual({ text: 'six 😀😀\nof them', at: 1013 })
    expect(dshSaid(from, 5)).toEqual({ text: 'six 😀', at: 1013 })
  })

  it('is not there when nothing was said, nor when a log would have to be read further back for it than one page may go', () => {
    for (const nothing of [[], file('session.jsonl', ''), file('session.jsonl', jsonl([said('user', 'hello')]))]) expect(dshSaid(nothing, 9)).toBeUndefined()
    const much = 'x'.repeat(1024 * 1024), rows = [answered(text('long ago')), ...Array.from({ length: 24 }, () => result('c1', much))].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
    const log = file('session.jsonl.zstd', Buffer.concat(rows.map(row => zstdCompressSync(Buffer.from(jsonl([row]))))))
    opened.pieces = 0; expect(dshSaid(log, 9)).toBeUndefined(); expect(opened.pieces).toBeLessThan(20)
    expect(dshSaid(rows, 9)).toEqual({ text: 'long ago'.slice(0, 9), at: 1000 })
  })
})

it('what a DSH session said last is looked for no longer than allowed, however much of its log is left', () => {
  const rows = [answered(text('long ago')), ...Array.from({ length: 30 }, (_, n) => result(`c${String(n)}`, 'x'))].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
  const log = file('session.jsonl.zstd', Buffer.concat(rows.map(row => zstdCompressSync(Buffer.from(jsonl([row]))))))
  vi.useFakeTimers({ toFake: ['Date'] }); opened.takes = 10
  try {
    opened.pieces = 0; expect(dshSaid(log, 9, 100)).toBeUndefined(); expect(opened.pieces).toBeLessThan(15)
    expect(dshSaid(log, 9, 400)).toEqual({ text: 'long ago', at: 1000 }); expect(dshSaid(log, 9)).toEqual({ text: 'long ago', at: 1000 })
  } finally { opened.takes = 0; vi.useRealTimers() }
})

describe('a page of a DSH session', () => {
  it.each([['plain', plain], ['packed', packed]] as const)('shows the words of both sides, the thoughts, the calls and their results as they stand in the log (%s)', (_form, log) => {
    const { events, ...rest } = dshEventsPage(log(), ALL)
    expect(rest).toEqual({})
    expect(events.map(({ seq, type }) => [seq, type])).toEqual([[1, 'user/message'], [2, 'assistant/message'], [4, 'tool/result'], [5, 'assistant/message'], [6, 'tool/result'], [7, 'assistant/message'],
      [8, 'user/message'], [9, 'user/message'], [10, 'assistant/message'], [11, 'tool/result'], [12, 'assistant/message']])
    expect(events[0]).toEqual({ type: 'user/message', seq: 1, time: 1001, data: { content: [text('count\n  the boxes')], source: { kind: 'user' } } })
    expect(events[1]!.data).toEqual({ message: { role: 'assistant', content: [{ type: 'reasoning', text: 'first the left' }, called('c1', '{"side":"left"}')] } })
    expect(events[4]!.data).toEqual({ message: { role: 'tool', toolCallId: 'c2', isError: true, content: [text('no such side')] } })
    // Of a picture only that there was one.
    expect(events[10]!.data).toEqual({ message: { role: 'assistant', content: [text('five lids'), { type: 'image' }] } })
  })

  it('says whose words they are when that came with them, and nothing else of where they came from', () => {
    const speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' }, from = (source: unknown): unknown => ({ type: 'user/message', data: { content: [text('go on')], source } })
    const page = dshEventsPage(file('session.jsonl', jsonl([
      from({ kind: 'user', speaker, clientTimeZone: 'Asia/Shanghai', delegateName: 'page' }), from({ kind: 'a2a-owner-proxy', speaker: { kind: 'agent' }, mode: 'steer' }), from({ kind: 'user', speaker: 'Morgan' }), from({ kind: 'user' }), from({ speaker }), from(null),
    ].map((row, seq) => ({ ...(row as object), seq })))), ALL)
    expect(page.events.map(({ data }) => data.source)).toStrictEqual([{ kind: 'user', speaker }, { kind: 'a2a-owner-proxy', speaker: { kind: 'agent' } }, { kind: 'user' }, { kind: 'user' }, undefined, undefined])
    // Another machine reads sessions that nobody speaks to through this host.
    expect(readEventsPage(page)!.events.map(({ data }) => data.source)).toStrictEqual([{ kind: 'user' }, { kind: 'a2a-owner-proxy' }, { kind: 'user' }, { kind: 'user' }, undefined, undefined])
  })

  it.each([['plain', plain], ['packed', packed]] as const)('is read page by page to the beginning, each event once (%s)', (_form, log) => {
    const path = log(), whole = dshEventsPage(path, ALL).events
    for (const limit of [1, 2, 3, 4, 5, 11]) {
      const pages = walk(asked => dshEventsPage(path, asked), { limit, chars: 4000 })
      expect(pages.map(page => page.events).reverse().flat(), String(limit)).toEqual(whole)
      expect(pages.slice(0, -1).every(page => page.events.length === limit), String(limit)).toBe(true)
    }
  })

  it('carries no more of a text and of a call than asked for, and says where it was cut', () => {
    const path = file('session.jsonl', jsonl([answered(text('ab😀cd'), text('abc'), called('c1', '{"a":"b"}')), result('c1', 'a long answer')].map((row, seq) => ({ ...(row as object), seq }))))
    expect(dshEventsPage(path, { limit: 9, chars: 3 }).events.map(({ data }) => (data.message as { content: unknown }).content)).toEqual([
      [{ ...(text('ab') as object), cut: true, total: 6 }, text('abc'), { ...(called('c1', '{"a') as object), cut: true, total: 9 }], [{ ...(text('a l') as object), cut: true, total: 13 }],
    ])
  })

  it('goes on in a text that was cut, from any character of it, to its end', () => {
    // The emoji is two characters long, and pieces of 5000 end between them.
    const texts = [`${'a'.repeat(4999)}😀${'b\n'.repeat(2500)}`, 'short', JSON.stringify({ note: 'x'.repeat(6000) })] as const
    const path = file('session.jsonl', jsonl([said('user', 'how long?'), answered(text(texts[0]), text(texts[1]), called('c1', texts[2])), said('user', 'thanks')].map((row, seq) => ({ ...(row as object), seq }))))
    const read = (chars: number, skip: number): Array<Record<string, unknown>> => (dshEventsPage(path, { limit: 1, before: 2, chars, skip }).events[0]!.data.message as { content: Array<Record<string, unknown>> }).content
    for (const chars of [2500, 4000, 5000, 5001, 20_000]) {
      const whole = ['', '', '']
      for (let skip = 0, more = true; more && skip <= 20_000; skip += chars) {
        const pieces = read(chars, skip)
        pieces.forEach((piece, i) => { whole[i] += String(piece.text ?? piece.arguments); expect([piece.skip, piece.total]).toEqual([skip, texts[i]!.length]) })
        more = pieces.some(piece => piece.cut === true)
      }
      expect(whole, String(chars)).toEqual(texts)
    }
    expect(read(10, 4999)[0]).toEqual({ type: 'text', text: '😀b\nb\nb\nb\n', skip: 4999, total: 10_001, cut: true })
    expect(read(10, 9991)[0]).toEqual({ type: 'text', text: 'b\nb\nb\nb\nb\n', skip: 9991, total: 10_001 })
    expect(read(10, 99_999)[0]).toEqual({ type: 'text', text: '', skip: 99_999, total: 10_001 })
  })

  it('shows on request only what was said, with the number of steps to the next words; what the host puts in is not said by anybody', () => {
    for (const log of [plain(), packed()]) {
      const ask = { ...ALL, said: true }, { events } = dshEventsPage(log, ask)
      expect(events.map(event => [event.seq, words(event), event.steps])).toEqual([[1, 'count\n  the boxes', 1], [5, 'now the right', 1], [7, 'three on the left', undefined], [9, 'and the lids?', 1], [12, 'five lids', undefined]])
      for (const limit of [1, 2, 3]) expect(walk(asked => dshEventsPage(log, asked), { ...ask, limit }).map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
    }
  })

  it('counts the owner\'s late answer to a question among what was said', () => {
    const path = file('session.jsonl', jsonl([answered(text('red or blue?')), said('user-question-reply', 'blue'), said('user-approval', 'the rules for approvals')].map((row, seq) => ({ ...(row as object), seq }))))
    expect(dshEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['red or blue?', 'blue'])
  })

  it('opens few of the packed pieces that stand after the place asked for', () => {
    const path = file('session.v4.jsonl.zstd', Buffer.concat(Array.from({ length: 200 }, (_, seq) => zstdCompressSync(Buffer.from(jsonl([{ ...(said('user', `n${String(seq)}`) as object), seq }]))))))
    opened.pieces = 0
    expect(dshEventsPage(path, { limit: 2, chars: 10, before: 3 }).events.map(words)).toEqual(['n1', 'n2'])
    expect(opened.pieces).toBeLessThan(15)
  })

  it('leaves out lines it cannot read and what is no event', () => {
    const path = file('session.jsonl', `not json\n${jsonl([{ type: 'user/message', data: { content: [text('no number')] } }, { ...(said('user', '  ') as object), seq: 1 }, { ...(said('user', 'heard') as object), seq: 2 }, null])}{"type":"user/mess`)
    expect(dshEventsPage(path, ALL).events.map(words)).toEqual(['heard'])
  })
})

const at = '2026-01-02T03:04:05.000Z'
const row = (type: 'user' | 'assistant', content: unknown, more: object = {}): unknown => ({ type, timestamp: at, message: { role: type, content }, ...more })
const CLAUDE = [
  { type: 'mode', mode: 'x' },
  row('user', 'count the boxes', { origin: { kind: 'human' } }),
  row('assistant', [{ type: 'thinking', thinking: 'two sides', signature: 'zz' }]),
  row('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
  row('assistant', [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }]),
  row('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb' }, { type: 'tool_result', tool_use_id: 't2', is_error: true, content: [text('no such file'), { type: 'image', source: {} }] }]),
  row('assistant', [text('of a helper')], { isSidechain: true }),
  row('user', '<reminder>', { isMeta: true }),
  row('user', 'the summary so far', { isCompactSummary: true }),
  row('user', 'from a peer', { isMeta: true, origin: { kind: 'peer' } }),
  row('assistant', [text('三个箱子')]),
]

describe('a page of a Claude Code session', () => {
  it('has the same three events; a line\'s place in the file is its number', () => {
    const body = jsonl(CLAUDE), path = file('s.jsonl', body), { events } = claudeCodeEventsPage(path, ALL)
    const begins = (n: number): number => Buffer.byteLength(jsonl(CLAUDE.slice(0, n))), time = Date.parse(at)
    expect(events).toEqual([
      { type: 'user/message', seq: begins(1), time, data: { content: [text('count the boxes')], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: begins(2), time, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'two sides' }] } } },
      { type: 'assistant/message', seq: begins(3), time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'Bash', arguments: '{"command":"ls"}' }] } } },
      { type: 'assistant/message', seq: begins(4), time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 't2', name: 'Read', arguments: '{}' }] } } },
      { type: 'tool/result', seq: begins(5), time, data: { message: { role: 'tool', toolCallId: 't1', content: [text('a\nb')] } } },
      { type: 'tool/result', seq: begins(5) + 1, time, data: { message: { role: 'tool', toolCallId: 't2', isError: true, content: [text('no such file'), { type: 'image' }] } } },
      { type: 'user/message', seq: begins(7), time, data: { content: [text('<reminder>')], source: { kind: 'host' } } },
      { type: 'user/message', seq: begins(8), time, data: { content: [text('the summary so far')], source: { kind: 'host' } } },
      { type: 'user/message', seq: begins(9), time, data: { content: [text('from a peer')], source: { kind: 'peer' } } },
      { type: 'assistant/message', seq: begins(10), time, data: { message: { role: 'assistant', content: [text('三个箱子')] } } },
    ])
    // Two results stand in one line: a page may end between them.
    for (const limit of [1, 2, 3, 4, 5]) expect(walk(asked => claudeCodeEventsPage(path, asked), { limit, chars: 4000 }).map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
    expect(claudeCodeEventsPage(path, { ...ALL, said: true }).events.map(event => [words(event), event.steps])).toEqual([['count the boxes', 2], ['from a peer', undefined], ['三个箱子', undefined]])
  })

  it('has what was said to the session while it was at work, and what a plan brought, each marked as its own', () => {
    const waited = (prompt: unknown, more: object = {}): unknown => ({ type: 'attachment', timestamp: at, attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...more } })
    const path = file('s.jsonl', jsonl([row('assistant', [text('counting')]), waited('and the lids', { origin: { kind: 'human' } }), waited([text('and the'), text('bottoms')], { origin: { kind: 'human' } }), waited('from an older version'),
      waited('from a peer', { isMeta: true, origin: { kind: 'peer' } }), waited('put in', { isMeta: true }), waited('a job ended', { commandMode: 'task-notification', origin: { kind: 'task-notification' } }), { type: 'attachment', timestamp: at, attachment: { type: 'file', content: 'x', prompt: 'x' } },
      { ...(waited('for a helper', { origin: { kind: 'human' } }) as object), isSidechain: true },
      row('user', 'look again', { isMeta: true, turnOrigin: 'scheduled' }), row('user', 'the summary', { isCompactSummary: true, turnOrigin: 'scheduled' }), row('user', 'put in too', { isMeta: true, turnOrigin: 'human' })]))
    const { events } = claudeCodeEventsPage(path, ALL), kind = (event: PageEvent): unknown => (event.data.source as { kind?: unknown } | undefined)?.kind
    expect(events.map(event => [words(event), kind(event)])).toEqual([['counting', undefined], ['and the lids', 'user'], ['and the|bottoms', 'user'], ['from an older version', 'user'], ['from a peer', 'peer'], ['put in', 'host'], ['a job ended', 'task-notification'],
      ['look again', 'schedule'], ['the summary', 'host'], ['put in too', 'host']])
    expect(events[1]).toMatchObject({ type: 'user/message', time: Date.parse(at) })
    expect(claudeCodeEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['counting', 'and the lids', 'and the|bottoms', 'from an older version', 'from a peer', 'look again'])
  })

  it('reads lines longer than a piece whole, wherever a piece begins', () => {
    const long = (sign: string): string => sign.repeat(1_200_000)
    const path = file('s.jsonl', jsonl([row('user', `一${long('箱')}`), row('assistant', [text(long('é'))]), row('user', 'short')])), { events } = claudeCodeEventsPage(path, { limit: 9, chars: 5_000_000 })
    // Texts this long fill a page each.
    expect(events.map(event => words(event).length)).toEqual([1_200_000, 5])
    expect(words(claudeCodeEventsPage(path, { limit: 9, chars: 5_000_000, before: events[0]!.seq }).events[0]!)).toBe(`一${long('箱')}`)
  })

  it('costs what the page costs, not what the log does', () => {
    const path = file('s.jsonl', jsonl([row('user', 'long ago')]))
    truncateSync(path, 3 * 1024 ** 3)
    const log = openSync(path, 'r+'), { size } = statSync(path)
    try { writeSync(log, `\n${jsonl(CLAUDE)}`, size) } finally { closeSync(log) }
    const began = performance.now()
    expect(claudeCodeEventsPage(path, { limit: 3, chars: 100 }).events.map(words)).toEqual(['the summary so far', 'from a peer', '三个箱子'])
    expect(performance.now() - began).toBeLessThan(500)
  })

  it('goes on inside a line however long it is, and whatever stands after it: a page may end between two results of one line', () => {
    const results = ['x', 'y'.repeat(6 * 1024 * 1024)].map((content, n) => ({ type: 'tool_result', tool_use_id: `t${String(n)}`, content })), before = jsonl([row('user', 'before')])
    const path = file('s.jsonl', before + jsonl([row('user', results)]))
    truncateSync(path, 3 * 1024 ** 3)
    const began = performance.now()
    expect(claudeCodeEventsPage(path, { limit: 2, chars: 1, before: before.length + 1 }).events.map(words)).toEqual(['b', 'x'])
    expect(performance.now() - began).toBeLessThan(1_000)
  })
})

const step = (step_index: number, type: string, more: object = {}): unknown => ({ step_index, source: 'MODEL', type, status: 'DONE', created_at: at, ...more })
const AGY = [
  step(0, 'USER_INPUT', { content: '<USER_REQUEST>\ncount\nthe boxes\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nit is noon\n</ADDITIONAL_METADATA>' }),
  step(1, 'PLANNER_RESPONSE', { content: 'two sides', thinking: 'first the left', tool_calls: [{ name: 'run_command', args: { command: 'ls' } }, { name: 'read_file' }] }),
  step(2, 'GENERIC', { content: 'a\nb', exit_code: 0 }),
  step(3, 'GENERIC', { status: 'ERROR', content: '', error: 'no such file' }),
  step(4, 'SYSTEM_MESSAGE', { content: 'a task has ended' }),
  step(5, 'ERROR_MESSAGE', { error: 'no capacity' }),
  step(6, 'PLANNER_RESPONSE', { status: 'ERROR', error: 'broke off' }),
  step(7, 'PLANNER_RESPONSE', { content: '三个箱子' }),
]

it('a page of an Antigravity session has the same three events; the results of a step\'s calls are the steps after it', () => {
  const path = file('transcript_full.jsonl', `${jsonl(AGY)}{"type":"GENERIC","content":"of no step"}\n`), { events } = antigravityEventsPage(path, ALL)
  const begins = (n: number): number => Buffer.byteLength(jsonl(AGY.slice(0, n))), time = Date.parse(at)
  expect(events).toEqual([
    { type: 'user/message', seq: begins(0), time, data: { content: [text('count\nthe boxes')], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: begins(1), time, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'first the left' }, text('two sides'), { type: 'tool-call', id: '2', name: 'run_command', arguments: '{"command":"ls"}' }, { type: 'tool-call', id: '3', name: 'read_file', arguments: '{}' }] } } },
    { type: 'tool/result', seq: begins(2), time, data: { message: { role: 'tool', toolCallId: '2', content: [text('a\nb')] } } },
    { type: 'tool/result', seq: begins(3), time, data: { message: { role: 'tool', toolCallId: '3', isError: true, content: [text('no such file')] } } },
    { type: 'user/message', seq: begins(4), time, data: { content: [text('a task has ended')], source: { kind: 'host' } } },
    { type: 'user/message', seq: begins(5), time, data: { content: [text('no capacity')], source: { kind: 'host' } } },
    { type: 'assistant/message', seq: begins(7), time, data: { message: { role: 'assistant', content: [text('三个箱子')] } } },
  ])
  for (const limit of [1, 2, 3]) expect(walk(asked => antigravityEventsPage(path, asked), { limit, chars: 4000 }).map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
  expect(antigravityEventsPage(file('transcript_full.jsonl', jsonl([step(1, 'GENERIC', { status: 'INVALID', content: 'no such tool' })])), ALL).events).toMatchObject([{ data: { message: { isError: true } } }])
  expect(antigravityEventsPage(path, { ...ALL, said: true }).events.map(event => [words(event), event.steps])).toEqual([['count\nthe boxes', undefined], ['two sides', 2], ['三个箱子', undefined]])
})

describe('a page that would cost too much to fill', () => {
  it('ends where it has read enough, says where to go on and which steps it has counted', () => {
    const step = JSON.stringify({ kind: 'step', pad: 'x'.repeat(1024 * 1024) })
    const lines = function* (): Generator<{ text: string; at: number }> { for (let at = 200; at >= 0; at--) yield { text: step, at } }
    let read = 0
    const page = eventsPage(lines(), (_line, at) => { read++; return { place: at, events: [{ type: 'assistant/message', seq: at, data: { message: { role: 'assistant', content: [called(`c${String(at)}`)] } } }] } }, { ...ALL, said: true })
    expect([page.events, page.next, page.steps]).toEqual([[], 201 - read, read])
    expect(read).toBeGreaterThan(14); expect(read).toBeLessThan(20)
  })

  it.each(['session.jsonl', 'session.jsonl.zstd'])('goes on to the older ones, however much stands after the place asked for (%s)', name => {
    const rows = Array.from({ length: 24 }, (_, seq) => ({ ...(result(`c${String(seq)}`, 'x'.repeat(1024 * 1024)) as object), seq })), body = Buffer.from(jsonl(rows))
    const path = file(name, name.endsWith('.zstd') ? zstdCompressSync(body) : body)
    expect(walk(asked => dshEventsPage(path, asked), { limit: 5, chars: 10 }).map(page => page.events.map(event => event.seq))).toEqual([[19, 20, 21, 22, 23], [14, 15, 16, 17, 18], [9, 10, 11, 12, 13], [4, 5, 6, 7, 8], [0, 1, 2, 3]])
  })
})

describe('a page that another machine brings', () => {
  const brought = (value: unknown): EventsPage | undefined => readEventsPage(JSON.parse(JSON.stringify(value)))
  it('arrives as it was read there, whichever harness and however little of each text was asked for', () => {
    const claude = file('s.jsonl', jsonl(CLAUDE))
    for (const more of [{ chars: 1 }, { chars: 4000 }, { chars: 2, skip: 1 }]) for (const said of [true, false]) for (const limit of [2, 200]) {
      for (const page of [dshEventsPage(plain(), { limit, said, ...more }), claudeCodeEventsPage(claude, { limit, said, ...more })]) { expect(page.events.length).toBeGreaterThan(1); expect(brought(page)).toEqual(page) }
    }
    const blank = { events: [{ type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '\n', cut: true }] } }], steps: 0 }; expect(brought(blank)).toEqual(blank)
  })

  it('holds nothing but what a page has', () => {
    expect(brought({ events: [], code: 'x', status: 99, ok: false, id: 'other', format: 'x', next: 5 })).toEqual({ events: [], next: 5 })
    expect(brought({ events: [{ type: 'assistant/message', seq: 1, code: 'x', data: { code: 'x', message: { role: 'user', code: 'x', content: [{ type: 'text', text: 'a', code: 'x', cut: 1 }, { type: 'image', data: 'x' }] } } },
      { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c1', isError: 'x', content: [] } } }, { type: 'user/message', seq: 3, data: { content: [], source: { kind: 'user', delegateId: 'x' } } }] })).toEqual({ events: [
      { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'image' }] } } },
      { type: 'tool/result', seq: 2, data: { message: { role: 'tool', toolCallId: 'c1', content: [] } } }, { type: 'user/message', seq: 3, data: { content: [], source: { kind: 'user' } } }] })
  })

  it('is none when anything it needs is missing or of another form', () => {
    const event = (more: object): object => ({ events: [{ type: 'user/message', seq: 1, data: { content: [] }, ...more }] }), block = (one: unknown): object => event({ data: { content: [one] } }), answer = (message: unknown): object => event({ type: 'tool/result', data: { message } })
    expect(brought(event({}))).toBeDefined(); expect(brought(answer({ toolCallId: 'c', content: [] }))).toBeDefined()
    for (const bad of [null, 'x', [], {}, { events: 'x' }, { events: [], next: -1 }, { events: [], next: null }, { events: [], steps: 1.5 }, { events: [null] }, event({ type: 'other' }), event({ type: undefined }), event({ seq: undefined }), event({ seq: 'x' }), event({ time: 'now' }), event({ steps: -1 }),
      event({ data: undefined }), event({ data: { content: 'x' } }), event({ data: { content: [], source: { kind: 5 } } }), block(null), block({ type: 5 }), block({ type: 'text' }), block({ type: 'text', text: 'a', skip: 'x' }), block({ type: 'text', text: 'a', total: -1 }), block({ type: 'reasoning', text: 5 }), block({ type: 'tool-call', id: 'c', name: 'n' }),
      block({ type: 'tool-call', id: { deep: [[]] }, name: 'n', arguments: '' }), answer(null), answer({ content: [] }), answer({ toolCallId: 5, content: [] }), answer({ toolCallId: 'c' })]) expect(brought(bad), JSON.stringify(bad)).toBeUndefined()
  })
})
