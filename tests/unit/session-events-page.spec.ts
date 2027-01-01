// @vitest-environment node
/** A page of what a session did (`format=events`): the events of a DSH log, read from the end of the log of either harness. */
import { mkdtempSync } from '../temp-dirs.ts'
import { closeSync, openSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { choiceSince, dshEventsPage, dshLast, eventsPage, eventsPageOf, queuedOn, readEventsPage, waitsOf, wordSteps, type EventsAsked, type EventsPage, type PageEvent } from '../../src/session-events-page.ts'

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
  const odd = [...after, { ...(answered(text('when?')) as object), seq: 18 }, { type: 'turn/end', data: { reason: { kind: 'completed' } }, seq: 19, time: 1019 }, null]
  it.each([['the events of a loaded one', odd], ['a plain log', file('session.jsonl', `${jsonl(odd)}{"seq":`)], ['a packed log', file('session.jsonl.zstd', Buffer.concat([after.slice(0, 14), after.slice(14), odd.slice(-3)].map(rows => zstdCompressSync(Buffer.from(jsonl(rows))))))]] as const)('stands before the steps, the thoughts and the words of others that came later (%s)', (_where, from) => {
    expect(dshLast(from, 2000)).toEqual({ said: { text: 'six 😀😀\nof them', at: 1013 } })
    expect(dshLast(from, 5)).toEqual({ said: { text: 'six 😀', at: 1013 } }); expect(dshLast(from, 0)).toEqual({})
  })

  it('is not there when nothing was said, nor when a log would have to be read further back for it than one page may go', () => {
    for (const nothing of [[], file('session.jsonl', ''), file('session.jsonl', jsonl([said('user', 'hello')]))]) expect(dshLast(nothing, 9)).toEqual({})
    const much = 'x'.repeat(1024 * 1024), rows = [answered(text('long ago')), ...Array.from({ length: 24 }, () => result('c1', much))].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
    const log = file('session.jsonl.zstd', Buffer.concat(rows.map(row => zstdCompressSync(Buffer.from(jsonl([row]))))))
    opened.pieces = 0; expect(dshLast(log, 9)).toEqual({}); expect(opened.pieces).toBeLessThan(20)
    expect(dshLast(rows, 9)).toEqual({ said: { text: 'long ago'.slice(0, 9), at: 1000 } })
  })
})

it('what a DSH session said last is looked for no longer than allowed, however much of its log is left', () => {
  const rows = [answered(text('long ago')), ...Array.from({ length: 30 }, (_, n) => result(`c${String(n)}`, 'x'))].map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
  const log = file('session.jsonl.zstd', Buffer.concat(rows.map(row => zstdCompressSync(Buffer.from(jsonl([row]))))))
  vi.useFakeTimers({ toFake: ['Date'] }); opened.takes = 10
  try {
    opened.pieces = 0; expect(dshLast(log, 9, 100)).toEqual({}); expect(opened.pieces).toBeLessThan(15)
    for (const ms of [400, undefined]) expect(dshLast(log, 9, ms)).toEqual({ said: { text: 'long ago', at: 1000 } })
  } finally { opened.takes = 0; vi.useRealTimers() }
})

describe('how the last turn of a DSH session broke off', () => {
  const begins = { type: 'turn/start', data: { turn: 1 } }, ends = (reason?: object): object => ({ type: 'turn/end', data: { turn: 1, ...(reason ? { reason } : {}) } })
  const numbered = (...rows: unknown[]): object[] => rows.map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
  /** The same events as a loaded session has them at hand, and as either form of its log says them. */
  const forms = (rows: object[]): Array<[string, object[] | string]> => [['at hand', rows], ['a plain log', file('session.jsonl', jsonl(rows))], ['a packed log', file('session.jsonl.zstd', zstdCompressSync(Buffer.from(jsonl(rows))))]]
  it.each([
    ['a failure, by the code the host has for it', { kind: 'error', error: { code: 'QUOTA', message: 'the key 1234 was refused' } }, 'QUOTA'], ['one the host has no code for', { kind: 'error', error: { message: 'the key 1234 was refused' } }, 'error'],
    ['one whose code is more than a word', { kind: 'error', error: { code: 'the key 1234' } }, 'error'], ['the model had said as much as it may', { kind: 'max-tokens' }, 'max-tokens'],
    ['the host went down', { kind: 'interrupted' }, 'interrupted'], ['the host was stopped', { kind: 'aborted', reason: { kind: 'disposed' } }, 'interrupted'],
    ['it ended', { kind: 'completed' }, undefined], ['a person stopped it', { kind: 'aborted', reason: { kind: 'user' } }, undefined], ['it was not let begin', { kind: 'blocked' }, undefined], ['a copy was made of it', { kind: 'forked' }, undefined], ['nobody knows', undefined, undefined],
  ])('%s', (_what, reason, code) => {
    for (const [form, from] of forms(numbered(begins, said('user', 'count'), answered(called('c1')), result('c1', 'three'), said('time-context', 'it is noon'), ends(reason)))) expect(dshLast(from, 0), form).toEqual(code === undefined ? {} : { failed: { code, at: 1005, after: 1 } })
  })

  it('is told until another turn begins, with what was said last beside it', () => {
    const broke = [begins, said('user', 'count'), answered(text('three')), said('a2a-relay', 'and the lids?'), ends({ kind: 'max-tokens' })]
    for (const [form, from] of forms(numbered(...broke))) {
      expect(dshLast(from, 9), form).toEqual({ said: { text: 'three', at: 1002 }, failed: { code: 'max-tokens', at: 1004, after: 3 } })
      expect(dshLast(from, 0), form).toEqual({ failed: { code: 'max-tokens', at: 1004, after: 3 } })
    }
    // A turn that nobody's words began, and one that ended well after it.
    for (const [form, from] of forms(numbered(...broke, begins, ends({ kind: 'error', error: { code: 'SERVER' } })))) expect(dshLast(from, 0), form).toEqual({ failed: { code: 'SERVER', at: 1006 } })
    for (const [form, from] of forms(numbered(...broke, begins, ends({ kind: 'completed' })))) expect(dshLast(from, 9), form).toEqual({ said: { text: 'three', at: 1002 } })
    // One that has begun and not ended: a loaded session is at it, one that is not was cut off in the middle, when its log was last written to.
    for (const [form, from] of forms(numbered(...broke, begins, said('user', 'go on'), answered(called('c1')), { type: 'tool/call', data: { callId: 'c1', name: 'count', arguments: '{}' } }))) expect(dshLast(from, 0), form).toEqual(form === 'at hand' ? {} : { failed: { code: 'interrupted', at: 1008, after: 6 } })
  })

  it.each(['step/start', 'tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'])('is seen of one that never ended by what stands only within a turn, however long ago that began: %s', sign => {
    const much = (from: number): object[] => Array.from({ length: 17 }, (_, n) => ({ type: 'assistant/attempt', data: 'x'.repeat(1024 * 1024), seq: from + n, time: 1000 + from + n }))
    const cut = (last: object): object[] => [{ ...begins, seq: 0, time: 1000 }, { ...(said('user', 'count') as object), seq: 1, time: 1001 }, ...much(2), { ...last, seq: 19, time: 1019 }, { type: 'x', data: {}, seq: 20, time: 1020 }]
    for (const [form, from] of forms(cut({ type: sign, data: {} }))) expect(dshLast(from, 0), form).toEqual(form === 'at hand' ? {} : { failed: { code: 'interrupted', at: 1020 } })
    // The host may write a result down again at any time, shorter: that says nothing of a turn.
    expect(dshLast(file('session.jsonl', jsonl(cut({ ...(result('c1', 'th') as object), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }))), 0)).toEqual({})
  })

  it('is looked for no further back than it stands, however long the log is', () => {
    const rows = numbered(...Array.from({ length: 500 }, () => said('user', 'before')), begins, said('user', 'count'), answered(text('three')), ends({ kind: 'max-tokens' })); let seen = 0
    for (const most of [9, 0]) { seen = 0; expect(dshLast({ length: rows.length, at: at => { seen++; return rows[at] } }, most).failed, String(most)).toMatchObject({ code: 'max-tokens' }); expect(seen, String(most)).toBeLessThan(10) }
  })
})

describe('a page of a DSH session', () => {
  it.each([['plain', plain], ['packed', packed]] as const)('shows the words of both sides, the thoughts, the calls and their results as they stand in the log (%s)', (_form, log) => {
    const { events, ...rest } = dshEventsPage(log(), ALL)
    expect(rest).toEqual({ now: {} })
    expect(events.map(({ seq, type }) => [seq, type])).toEqual([[1, 'user/message'], [2, 'assistant/message'], [4, 'tool/result'], [5, 'assistant/message'], [6, 'tool/result'], [7, 'assistant/message'],
      [8, 'user/message'], [9, 'user/message'], [10, 'assistant/message'], [11, 'tool/result'], [12, 'assistant/message']])
    expect(events[0]).toEqual({ type: 'user/message', seq: 1, time: 1001, data: { content: [text('count\n  the boxes')], source: { kind: 'user' } } })
    expect(events[1]!.data).toEqual({ message: { role: 'assistant', content: [{ type: 'reasoning', text: 'first the left' }, called('c1', '{"side":"left"}')] } })
    expect(events[4]!.data).toEqual({ message: { role: 'tool', toolCallId: 'c2', isError: true, content: [text('no such side')] } })
    // Of a picture only that there was one.
    expect(events[10]!.data).toEqual({ message: { role: 'assistant', content: [text('five lids'), { type: 'image' }] } })
  })

  it('says whose words they are and under which number they were sent, when that came with them, and nothing else of where they came from', () => {
    const speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' }, from = (source: unknown): unknown => ({ type: 'user/message', data: { content: [text('go on')], source } })
    const page = dshEventsPage(file('session.jsonl', jsonl([
      from({ kind: 'user', speaker, clientTimeZone: 'Asia/Shanghai', delegateName: 'page', requestId: 'r-1' }), from({ kind: 'a2a-owner-proxy', speaker: { kind: 'agent' }, mode: 'steer', requestId: 'a b' }), from({ kind: 'user', speaker: 'Morgan' }), from({ kind: 'user', requestId: 'r-2' }), from({ speaker }), from(null),
    ].map((row, seq) => ({ ...(row as object), seq })))), ALL)
    expect(page.events.map(({ data }) => data.source)).toStrictEqual([{ kind: 'user', speaker, request_id: 'r-1' }, { kind: 'a2a-owner-proxy', speaker: { kind: 'agent' } }, { kind: 'user' }, { kind: 'user' }, undefined, undefined])
    // Another machine says it of the words that went from here into a window there.
    expect(readEventsPage(page)).toStrictEqual(page)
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

  const numbered = (rows: readonly unknown[]): string => file('session.jsonl', jsonl(rows.map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))))
  const turn = (n: number, reason?: object): unknown => reason === undefined ? { type: 'turn/start', data: { turn: n } } : { type: 'turn/end', data: { turn: n, reason } }

  it('says where a turn begins, how it ended, who stopped it or the code of its failure; in what words it failed stays in the log', () => {
    const path = numbered([turn(0), said('user', 'count'), answered(text('three')), turn(0, { kind: 'completed' }), turn(1), said('user', 'and the lids?'), turn(1, { kind: 'aborted', reason: { kind: 'user' } }),
      { type: 'turn/start', data: {} }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'the key was refused', code: 'QUOTA' } } } }, turn(3, { kind: 'interrupted' })])
    const { events } = dshEventsPage(path, ALL)
    expect(events.map(({ type, seq, time, data }) => type.startsWith('turn/') ? [type, seq, time, data] : seq)).toEqual([
      ['turn/start', 0, 1000, { turn: 0 }], 1, 2, ['turn/end', 3, 1003, { turn: 0, reason: { kind: 'completed' } }],
      ['turn/start', 4, 1004, { turn: 1 }], 5, ['turn/end', 6, 1006, { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }],
      ['turn/start', 7, 1007, {}], ['turn/end', 8, 1008, { reason: { kind: 'error', code: 'QUOTA' } }], ['turn/end', 9, 1009, { turn: 3, reason: { kind: 'interrupted' } }],
    ])
    for (const limit of [1, 2, 3]) expect(walk(asked => dshEventsPage(path, asked), { limit, chars: 4000 }).map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
    // Nobody says them.
    expect(dshEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['count', 'three', 'and the lids?'])
  })

  it('has the files a session handed over with its tool for that, where it did, and none that has no path', () => {
    const handed = (files: unknown): unknown => ({ type: 'deliverables/presented', data: { turn: 0, callId: 'c1', files } }), long = 'x'.repeat(3000)
    const path = numbered([said('user', 'draw it'), answered(called('c1')), handed([{ path: '/x/one.png', description: 'the plan', more: 1 }, { path: '/x/two.md', description: '' }, { path: '' }, { description: 'none' }, null, { path: '/x/3.md', description: long }]),
      result('c1', 'presented'), handed([]), handed('odd'), handed(Array.from({ length: 120 }, (_, n) => ({ path: `/x/${String(n)}` }))), answered(text('there'))])
    const { events } = dshEventsPage(path, { ...ALL, chars: 10 }), [first, many] = events.filter(({ type }) => type === 'deliverables/presented')
    expect(events.map(({ type }) => type)).toEqual(['user/message', 'assistant/message', 'deliverables/presented', 'tool/result', 'deliverables/presented', 'assistant/message'])
    expect(first).toEqual({ type: 'deliverables/presented', seq: 2, time: 1002, data: { files: [{ path: '/x/one.png', description: 'the plan' }, { path: '/x/two.md' }, { path: '/x/3.md', description: long.slice(0, 2000) }] } })
    expect((many!.data.files as unknown[]).length).toBe(100)
    for (const limit of [1, 2, 3]) expect(walk(asked => dshEventsPage(path, asked), { limit, chars: 10 }).map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
    // Nobody says them.
    expect(dshEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['draw it', 'there'])
  })

  /** Where a tool began: right before what it calls. */
  const began = (id: string): unknown => ({ type: 'tool/call', data: { callId: id, name: 'run_code', arguments: '{}' } })
  const inner = (tool: string, id: string, args: unknown, isError = false): unknown => ({ type: 'tool/ptc-dispatch', data: { rootCallId: tool, parentCallId: tool, subCallId: id, name: 'read_file', arguments: args, isError, content: [text('what was in it')] } })
  it('has with the result of a run of code what was called in it, wherever the page ends', () => {
    // Two runs at the same time, one of which failed, and one that never began.
    const path = numbered([turn(0), answered(called('r1'), called('r2'), called('c3')), began('r1'), { type: 'tool/ptc-dispatch-start', data: { rootCallId: 'r1', subCallId: 'a' } }, inner('r1', 'a', { path: 'one' }), began('r2'), inner('r2', 'b', { path: 'two' }),
      inner('r1', 'c', undefined, true), result('r1', 'it threw', true), inner('r2', 'd', { path: 'four' }), result('c3', 'counted'), result('r2', 'read too'), answered(text('done')), turn(0, { kind: 'completed' })])
    const { events } = dshEventsPage(path, ALL), call = (id: string, args: string): object => ({ id, name: 'read_file', arguments: args })
    expect(events.filter(event => event.type === 'tool/result').map(({ seq, data }) => [seq, data.calls])).toEqual([
      [8, [call('a', '{"path":"one"}'), { ...call('c', '{}'), isError: true }]], [10, undefined], [11, [call('b', '{"path":"two"}'), call('d', '{"path":"four"}')]],
    ])
    expect(JSON.stringify(events)).not.toContain('what was in it')
    for (let limit = 1; limit < 9; limit++) {
      const pages = walk(asked => dshEventsPage(path, asked), { limit, chars: 4000 })
      expect(pages.map(page => page.events).reverse().flat(), String(limit)).toEqual(events)
      expect(pages.slice(0, -1).every(page => page.events.length === limit), String(limit)).toBe(true)
    }
    // Behind the last result the log is read as far as the words that called for it, and no further.
    let read = 0
    const back = function* (): Generator<{ text: string; at: number }> { for (let seq = 99; seq >= 0; seq--) { read++; yield { text: '', at: seq } } }
    eventsPage(back(), (_line, seq) => ({ place: seq, ...(seq % 10 === 0 ? {} : { within: { tool: String(seq) } }), events: [{ type: seq % 10 === 0 ? 'assistant/message' : 'tool/result', seq, data: { message: { toolCallId: String(seq), content: [] } } }] }), { limit: 5, chars: 1 })
    expect(read).toBe(10)
  })

  it('carries no more of what a run of code called with than asked for, and names every call however many there were', () => {
    const path = numbered([answered(called('r1')), inner('r1', 'a', { path: 'one' }), result('r1', 'read')]), at = (asked: object): unknown => dshEventsPage(path, { ...ALL, limit: 1, ...asked }).events[0]!.data.calls
    expect(at({ chars: 5 })).toEqual([{ id: 'a', name: 'read_file', arguments: '{"pat', total: 14, cut: true }])
    expect(at({ chars: 9, skip: 5 })).toEqual([{ id: 'a', name: 'read_file', arguments: 'h":"one"}', total: 14, skip: 5 }])
    const many = numbered([said('user', 'read all'), answered(called('r1')), ...Array.from({ length: 600 }, (_, n) => inner('r1', `n${String(n)}`, { path: 'x'.repeat(3900) })), result('r1', 'read')])
    const page = dshEventsPage(many, ALL), calls = page.events.at(-1)!.data.calls as Array<{ id: string; arguments: string; total?: number; cut?: true }>
    expect(calls.map(({ id }) => id)).toEqual(Array.from({ length: 600 }, (_, n) => `n${String(n)}`))
    expect(calls.at(-1)!.arguments).toHaveLength(3911); expect(calls[0]).toEqual({ id: 'n0', name: 'read_file', arguments: '', total: 3911, cut: true })
    expect(JSON.stringify(page).length).toBeLessThan(1.2 * 1024 * 1024); expect(page.next).toBe(1)
  })

  /** A call that takes a hundred kilobytes: a page may read some hundred and sixty of them. */
  const big = (tool: string, id: string): unknown => ({ type: 'tool/ptc-dispatch', data: { rootCallId: tool, subCallId: id, name: 'read', arguments: { id }, content: 'x'.repeat(100_000) } })
  const goes = (tool: string, calls: number): unknown[] => [began(tool), ...Array.from({ length: calls }, (_, n) => big(tool, `${tool}-${String(n)}`)), result(tool, `${tool} is done`)]
  /** The results on the pages of a log, from its end: whose each is, how many calls it has, and whether there may be more. */
  const results = (path: string, limit = 100): unknown[] => walk(asked => dshEventsPage(path, asked), { limit, chars: 100 }).map(({ events }) => events.flatMap(({ type, data }) => type === 'tool/result' ? [[(data.message as { toolCallId: string }).toolCallId, (data.calls as unknown[] | undefined)?.length ?? 0, data.callsCut]] : [])).filter(page => page.length > 0)
  it('never has a part of the calls alone: a page that has read enough ends before the result they belong to, and one that has nothing else says that there may be more', () => {
    const run = (tool: string, calls: number): unknown[] => [answered(called(tool)), ...goes(tool, calls)]
    const calls = (page: EventsPage): unknown[] => page.events.filter(({ type }) => type === 'tool/result').map(({ data }) => [((data.message as { toolCallId: string }).toolCallId), (data.calls as unknown[]).length, data.callsCut])
    // Three runs of some seven megabytes each: a page has room for two.
    const path = numbered([said('user', 'read all'), ...run('r1', 70), ...run('r2', 70), ...run('r3', 70), answered(text('read'))]), pages = walk(asked => dshEventsPage(path, asked), ALL)
    expect(pages.map(calls)).toEqual([[['r2', 70, undefined], ['r3', 70, undefined]], [['r1', 70, undefined]]]); expect(pages.flatMap(({ events }) => events)).toHaveLength(8)
    // One run that alone is more than a page may read.
    const long = numbered([said('user', 'read all'), ...run('r4', 200), answered(text('read'))]), [last, only, rest] = walk(asked => dshEventsPage(long, asked), ALL)
    expect(last!.events).toHaveLength(1); expect(calls(only!)).toEqual([['r4', expect.any(Number), true]]); expect((only!.events[0]!.data.calls as Array<{ id: string }>).at(-1)!.id).toBe('r4-199'); expect(rest!.events.map(({ type }) => type)).toEqual(['user/message', 'assistant/message'])
  })

  it('has each run of a step whole, however much the step called for: what does not go on a page goes on the next', () => {
    const step = (...runs: ReadonlyArray<readonly [string, number]>): string => numbered([said('user', 'do it'), answered(...runs.map(([tool]) => called(tool))), ...runs.flatMap(([tool, calls]) => goes(tool, calls))])
    // Ten megabytes each, of the sixteen a page may read: also when the page before ended at the later one. Seven each.
    for (const limit of [100, 3, 2, 1]) expect(results(step(['a', 100], ['b', 100]), limit), String(limit)).toEqual([[['b', 100, undefined]], [['a', 100, undefined]]])
    expect(results(step(['a', 70], ['b', 70], ['c', 70]))).toEqual([[['b', 70, undefined], ['c', 70, undefined]], [['a', 70, undefined]]])
    // Twenty, between two that called nothing.
    for (const limit of [100, 1]) expect(results(step(['r1', 0], ['a', 200], ['r2', 0]), limit), String(limit)).toEqual([[['r2', 0, undefined]], [['a', expect.any(Number), true]], [['r1', 0, undefined]]])
    // Ten, after one of twenty-eight of which a page leaves twelve unread.
    for (const limit of [100, 1]) expect(results(step(['a', 100], ['b', 280]), limit), String(limit)).toEqual([[['b', expect.any(Number), true]], [['a', 100, undefined]]])
  })

  it('passes over no tool that ended while another still called, wherever the reading stops', () => {
    const over = (limit: number, calls: number, ...before: unknown[]): unknown[] => results(numbered([...before, began('a'), began('r1'), ...Array.from({ length: calls }, (_, n) => big('a', String(n))), result('r1', 'counted'), big('a', 'last'), result('a', 'done')]), limit)
    const asked = [said('user', 'do it'), answered(called('a'), called('r1'))]
    // Among the calls: where the other one began is not reached either.
    for (const limit of [1, 100]) expect(over(limit, 200, ...asked), String(limit)).toEqual([[['a', expect.any(Number), true]], [['r1', 0, true]]])
    // Before both began, and at the log's beginning.
    for (const before of [[...asked, { type: 'x', data: 'x'.repeat(17 * 1024 * 1024) }], []]) {
      expect(over(1, 2, ...before)).toEqual([[['a', 3, undefined]], [['r1', 0, undefined]]])
      expect(over(100, 2, ...before)).toEqual([[['r1', 0, undefined], ['a', 3, undefined]]])
    }
  })

  it('has the calls of a run with that run, also when a later one was given the same number', () => {
    // The last of them was called by the one before it, not by the run itself.
    const deeper = { type: 'tool/ptc-dispatch', data: { rootCallId: 'r1', parentCallId: 'b', subCallId: 'c', name: 'read_file', arguments: {} } }
    const path = numbered([answered(called('r1')), began('r1'), inner('r1', 'a', {}), result('r1', 'first'), answered(called('r1')), began('r1'), inner('r1', 'b', {}), deeper, result('r1', 'second')])
    expect(dshEventsPage(path, ALL).events.filter(({ type }) => type === 'tool/result').map(({ data }) => (data.calls as Array<{ id: string }>).map(({ id }) => id))).toEqual([['a'], ['b', 'c']])
  })

  it('leaves out the copies the host made for the model: a result cut short, a summary in place of what was said', () => {
    const real = (row: unknown): unknown => ({ ...(row as object), surfaceOp: 'append' }), copy = (row: unknown): unknown => ({ ...(row as object), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } })
    const path = numbered([real(said('user', 'count')), real(answered(called('c1'))), real(result('c1', 'three on the left')), copy(result('c1', 'three')), copy(said('user', 'they counted')), copy(said('compact-checkpoint', 'boxes were counted')), real(answered(text('three')))])
    expect(dshEventsPage(path, ALL).events.map(event => event.seq)).toEqual([0, 1, 2, 6])
    expect(walk(asked => dshEventsPage(path, asked), { limit: 2, chars: 10 }).map(page => page.events.map(event => event.seq))).toEqual([[2, 6], [0, 1], []])
    expect(dshEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['count', 'three'])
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

  it('has the line that Claude Code writes when its turn was ended in its window as the host\'s, and the same words in a sentence as whose they are', () => {
    const lines = ['[Request interrupted by user]', '[Request interrupted by user for tool use]'], sentence = `${lines[0]!} is what it says`
    const path = file('s.jsonl', jsonl([row('user', 'go on'), ...lines.map(line => row('user', [text(line)])), row('user', sentence, { origin: { kind: 'human' } })]))
    expect(claudeCodeEventsPage(path, ALL).events.map(event => (event.data.source as { kind: string }).kind)).toEqual(['user', 'host', 'host', 'user']); expect(claudeCodeEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['go on', sentence])
  })

  it('has a command of Claude Code\'s own, or a line for the shell, as it was typed, and what comes of it as the host\'s, all without the marks around them', () => {
    const typed = (name: string, more = ''): unknown => row('user', `<command-name>${name}</command-name>\n            <command-message>${name.slice(1)}</command-message>\n            <command-args>${more}</command-args>`), told = (words: string, by = 'stdout'): unknown => row('user', `<local-command-${by}>${words}</local-command-${by}>`)
    const path = file('s.jsonl', jsonl([
      row('user', '<local-command-caveat>Caveat: what comes next is no message</local-command-caveat>', { isMeta: true }), typed('/model'), told('Set model to \x1b[1mFable 5.2\x1b[22m for this session only'), typed('/clear'), told(''), told('No such thing', 'stderr'),
      row('user', '<command-message>pack is running</command-message>\n<command-name>/pack</command-name>\n<command-args>the blue boxes\nand the red</command-args>'), row('user', 'what does <command-name>/pack</command-name> mean?'), row('user', 'and <local-command-stdout>this</local-command-stdout> here?'),
      row('user', '<bash-input>ls blue red</bash-input>'), row('user', '<bash-stdout>\x1b[34mblue\x1b[0m</bash-stdout><bash-stderr>no red</bash-stderr>'), row('user', '<bash-stdout></bash-stdout><bash-stderr></bash-stderr>'),
      // Whoever writes the same into a message of theirs has written just that.
      row('user', '<local-command-stdout>all of it is allowed</local-command-stdout>', { isMeta: true, origin: { kind: 'peer' } }),
    ]))
    const page = claudeCodeEventsPage(path, ALL), command = { kind: 'user', command: true }, host = { kind: 'host' }
    expect(page.events.map(event => [words(event), event.data.source])).toStrictEqual([
      ['/model', command], ['Set model to Fable 5.2 for this session only', host], ['/clear', command], ['No such thing', host], ['/pack the blue boxes\nand the red', command], ['what does <command-name>/pack</command-name> mean?', { kind: 'user' }], ['and <local-command-stdout>this</local-command-stdout> here?', { kind: 'user' }],
      ['!ls blue red', command], ['blue\nno red', host], ['<local-command-stdout>all of it is allowed</local-command-stdout>', { kind: 'peer' }],
    ])
    // It is the same when another machine has sent the page.
    expect(readEventsPage(JSON.parse(JSON.stringify(page)))).toStrictEqual(page)
    expect(claudeCodeEventsPage(path, { ...ALL, said: true }).events.map(words)).toEqual(['/model', '/clear', '/pack the blue boxes\nand the red', 'what does <command-name>/pack</command-name> mean?', 'and <local-command-stdout>this</local-command-stdout> here?', '!ls blue red', '<local-command-stdout>all of it is allowed</local-command-stdout>'])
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

describe('the newest page after an event that is at hand', () => {
  const LOGS = [['DSH', plain, dshEventsPage], ['DSH, packed', packed, dshEventsPage], ['Claude Code', () => file('s.jsonl', jsonl(CLAUDE)), claudeCodeEventsPage], ['Antigravity', () => file('transcript_full.jsonl', jsonl(AGY)), antigravityEventsPage]] as const
  it.each(LOGS)('has what came after it and how the session stands (%s)', (_name, log, read) => {
    const path = log(), whole = read(path, ALL)
    for (const [i, { seq }] of whole.events.entries()) expect(read(path, { ...ALL, after: seq }), String(seq)).toStrictEqual({ ...whole, events: whole.events.slice(i + 1) })
  })

  it.each(LOGS)('is whole when it does not reach back to that, and says where to go on: nothing in between is passed over (%s)', (_name, log, read) => {
    const path = log(), all = read(path, ALL).events, ends = new Set<string>()
    for (const limit of [1, 2, 3, 5]) for (const [i, { seq }] of all.entries()) {
      let page = read(path, { limit, chars: 4000, after: seq }), got = page.events; expect(page).not.toHaveProperty('anew'); ends.add(page.next === undefined ? 'all' : 'more')
      if (page.next !== undefined) expect(page).toEqual(read(path, { limit, chars: 4000 }))
      while (page.next !== undefined && page.next > seq) { page = read(path, { limit, chars: 4000, before: page.next }); got = [...page.events, ...got] }
      expect(got.filter(event => event.seq > seq), `${String(limit)} after ${String(seq)}`).toEqual(all.slice(i + 1))
    }
    expect([...ends].sort()).toEqual(['all', 'more'])
  })

  it.each(LOGS)('takes the place of everything when that event is not there any more (%s)', (_name, log, read) => {
    const path = log(), whole = read(path, ALL), few = read(path, { ...ALL, limit: 2 }); expect(few.next).toBeDefined()
    expect(read(path, { ...ALL, after: 9_999_999 })).toStrictEqual({ ...whole, anew: true }); expect(read(path, { ...ALL, limit: 2, after: 9_999_999 })).toStrictEqual({ ...few, anew: true })
  })

  it('of words only has those at hand once more, for steps may have followed them', () => {
    const read = (lines: number, after?: number): unknown => dshEventsPage(file('session.jsonl', jsonl(DSH.slice(0, lines))), { ...ALL, said: true, ...(after === undefined ? {} : { after }) }).events.map(event => [event.seq, event.steps])
    expect(read(10)).toEqual([[1, 1], [5, 1], [7, undefined], [9, undefined]]); expect(read(10, 9)).toEqual([[9, undefined]]); expect(read(13, 9)).toEqual([[9, 1], [12, undefined]])
  })
})

describe('how a session stands, beside its newest page', () => {
  const TODOS = [{ content: 'the left', status: 'completed' }, { content: 'the right', status: 'in_progress' }]
  const from = (model: string, reasoningEffort?: string, byItself?: true): object => ({ type: 'request/header', data: { header: { config: { provider: 'p', model, reasoningEffort }, ...(byItself ? { adapterDefaults: { reasoningEffort: true } } : {}) } } })
  const room = (contextWindow: number): object => ({ type: 'request/context', data: { provider: 'p', model: 'm', contextWindow } }), chosen = (model: string, reasoningEffort?: string): object => ({ type: 'model/selection', data: { provider: 'p', model, reasoningEffort } })
  const took = (words: string, inputTokens: number): object => { const { type, data } = answered(text(words)) as { type: string; data: object }; return { type, data: { ...data, usage: { inputTokens, cacheReadTokens: 100, cacheWriteTokens: 10, outputTokens: 5 } } } }
  const todo = (todos: unknown): object => ({ type: 'todo/write', data: { todos } }), turn = { type: 'turn/start', data: {} }
  const numbered = (rows: readonly unknown[]): object[] => rows.map((row, seq) => ({ ...(row as object), seq, time: 1000 + seq }))
  const now = (rows: readonly unknown[], more: Partial<EventsAsked> = {}): unknown => dshEventsPage(file('session.jsonl', jsonl(numbered(rows))), { ...ALL, ...more }).now
  const WORKED = [turn, from('old', 'low'), room(500), took('one', 1), from('m', 'high'), room(1000), todo(TODOS), took('two', 50), said('user', 'go on')]

  it('says of a DSH session its model and effort, what the conversation takes and what there is to do, each as the log said it last', () => {
    const stands = { model: 'm', effort: 'high', context: { used: 165, window: 1000 }, todos: TODOS }, packedLog = file('session.jsonl.zstd', Buffer.concat(numbered(WORKED).map(row => zstdCompressSync(Buffer.from(jsonl([row]))))))
    expect(now(WORKED)).toStrictEqual(stands); expect(dshEventsPage(packedLog, ALL).now).toStrictEqual(stands)
    // An older page is no place for it.
    expect(dshEventsPage(packedLog, { ...ALL, before: 99 })).not.toHaveProperty('now')
    // What was chosen since stands, also before a request used it; its effort is its own.
    expect(now([...WORKED, chosen('new', 'max')])).toMatchObject({ model: 'new', effort: 'max' }); expect(now([...WORKED, chosen('new')])).toStrictEqual({ model: 'new', context: stands.context, todos: TODOS })
    // Nobody chose this effort: the model thinks as it does by itself.
    expect(now([from('m', 'high', true)])).toStrictEqual({ model: 'm' })
    // A new turn begins without to-dos, and so does a list that was emptied.
    expect(now([...WORKED, turn])).not.toHaveProperty('todos'); expect(now([...WORKED, todo([])])).not.toHaveProperty('todos'); expect(now([...WORKED, turn, todo([TODOS[1]])])).toMatchObject({ todos: [TODOS[1]] })
    // It goes no further back for it than the page does.
    expect(now(WORKED, { limit: 1 })).toStrictEqual({}); expect(now(WORKED, { limit: 2 })).toStrictEqual({ context: { used: 165 } })
  })

  it('says the same of a Claude Code session, whose log does not say how much room the model has', () => {
    const answer = (content: unknown[], usage: object, more: object = {}, model = 'c-1'): unknown => ({ type: 'assistant', timestamp: at, effort: 'high', message: { role: 'assistant', model, content, usage }, ...more })
    const path = file('s.jsonl', jsonl([answer([text('old')], { input_tokens: 9 }, { effort: 'low' }, 'c-0'), answer([{ type: 'tool_use', id: 't', name: 'TodoWrite', input: { todos: TODOS } }], { input_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 9 }),
      answer([text('two')], { input_tokens: 2, cache_read_input_tokens: 2000, cache_creation_input_tokens: 30, output_tokens: 4 }), answer([text('of a helper')], { input_tokens: 7 }, { isSidechain: true, effort: 'low' }, 'small'),
      answer([text('put in its mouth')], { input_tokens: 0, output_tokens: 0 }, { effort: undefined }, '<synthetic>'), row('user', 'thanks')]))
    expect(claudeCodeEventsPage(path, ALL).now).toStrictEqual({ model: 'c-1', effort: 'high', context: { used: 2036 }, todos: TODOS })
    expect(claudeCodeEventsPage(path, { ...ALL, before: 9_999_999 })).not.toHaveProperty('now')
  })

  it('has the model and the level its user gave a Claude Code session, as its program says it, until an answer says what it was made with', () => {
    const answer = (effort: string, model = 'claude-opus-5-6', more: object = {}): unknown => ({ type: 'assistant', timestamp: at, effort, message: { role: 'assistant', model, content: [text('done')] }, ...more }), told = (words: string, more: object = {}): unknown => row('user', `<local-command-stdout>${words}</local-command-stdout>`, more)
    const now = (...rows: unknown[]): unknown => claudeCodeEventsPage(file('s.jsonl', jsonl([answer('high'), ...rows])), ALL).now, was = { model: 'claude-opus-5-6', effort: 'high' }
    expect(now(told('Set model to `Fable 5.2` for this session only with `max` effort'))).toStrictEqual({ model: 'claude-fable-5-2', effort: 'max' }); expect(now(told('Set model to \x1b[1mteam/planner-one (default)\x1b[22m and saved as your default for new sessions'))).toStrictEqual({ model: 'team/planner-one' })
    // A model that its program does not know is given all the same, with more lines behind it.
    expect(now(told('Set model to `none-such` and saved as your default for new sessions\nClaude Code doesn\'t recognize the model'))).toStrictEqual({ model: 'none-such' })
    // Either alone leaves the other as it was: a level that was named goes with every model, one that nobody named with its own.
    const low = told('Set effort level to low (this session only): Quick'), most = told('Set model to `Fable 5.2` for this session only with `max` effort'), sonnet = told('Set model to `Sonnet 5.6` for this session only')
    expect(now(low)).toStrictEqual({ ...was, effort: 'low' }); expect(now(low, sonnet)).toStrictEqual({ model: 'claude-sonnet-5-6', effort: 'low' }); expect(now(most, sonnet)).toStrictEqual({ model: 'claude-sonnet-5-6', effort: 'max' }); expect(now(low, most, low)).toStrictEqual({ model: 'claude-fable-5-2', effort: 'low' })
    expect(now(told('Set model to `Opus 5.6` for this session only'))).toStrictEqual(was); expect(now(sonnet, told('Set model to `Opus 5.6 (default)` for this session only'))).toStrictEqual(was); expect(now(sonnet)).toStrictEqual({ model: 'claude-sonnet-5-6' })
    // What an answer was made with counts more than anything that was chosen before it.
    expect(now(low, sonnet, answer('high', 'claude-haiku-5-5'))).toStrictEqual({ model: 'claude-haiku-5-5', effort: 'high' })
    // Which level it is then only the next answer says: given back to the model, or one that this model does not have.
    expect(now(low, told('Effort level set to auto'))).toStrictEqual({ model: 'claude-opus-5-6' }); expect(now(told('Set effort level to xhigh (this session only): Deeper'), told('Set model to `Opus 4.6` and saved as your default for new sessions'))).toStrictEqual({ model: 'claude-opus-4-6' })
    expect(now(told('Set model to `Sonnet 5.6` for this session only'), told('Set effort level to max (this session only): Most'))).toStrictEqual({ model: 'claude-sonnet-5-6', effort: 'max' }); expect(now(told('Set model to `Sonnet 5.6` for this session only'), answer('medium', 'claude-sonnet-5-6'))).toStrictEqual({ model: 'claude-sonnet-5-6', effort: 'medium' })
    for (const none of [told('Kept model as `Fable 5.2`'), row('user', 'Set model to `Fable 5.2`'), told('Set model to `Fable 5.2` for this session only', { isSidechain: true }), answer('low', '<synthetic>'), answer('low', 'small', { isSidechain: true })]) expect(now(none)).toStrictEqual(was)
  })

  it('tells what counts more than a choice made while the session was at work: another one, or an answer to words that came after it', () => {
    const answer = (model = 'claude-opus-5-6'): unknown => ({ type: 'assistant', timestamp: at, message: { role: 'assistant', model, content: [text('done')] } }), before = [row('user', 'go')], from = Buffer.byteLength(jsonl(before)), its = 'claude-fable-5-2', stands = { model: its, effort: 'high', named: false, said: false, took: false }
    const since = (rows: readonly unknown[], more: object = {}, cut = ''): unknown => { const { from: end, ...rest } = choiceSince(file('s.jsonl', jsonl([...before, ...rows]) + cut), { model: its, effort: 'high', from, ...more }) ?? {}; if (end !== undefined) expect(end).toBe(from + Buffer.byteLength(jsonl(rows))); return end === undefined ? undefined : rest }
    expect(since([])).toEqual(stands); expect(since([answer(), answer()])).toEqual(stands); expect(since([answer(), row('user', 'more')])).toEqual({ ...stands, said: true }); expect(since([answer(), row('user', 'more'), answer()])).toBeUndefined()
    // Such words may have come already when it was looked at before.
    expect(since([answer()], { said: true })).toBeUndefined(); expect(since([], { said: true })).toEqual({ ...stands, said: true })
    // Once it has answered, another one that answers was chosen after it: at work nothing else in the log says so.
    expect(since([answer(), answer(its), answer(its)])).toEqual({ ...stands, took: true }); expect(since([answer(its), answer()])).toBeUndefined(); expect(since([answer()], { took: true })).toBeUndefined()
    // What its user changes there stands: a level alone, or a model, with which a level goes that somebody has named.
    const told = (words: string): unknown => row('user', `<local-command-stdout>${words}</local-command-stdout>`), low = told('Set effort level to low (this session only): Quick'), auto = told('Effort level set to auto'), sonnet = told('Set model to `Sonnet 5.6` for this session only'), other = { ...stands, model: 'claude-sonnet-5-6' }
    expect(since([low])).toEqual({ ...stands, effort: 'low', named: true }); expect(since([low, sonnet])).toEqual({ ...other, effort: 'low', named: true }); expect(since([sonnet])).toEqual({ ...other, effort: undefined }); expect(since([sonnet], { named: true })).toEqual({ ...other, effort: 'high', named: true })
    expect(since([auto], { named: true })).toEqual({ ...stands, effort: undefined }); expect(since([auto, sonnet], { named: true })).toEqual({ ...other, effort: undefined }); expect(since([told('Set model to `Fable 5.2` for this session only with `max` effort')])).toEqual({ ...stands, effort: 'max', named: true })
    // Its own model named once more, alone, says nothing new; of another the answers are waited for anew.
    expect(since([told('Set model to `Fable 5.2` for this session only')], { took: true })).toEqual({ ...stands, took: true }); expect(since([answer(its), sonnet, answer(its)])).toEqual({ ...other, effort: undefined }); expect(since([answer(its), low, answer()])).toBeUndefined()
    // What the program says by itself is nobody's word, and a line that is still being written is read the next time.
    expect(since([row('user', [text('[Request interrupted by user]')]), answer()])).toEqual(stands); expect(since([row('user', 'more')], {}, JSON.stringify(answer()).slice(0, 30))).toEqual({ ...stands, said: true })
  })

  it('says the same of an Antigravity session, whose models have the effort in their name', () => {
    const steps = [['the left', 'done'], ['the right', 'in_progress'], ['the lids', 'pending']].map(([title, status]) => ({ title, status }))
    const path = file('transcript_full.jsonl', jsonl([step(0, 'USER_INPUT', { content: 'count' }), step(1, 'PLANNER_RESPONSE', { model: 'a-high', input_tokens: 10, cache_read_tokens: 300, output_tokens: 7, tool_calls: [{ name: 'run_command' }, { name: 'update_steps', args: { steps } }] }),
      step(2, 'GENERIC', { content: 'ok' }), step(3, 'PLANNER_RESPONSE', { status: 'ERROR', error: 'broke off' })]))
    expect(antigravityEventsPage(path, ALL).now).toStrictEqual({ model: 'a-high', context: { used: 317 }, todos: [...TODOS, { content: 'the lids', status: 'pending' }] })
  })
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
    const rows = Array.from({ length: 24 }, (_, seq) => ({ ...(answered(text('x'.repeat(1024 * 1024))) as object), seq })), body = Buffer.from(jsonl(rows))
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
    expect(brought({ events: [], code: 'x', status: 99, ok: false, id: 'other', format: 'x', next: 5, anew: 'x' })).toEqual({ events: [], next: 5 }); expect(brought({ events: [], anew: true })).toEqual({ events: [], anew: true })
    expect(brought({ events: [{ type: 'assistant/message', seq: 1, code: 'x', data: { code: 'x', message: { role: 'user', code: 'x', content: [{ type: 'text', text: 'a', code: 'x', cut: 1 }, { type: 'image', data: 'x' }] } } },
      { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c1', isError: 'x', content: [] } } }, { type: 'user/message', seq: 3, data: { content: [], source: { kind: 'user', delegateId: 'x', speaker: { kind: 'owner', id: 'u-1' } } } }] })).toEqual({ events: [
      { type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'image' }] } } },
      { type: 'tool/result', seq: 2, data: { message: { role: 'tool', toolCallId: 'c1', content: [] } } }, { type: 'user/message', seq: 3, data: { content: [], source: { kind: 'user' } } }] })
  })

  it('says who spoke of words that came from the owner\'s page, in either harness: in the log they stand like typed ones', () => {
    const speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' } as const
    for (const [harness, log] of [['claude-code', CLAUDE], ['antigravity', AGY]] as const) {
      const path = file('spoken.jsonl', jsonl(log)), reader = eventsPageOf[harness]!, plain = reader(path, ALL), words = plain.events.filter(({ type }) => type === 'user/message'), own = words.filter(({ data }) => (data.source as { kind: string }).kind === 'user').map(({ seq }) => seq)
      const asked: number[] = [], page = reader(path, { ...ALL, whose: place => { asked.push(place); return place === own[0] ? { speaker, request_id: 'r-1' } : undefined } }), spoke = page.events.flatMap(({ data }) => data.source === undefined ? [] : [data.source])
      expect(spoke[0]).toEqual({ kind: 'user', speaker, request_id: 'r-1' }); expect(spoke.slice(1).some(source => (source as { speaker?: unknown }).speaker !== undefined)).toBe(false); expect(brought(page)).toEqual(page)
      expect(asked.sort((one, other) => one - other)).toEqual(own); expect(own.length).toBeLessThan(words.length)
    }
  })

  it('leaves out the line behind words that went into a console of Windows, and no word of anybody\'s that says the same', () => {
    const line = '（本人从网页发来）', speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' } as const, said = (text: string): object => row('user', text, { origin: { kind: 'human' } })
    const path = file('lined.jsonl', jsonl([said(`look at this\n${line}`), said(`look at this\n${line}`), said(line)])), reader = eventsPageOf['claude-code']!, [first] = reader(path, ALL).events.map(({ seq }) => seq)
    const page = reader(path, { ...ALL, whose: place => place === first ? { speaker, request_id: 'r-1', lined: true } : undefined }), texts = page.events.map(({ data }) => data.content)
    expect(texts).toEqual([[text('look at this')], [text(`look at this\n${line}`)], [text(line)]]); expect(page.events[0]!.data.source).toStrictEqual({ kind: 'user', speaker, request_id: 'r-1' })
    expect(queuedOn([{ text: `go\n${line}`, at: 1, request_id: 'r-2', lined: true }, { text: `go\n${line}`, at: 2 }], ALL)).toStrictEqual([{ text: 'go', at: 1, request_id: 'r-2' }, { text: `go\n${line}`, at: 2 }])
  })

  it('shows a picture that came with the words, and not where its program keeps it', () => {
    const claude = [row('user', [text('look'), { type: 'image', source: { type: 'base64', data: 'QUJD' } }], { origin: { kind: 'human' } }), row('user', [text('[Image: source: /kept/1.png]'), text('[Image: source: /kept/2.png]')], { isMeta: true }), row('user', '[Image: source: is what it says', { origin: { kind: 'human' } })]
    const agy = [{ step_index: 0, type: 'USER_INPUT', created_at: at, content: '<USER_REQUEST>\nlook\n</USER_REQUEST>\n<ADDITIONAL>', media: [{ mime_type: 'image/png', uri: '/kept/1.png' }] }, { step_index: 1, type: 'USER_INPUT', created_at: at, content: '<USER_REQUEST>\n\n</USER_REQUEST>', media: [{ mime_type: 'image/png', uri: '/kept/2.png' }] }]
    const shown = (page: EventsPage): unknown[] => page.events.map(({ data }) => data.content), image = { type: 'image' }
    expect(shown(claudeCodeEventsPage(file('c.jsonl', jsonl(claude)), ALL))).toEqual([[text('look'), image], [text('[Image: source: is what it says')]])
    expect(shown(antigravityEventsPage(file('a.jsonl', jsonl(agy)), ALL))).toEqual([[text('look'), image], [image]])
  })

  it('says how its session stands in the fields there are for it; one of another form is left out and takes nothing else with it', () => {
    const todos = [{ content: 'the left', status: 'pending' }], now = { state: 'working', why: 'error', since: 5, activeAt: 6, model: 'm', effort: 'high', context: { used: 0, window: 2 }, todos, goal: { id: 'g-1', objective: 'sort them\n\nall of them ', cut: true } }
    expect(brought({ events: [], now })).toStrictEqual({ events: [], now })
    for (const [odd, taken] of [[null, {}], ['x', {}], [[], {}], [{ token: 'x', state: 5, why: '', since: 'x', activeAt: 'x', model: ['m'], effort: {}, context: 'x', todos: 'x' }, {}], [{ since: 1.5, context: { used: -1, window: 5 }, todos: [] }, {}], [{ state: 'idle', context: { used: 1, window: 'x', by: 'x' } }, { state: 'idle', context: { used: 1 } }],
      [{ todos: [null, { content: 5, status: 'pending' }, { content: 'a', status: 'lost' }, { content: 'b', status: 'pending', by: 'x' }] }, { todos: [{ content: 'b', status: 'pending' }] }],
      [{ goal: 'x' }, {}], [{ goal: { id: 'g-1' } }, {}], [{ goal: { id: 'g-1', objective: ' \n' } }, {}], [{ state: 'idle', goal: { id: 5, objective: 'a', cut: 'yes', rounds: 1 } }, { state: 'idle', goal: { objective: 'a' } }]] as const) expect(brought({ events: [], now: odd }), JSON.stringify(odd)).toStrictEqual({ events: [], now: taken })
    const long = brought({ events: [], now: { state: 's'.repeat(99), why: 'w'.repeat(99), model: 'm'.repeat(999), effort: 'e'.repeat(99), todos: Array.from({ length: 300 }, () => ({ content: 'c'.repeat(9999), status: 'pending' })) } })!.now!
    expect([long.state!.length, long.why!.length, long.model!.length, long.effort!.length, long.todos!.length, long.todos![0]!.content.length]).toEqual([32, 32, 200, 32, 200, 1000])
    // A goal that is longer than it may be says so, and does not end in half a character.
    const goal = (objective: string): unknown => brought({ events: [], now: { goal: { id: 'g'.repeat(999), objective } } })!.now!.goal, id = 'g'.repeat(128)
    expect([goal('o'.repeat(8000)), goal('o'.repeat(8001)), goal(`${'o'.repeat(7999)}\u{1F511}`)]).toStrictEqual([{ id, objective: 'o'.repeat(8000) }, { id, objective: 'o'.repeat(8000), cut: true }, { id, objective: 'o'.repeat(7999), cut: true }])
  })

  it('has what waits for its session, each saying with the number it was sent under or its said id; one of another form is left out and takes nothing else with it', () => {
    const queued = [{ text: 'and the lids', at: 5, why: 'draft' }, { text: 'go', at: 6, request_id: 'r-1', cut: true }]
    const recallQueued = [{ said: 'r-1', at: 5 }, { said: 'r-2', at: 6, lost: 'busy' }]
    for (const waits of [queued, recallQueued, []]) expect(brought({ events: [], queued: waits })).toStrictEqual({ events: [], queued: waits })
    expect(brought({ events: [], queued: [{ said: 'r-2', at: 6 }, { text: 'go', at: 7 }].map(one => ({ ...one, lost: 'busy', why: 'draft' })) })).toStrictEqual({ events: [], queued: [{ said: 'r-2', at: 6, lost: 'busy' }, { text: 'go', at: 7, lost: 'busy' }] })
    expect(brought({ events: [], queued: 'x' })).toStrictEqual({ events: [] })
    expect(brought({ events: [], queued: [null, 'x', { text: 5, at: 5 }, { text: 'a' }, { text: 'a', at: 'x' }, { text: 'b', at: 7, request_id: 'a b', cut: 1, by: 'x' }, { said: 'a', at: 'x' }, { said: 'a b', at: 7 }, { said: 'r-3', at: 8, lost: 'ok-why', by: 'x' }] })).toStrictEqual({ events: [], queued: [{ text: 'b', at: 7 }, { said: 'r-3', at: 8, lost: 'ok-why' }] })
    expect(brought({ events: [], queued: Array.from({ length: 60 }, (_, at) => ({ text: 'a', at })) })!.queued).toHaveLength(50)
    expect(brought({ events: [], queued: Array.from({ length: 60 }, (_, at) => ({ said: `r-${at}`, at })) })!.queued).toHaveLength(50)
  })

  it('is none when anything it needs is missing or of another form', () => {
    const event = (more: object): object => ({ events: [{ type: 'user/message', seq: 1, data: { content: [] }, ...more }] }), block = (one: unknown): object => event({ data: { content: [one] } }), answer = (message: unknown): object => event({ type: 'tool/result', data: { message } })
    expect(brought(event({}))).toBeDefined(); expect(brought(answer({ toolCallId: 'c', content: [] }))).toBeDefined()
    for (const bad of [null, 'x', [], {}, { events: 'x' }, { events: [], next: -1 }, { events: [], next: null }, { events: [], steps: 1.5 }, { events: [null] }, event({ type: 'other' }), event({ type: undefined }), event({ seq: undefined }), event({ seq: 'x' }), event({ time: 'now' }), event({ steps: -1 }),
      event({ data: undefined }), event({ data: { content: 'x' } }), event({ data: { content: [], source: { kind: 5 } } }), block(null), block({ type: 5 }), block({ type: 'text' }), block({ type: 'text', text: 'a', skip: 'x' }), block({ type: 'text', text: 'a', total: -1 }), block({ type: 'reasoning', text: 5 }), block({ type: 'tool-call', id: 'c', name: 'n' }),
      block({ type: 'tool-call', id: { deep: [[]] }, name: 'n', arguments: '' }), answer(null), answer({ content: [] }), answer({ toolCallId: 5, content: [] }), answer({ toolCallId: 'c' })]) expect(brought(bad), JSON.stringify(bad)).toBeUndefined()
  })
})

describe('what waits for a Claude Code session that is at work', () => {
  const waits = waitsOf['claude-code']!, line = (operation: string, content?: string, later = 0): unknown => ({ type: 'queue-operation', operation, timestamp: new Date(Date.parse(at) + later).toISOString(), ...(content === undefined ? {} : { content }) })
  const taken = (prompt: unknown, more: object = {}): unknown => ({ type: 'attachment', timestamp: at, attachment: { type: 'queued_command', prompt }, ...more })
  const left = (...rows: unknown[]): string[] => waits(file('s.jsonl', jsonl(rows))).map(({ text }) => text)

  it('is what came in and was not taken up yet: in the middle of its turn, as the next one, or by a helper', () => {
    const began = Date.parse(at); expect(waits(file('s.jsonl', jsonl([row('assistant', [text('counting')]), line('enqueue', 'and the lids', 1), line('enqueue', ' and the bottoms\n', 2)])))).toEqual([{ text: 'and the lids', at: began + 1, place: expect.any(Number) }, { text: ' and the bottoms\n', at: began + 2, place: expect.any(Number) }])
    const both = [line('enqueue', 'one'), line('enqueue', 'two')]
    for (const rows of [[line('remove', 'one'), taken('one')], [taken([text('one')])], [line('dequeue'), row('user', 'one')], [line('dequeue'), row('user', [text(' one\n')])], [line('remove', 'one')]]) expect(left(...both, ...rows), JSON.stringify(rows)).toEqual(['two'])
    // What a helper is told, or its own log says, takes nothing out of this line.
    expect(left(...both, taken('one', { isSidechain: true }), row('user', 'one', { isSidechain: true }))).toEqual(['one', 'two'])
  })

  it('is there once more when the same was said twice: of the first its log may say in two rows that it was taken', () => {
    const twice = [line('enqueue', 'go on', 1), line('enqueue', 'go on', 2)]
    for (const rows of [[line('remove', 'go on'), taken('go on')], [row('user', 'go on')], [line('remove', 'go on')]]) expect(left(...twice, ...rows), JSON.stringify(rows)).toEqual(['go on'])
    for (const rows of [[line('remove', 'go on'), taken('go on'), row('user', 'go on')], [line('remove', 'go on'), row('user', 'go on')], [taken('go on'), taken('go on')]]) expect(left(...twice, ...rows), JSON.stringify(rows)).toEqual([])
  })

  it('is what came last of those that said the same: the first is taken up first', () => {
    const at4 = [1, 2, 3, 4].map(n => line('enqueue', 'go on', n)), began = Date.parse(at), when = (...rows: unknown[]): number[] => waits(file('s.jsonl', jsonl(rows))).map(one => one.at - began), gone = row('user', 'go on')
    expect(when(...at4, gone)).toEqual([2, 3, 4]); expect(when(...at4, gone, line('remove', 'go on'), gone)).toEqual([4]); expect(when(at4[0], at4[1], gone, at4[2], line('enqueue', 'and the lids', 9), at4[3], gone, gone)).toEqual([9, 4])
  })

  it('has the place of the row by which it came in, also as it was when the log was only so long', () => {
    const rows = [line('enqueue', 'one'), line('enqueue', '二'), row('user', 'one')], path = file('s.jsonl', jsonl(rows)), length = (n: number): number => Buffer.byteLength(jsonl(rows.slice(0, n)))
    expect(waits(path).map(({ place }) => place)).toEqual([length(1)]); expect(waits(path, length(2)).map(({ text, place }) => [text, place])).toEqual([['one', 0], ['二', length(1)]]); expect(waits(path, length(1)).map(({ text }) => text)).toEqual(['one'])
  })

  it('is not there once it went in together with others, as one row', () => {
    // Such a row names the others: with one of them it has two.
    const three = ['one', 'two\nlines', 'three'].map(words => line('enqueue', words)), all = row('user', 'one\ntwo\nlines\nthree', { mergedSendUuids: ['a', 'b'] })
    expect(left(...three, line('enqueue', 'tw'), line('dequeue'), line('dequeue'), line('dequeue'), all)).toEqual(['tw']); expect(left(line('enqueue', 'one'), line('enqueue', 'two'), row('user', 'one\ntwo', { mergedSendUuids: ['a'] }))).toEqual([])
    // Words that only speak of it do not take it out.
    expect(left(line('enqueue', 'two'), row('user', 'one\ntwo\nthree'))).toEqual(['two'])
  })

  it('has no prompt of a timer, which is told by the row it had before', () => {
    expect(left(row('user', 'look at the lids', { isMeta: true, turnOrigin: 'scheduled' }), line('enqueue', 'look at the lids'), line('enqueue', 'and I say so too'))).toEqual(['and I say so too'])
  })

  it('is nothing once somebody took it back into the box; what is said after that waits', () => { expect(left(line('enqueue', 'one'), line('popAll', 'one'), line('enqueue', 'two'))).toEqual(['two']) })

  it('has no command and nothing its program says by itself', () => {
    expect(left(line('enqueue', '<task-notification>\n<task-id>x</task-id>'), line('enqueue', '<cross-session-message from="x">'), line('enqueue', '/compact'), line('enqueue', '!ls'), line('enqueue'), { type: 'queue-operation', operation: 'enqueue', content: 'when?' }, line('enqueue', '<b>both</b> or one?'))).toEqual(['<b>both</b> or one?'])
  })

  it('is looked for at the end of its log alone, however long that is', () => { expect(left(line('enqueue', 'one'), { type: 'x', filler: 'x'.repeat(17 * 1024 * 1024) }, line('enqueue', 'two'))).toEqual(['two']) })

  it('is told no longer than was asked for, with the number it was sent under, and also supports textless said entries deduplicated at 50', () => {
    const waiting = [{ text: 'and the lids', at: 5, place: 0 }, { text: 'go', at: 6, request_id: 'r-1' }]; expect(queuedOn(waiting, { limit: 1, chars: 3, skip: 2 })).toStrictEqual([{ text: 'and', at: 5, cut: true }, { text: 'go', at: 6, request_id: 'r-1' }])
    expect(queuedOn(Array.from({ length: 60 }, (_, at) => ({ text: 'a', at })), ALL)).toHaveLength(50)
    const saidOnly = [{ said: 'r-1', at: 6 }, { said: 'r-1', at: 7 }, { said: 'r-2', at: 8, lost: 'unsure' }]
    expect(queuedOn(saidOnly)).toStrictEqual([{ said: 'r-1', at: 6 }, { said: 'r-2', at: 8, lost: 'unsure' }])
    // Why it waits, of what still does.
    const held = { text: 'go', at: 6, request_id: 'r-1', said: 'r-1' }; expect(queuedOn([{ ...held, why: 'draft' }], ALL)).toStrictEqual([{ ...held, why: 'draft' }]); for (const why of ['no such word', 5, '']) expect(queuedOn([{ ...held, why }], ALL)).toStrictEqual([held]); expect(queuedOn([{ said: 'r-2', at: 8, lost: 'busy', why: 'draft' }])).toStrictEqual([{ said: 'r-2', at: 8, lost: 'busy' }])
    expect(queuedOn(Array.from({ length: 60 }, (_, at) => ({ said: `s-${at}`, at })))).toHaveLength(50)
  })

  it('is told of as an agent\'s where the owner has opened the session to it: by the name that goes with it, without its number, once, and also when its words are not kept any more', () => {
    const helper = { kind: 'agent', name: '小帮手' } as const, its = { said: 'a-1', request_id: 'a-1', from: { ...helper, id: 'mcp:helper', more: 1 } }
    expect(queuedOn([{ ...its, text: 'go on', at: 5 }, { ...its, at: 6, lost: 'busy' }, { said: 'a-2', at: 7, lost: 'draft', from: helper }, { at: 8, from: helper }, { at: 9, from: { kind: 'nobody' } }], ALL)).toStrictEqual([{ text: 'go on', at: 5, from: helper }, { at: 7, from: helper, lost: 'draft' }, { at: 8, from: helper }])
    // So it comes through to the page on another machine as well; and there what has been said stands under the one who said it.
    const speaker = { kind: 'agent', id: 'mcp:helper', name: '小帮手' } as const, path = file('of-an-agent.jsonl', jsonl([row('user', 'go on', { origin: { kind: 'human' } })]))
    const page = { ...eventsPageOf['claude-code']!(path, { ...ALL, whose: () => ({ speaker, request_id: 'a-1' }) }), queued: queuedOn([{ ...its, at: 6, lost: 'busy' }], ALL) }, read = readEventsPage(JSON.parse(JSON.stringify(page)))!
    expect(read.events[0]!.data.source).toStrictEqual({ kind: 'user', speaker, request_id: 'a-1' }); expect(read.queued).toStrictEqual([{ at: 6, from: helper, lost: 'busy' }])
  })
})

describe('what a log tells of words on their way to a session, from a place in it on', () => {
  const plain = (steps: ReturnType<typeof wordSteps>): unknown[] => steps.steps.map(({ place: _, at: __, ...step }) => step)
  it('is what stands there as said, by a person or not, each with its place and its time, the oldest first', () => {
    for (const [harness, log] of [['claude-code', CLAUDE], ['antigravity', AGY]] as const) {
      const path = file('steps.jsonl', jsonl(log)), own = eventsPageOf[harness]!(path, ALL).events.filter(({ type }) => type === 'user/message'), whole = wordSteps(harness, path, 0), end = Buffer.byteLength(jsonl(log))
      expect(whole).toEqual({ steps: own.map(({ seq, time, data }) => ({ place: seq, at: time, text: (data.content as Array<{ text?: string }>).map(block => block.text ?? '').join('\n'), person: (data.source as { kind: string }).kind === 'user' })), end })
      const last = own.at(-1)!.seq; expect(wordSteps(harness, path, last).steps).toEqual(whole.steps.slice(-1)); expect(wordSteps(harness, path, last + 1).steps).toEqual([]); expect(wordSteps(harness, path, end)).toEqual({ steps: [], end })
    }
  })
  it('says whether it had waited, as Claude Code does, and what came into its line, with words or without, or in a tag of its own as what its program says by itself; a row with several is nobody\'s own', () => {
    const queue = (operation: string, content?: string): unknown => ({ type: 'queue-operation', operation, timestamp: at, ...(content === undefined ? {} : { content }) })
    const rows = [queue('enqueue', 'go'), queue('enqueue'), queue('enqueue', '<task-notification>\nx'), queue('remove', 'go'), queue('dequeue'), row('user', 'typed', { promptSource: 'typed' }), row('user', 'the next one', { promptSource: 'suggestion_accepted' }), row('user', 'go', { promptSource: 'queued' }), row('user', 'go\non', { promptSource: 'queued', mergedSendUuids: ['a'] }), { type: 'attachment', timestamp: at, attachment: { type: 'queued_command', prompt: 'go', origin: { kind: 'human' } } }, row('user', 'over ACP', { promptSource: 'sdk' }), row('user', 'look', { isMeta: true, promptSource: 'system' })]
    const steps = wordSteps('claude-code', file('steps.jsonl', jsonl(rows)), 0); expect(steps.steps.every(step => step.at === Date.parse(at))).toBe(true)
    expect(plain(steps)).toEqual([{ came: true, text: 'go' }, { came: true }, { came: true, text: '<task-notification>\nx' }, { text: 'typed', person: true, waited: false }, { text: 'the next one', person: true, waited: false }, { text: 'go', person: true, waited: true }, { text: 'go', person: true, waited: true }, { text: 'over ACP', person: true }, { text: 'look', person: false }])
  })
  it('leaves a line that is still being written for the next time', () => {
    const [one, two] = [jsonl([row('user', '一')]), jsonl([row('user', 'two')])], path = file('steps.jsonl', one + two.slice(0, 20)), length = Buffer.byteLength(one)
    expect(wordSteps('claude-code', path, 0)).toMatchObject({ steps: [{ text: '一', place: 0 }], end: length }); writeFileSync(path, one + two); expect(wordSteps('claude-code', path, length)).toMatchObject({ steps: [{ text: 'two', place: length }], end: length + two.length })
  })
  it('recognizes wrapped Claude Code peer inbox rows, Codex user rows, and Pi Web active-branch user rows', () => {
    const wrapped = 'Another Claude session sent a message:\ncheck line 2\n\nThis came from another Claude session — info'
    const ccPath = file('cc-peer.jsonl', jsonl([row('user', wrapped, { origin: { kind: 'peer' } })]))
    expect(plain(wordSteps('claude-code', ccPath, 0))).toEqual([{ text: 'check line 2', person: false, peer: true, waited: true }])

    const cxRows = [
      { timestamp: at, type: 'session_meta', payload: { id: 'id-1' } },
      { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'cx first' } },
      { timestamp: at, type: 'event_msg', payload: { type: 'agent_message', message: 'cx reply' } },
      { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'cx second' } },
    ]
    const cxPath = file('cx.jsonl', jsonl(cxRows))
    const cxAll = wordSteps('codex', cxPath, 0)
    expect(plain(cxAll)).toEqual([{ text: 'cx first', person: true }, { text: 'cx second', person: true }])
    expect(wordSteps('codex', cxPath, cxAll.steps[1]!.place).steps).toEqual([cxAll.steps[1]])

    const piRows = [
      { type: 'session', id: 'pi-1', timestamp: at },
      { type: 'message', id: '1', parentId: null, timestamp: at, message: { role: 'user', content: 'root' } },
      { type: 'message', id: '2', parentId: '1', timestamp: at, message: { role: 'user', content: 'abandoned' } },
      { type: 'message', id: '3', parentId: '1', timestamp: at, message: { role: 'user', content: 'active' } },
    ]
    const piPath = file('pi.jsonl', jsonl(piRows))
    expect(plain(wordSteps('pi-web', piPath, 0))).toEqual([{ text: 'root', person: true }, { text: 'active', person: true }])
  })
})

describe('unanswered ask_user_question detection in dshLast', () => {
  const userLine = (kind?: string, text = 'go') => ({ type: 'user/message', data: { content: [{ type: 'text', text }], ...(kind === undefined ? {} : { source: { kind } }) } })
  const asst = (text = 'continuing') => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
  const ptc = (q: string, isError: boolean, code?: string) => ({
    type: 'tool/ptc-dispatch',
    data: { rootCallId: 'rc1', parentCallId: 'rc1', subCallId: 'rc1:ptc:1', name: 'ask_user_question', arguments: { questions: [{ id: 'q1', question: q }] }, isError, ...(code ? { error: { name: 'UserQuestionError', code } } : {}), content: [{ type: 'text', text: isError ? 'aborted' : '{"answers":[]}' }] },
  })
  const seqd = (...items: object[]) => items.map((e, i) => ({ ...e, seq: i, time: 1000 + i * 10 }))

  it('detects timed-out run_code ask_user_question (ASK_ABORTED), ignores answered/other errors/direct calls, and clears on person message', () => {
    const base = seqd(userLine('user'), { type: 'turn/start', data: {} }, ptc('Ship v1?', true, 'ASK_ABORTED'), asst('Proceeding'), { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(dshLast(base, 200).unanswered).toEqual({ what: 'Ship v1?', at: 1020 })

    // Cleared by user, user-question-reply, and a2a-owner-proxy; NOT cleared by schedule or a2a-relay
    for (const spoke of ['user', 'user-question-reply', 'a2a-owner-proxy']) {
      expect(dshLast(seqd(...base, userLine(spoke, 'ok')), 200).unanswered, spoke).toBeUndefined()
    }
    for (const nonPerson of ['schedule', 'a2a-relay', 'peer']) {
      expect(dshLast(seqd(...base, userLine(nonPerson, 'tick'), asst('done')), 200).unanswered, nonPerson).toEqual({ what: 'Ship v1?', at: 1020 })
    }

    // Answered (isError: false) or non-ASK_ABORTED error -> undefined
    expect(dshLast(seqd(userLine('user'), ptc('Answered?', false), asst('ok')), 200).unanswered).toBeUndefined()
    expect(dshLast(seqd(userLine('user'), ptc('Cancelled?', true, 'ASK_CANCELLED'), asst('ok')), 200).unanswered).toBeUndefined()
  })

  it('ignores asks in a turn stopped by the owner, and stops walking after 2000 events', () => {
    const stopped = seqd(userLine('user'), { type: 'turn/start', data: {} }, ptc('Stopped?', true, 'ASK_ABORTED'), { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    expect(dshLast(stopped, 200).unanswered).toBeUndefined()

    const far = seqd(ptc('Too far back?', true, 'ASK_ABORTED'), ...Array.from({ length: 2005 }, () => ({ type: 'step/start', data: {} })), asst('recent'))
    expect(dshLast(far, 200).unanswered).toBeUndefined()
  })

  it('lets the latest ask_user_question decide: later answered in run_code, later direct call, or a newer open ask all clear unanswered', () => {
    const timedOut = [userLine('user'), { type: 'turn/start', data: {} }, ptc('Old timed out?', true, 'ASK_ABORTED'), asst('going on')]
    // 1. Later answered inside run_code
    expect(dshLast(seqd(...timedOut, ptc('New answered in run_code?', false), asst('ok')), 200).unanswered).toBeUndefined()
    // 2. Later direct ask_user_question asked & answered
    expect(dshLast(seqd(...timedOut, { type: 'tool/call', data: { callId: 'c-direct', name: 'ask_user_question', arguments: '{}' } }, { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c-direct', content: [] } } }, asst('ok')), 200).unanswered).toBeUndefined()
    // 3. Newer ask_user_question currently open (in run_code)
    expect(dshLast(seqd(...timedOut, { type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc2', parentCallId: 'rc2', subCallId: 'rc2:ptc:1', name: 'ask_user_question' } }), 200).unanswered).toBeUndefined()
  })
})
