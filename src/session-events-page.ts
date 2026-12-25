/**
 * A page of what a session did: the words of both sides, the model's thoughts, its tool calls and their results, as they were
 * written (`GET /__dsh_a2a/user/session` with `format=events`). Each harness keeps a log of its own form. Its reader turns a line
 * into the three events a DSH log has for the same things, so whoever shows a page needs to know one form only.
 *
 * A log is read backwards piece by piece, from the place asked for where that can be found without the rest, and nothing of it is kept.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-events-page
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { IndexedEvents } from './session-events.ts'
import { readSpeaker, type Speaker } from './superagent/host/owner-delegate-scope.ts'
import { scanZstdFramesFromFd, TRANSCRIPT_MAX_DECOMPRESSED_BYTES, TRANSCRIPT_MAX_STREAMING_TAIL_BYTES } from './session-transcript.ts'

/** How much of a log one page may cost to read, and how much text it may hold. A page that ends for it says where to go on. */
const READ_MOST = 16 * 1024 * 1024
const PAGE_MOST = 1024 * 1024
const PIECE = 1024 * 1024
const FRAMES_MOST = 1_000_000

/** One thing that happened, in the form a DSH log has for it. */
export interface PageEvent {
  readonly type: 'user/message' | 'assistant/message' | 'tool/result'
  /** Its place in the log. It grows from the older to the newer and never changes; it is no count. */
  readonly seq: number
  readonly time?: number
  readonly data: Readonly<Record<string, unknown>>
  /** On a page of words only: how many tools were called after these words and before the next. */
  readonly steps?: number
}
export interface EventsAsked {
  /** Only what stands before this place. */
  readonly before?: number
  readonly limit: number
  /** How much of each text, and of each tool's arguments, the page carries. */
  readonly chars: number
  /** From which character on: to read on in a text that a page had to shorten. */
  readonly skip?: number
  /** Only what was said, with the number of steps between. */
  readonly said?: boolean
}
export interface EventsPage {
  /** From the older to the newer. */
  readonly events: readonly PageEvent[]
  /** The `before` to go on with. Absent when the log's beginning was reached; a page that was full just there still has it. */
  readonly next?: number
  /** Steps read already that belong to the last words on the page before this one. */
  readonly steps?: number
}

type Block = Readonly<Record<string, unknown>>
/**
 * Whose words count on a page of words: a person's (also as a late answer to a question), another session's, a plan's. A host puts
 * much more into a conversation in the same form (the time, what is in a folder, how a job of its went), often between any two things
 * that were said.
 */
const SPEAKS: ReadonlySet<unknown> = new Set(['user', 'user-question-reply', 'a2a-owner-proxy', 'a2a-relay', 'peer', 'schedule'])
/** How a line of a harness's log is read. */
export type LogReader = (line: string, at: number) => {
  /** Where it stands among the others, counted as the events' `seq`. */
  readonly place?: number
  /** What it says happened, from the older to the newer; nothing for a line that says something else. */
  readonly events: readonly PageEvent[]
}
/** The lines of a log from the last to the first, each with the place it begins at. */
export type LinesBack = Iterable<{ readonly text: string; readonly at: number }>

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
/** What a line of a log holds; nothing when it cannot be read. */
const rowOf = (line: string): Record<string, unknown> => { try { return object(JSON.parse(line)) } catch { return {} } }
const blocksOf = (event: PageEvent): readonly Block[] => {
  const message = event.type === 'user/message' ? event.data : object(event.data.message)
  return Array.isArray(message.content) ? message.content as Block[] : []
}
const withBlocks = (event: PageEvent, content: readonly Block[]): PageEvent => ({
  ...event, data: event.type === 'user/message' ? { ...event.data, content } : { ...event.data, message: { ...object(event.data.message), content } },
})

/** A block with its text no longer than asked for. Half of a character made of two is not left at the end, except of a piece: with the next one it is whole again. */
function cutBlock(block: Block, { chars, skip }: EventsAsked): Block {
  const key = typeof block.text === 'string' ? 'text' : typeof block.arguments === 'string' ? 'arguments' : undefined
  if (key === undefined || (skip === undefined && (block[key] as string).length <= chars)) return block
  const whole = block[key] as string, end = (skip ?? 0) + chars, piece = whole.slice(skip, end)
  return { ...block, ...(skip === undefined ? { [key]: piece.replace(/[\uD800-\uDBFF]$/, '') } : { [key]: piece, skip }), total: whole.length, ...(end < whole.length ? { cut: true } : {}) }
}

/** Whether the texts of a page begin where they were asked to. A program of a release that does not know `skip` gives their beginning each time. */
export const readsOn = ({ events }: EventsPage): boolean => events.every(event => blocksOf(event).every(({ text, arguments: args, skip }) => (text ?? args) === undefined || skip !== undefined))

/** Make a page of a log's lines. */
export function eventsPage(lines: LinesBack, read: LogReader, asked: EventsAsked): EventsPage {
  const back: PageEvent[] = []
  let steps = 0, cost = 0, size = 0
  const page = (next?: number): EventsPage => ({ events: back.reverse(), ...(next !== undefined ? { next } : {}), ...(steps > 0 ? { steps } : {}) })
  for (const { text, at } of lines) {
    const { place, events } = read(text, at)
    // What stands at the place asked for or after it was read only to get there: it is not what this page costs.
    if (asked.before !== undefined && place !== undefined && place >= asked.before) continue
    for (const event of [...events].reverse()) {
      if (asked.before !== undefined && event.seq >= asked.before) continue
      const blocks = blocksOf(event), words = blocks.filter(block => block.type === 'text')
      if (asked.said === true) {
        steps += blocks.filter(block => block.type === 'tool-call').length
        if (event.type === 'tool/result' || words.length === 0 || (event.type === 'user/message' && !SPEAKS.has(object(event.data.source).kind ?? 'user'))) continue
      }
      const shown = withBlocks(event, (asked.said === true ? words : blocks).map(block => cutBlock(block, asked)))
      back.push(asked.said === true && steps > 0 ? { ...shown, steps } : shown); steps = 0
      size += JSON.stringify(shown).length
      if (back.length === asked.limit || size > PAGE_MOST) return page(event.seq)
    }
    cost += text.length
    if (cost > READ_MOST && place !== undefined) return page(place)
  }
  return page()
}

/** The lines of a plain log. One that `before` falls into is read whole. */
export function* plainLinesBack(path: string, before?: number): Generator<{ text: string; at: number }> {
  const file = openSync(path, 'r')
  try {
    const { size } = fstatSync(file), ahead = Buffer.allocUnsafe(64 * 1024)
    let from = Math.min(size, before ?? size), held = Buffer.alloc(0)
    for (let at = from - 1; from > 0 && from < size;) {
      const got = readSync(file, ahead, 0, ahead.length, at), nl = ahead.subarray(0, got).indexOf(0x0a)
      if (nl >= 0 || got === 0) { from = nl >= 0 ? at + nl + 1 : size; break }
      at += got
    }
    for (;;) {
      const nl = held.lastIndexOf(0x0a)
      if (nl >= 0 || from === 0) {
        if (held.length > nl + 1) yield { text: held.subarray(nl + 1).toString('utf8'), at: from + nl + 1 }
        if (nl < 0) return
        held = held.subarray(0, nl)
        continue
      }
      // A line longer than a piece doubles the next: the whole of it is copied a few times, not once for every piece.
      const piece = Buffer.allocUnsafe(Math.min(from, Math.max(PIECE, held.length)))
      from -= piece.length
      readSync(file, piece, 0, piece.length, from)
      held = Buffer.concat([piece, held])
    }
  } finally { closeSync(file) }
}

/** Where the pieces of the logs asked for last begin and the last one ends, and the bytes before that end. */
const walked = new Map<string, { readonly cuts: number[]; readonly last: Buffer }>()
const WALKED_MOST = 8

/**
 * Where the pieces of a packed log begin, and at the end of the row where the last whole one ends. A page is asked for
 * again every few seconds, and a log is only ever written on to: what was walked through before is not walked through
 * again, unless the bytes there are not what they were (the log was made anew, or cut).
 */
function piecesOf(path: string, file: number, size: number): readonly number[] {
  const before = (end: number): Buffer => {
    const bytes = Buffer.alloc(Math.min(32, end))
    return bytes.subarray(0, readSync(file, bytes, 0, bytes.length, end - bytes.length))
  }
  const known = walked.get(path), end = known?.cuts.at(-1)
  let cuts = known !== undefined && end !== undefined && before(end).equals(known.last) ? known.cuts : []
  const { frames } = scanZstdFramesFromFd(file, size, FRAMES_MOST, undefined, cuts.at(-1))
  if (frames[0] !== undefined && frames[0].start !== cuts.at(-1)) cuts = [frames[0].start]
  for (const frame of frames) cuts.push(frame.end)
  walked.delete(path)
  if (cuts.length > 0) walked.set(path, { cuts, last: before(cuts.at(-1)!) })
  if (walked.size > WALKED_MOST) for (const [oldest] of walked) { walked.delete(oldest); break }
  return cuts
}

/** The host's log is a row of packed pieces, each of whole lines. The one to begin with is looked for by the places in it. */
function* packedLinesBack(path: string, before?: number): Generator<{ text: string; at: number }> {
  const file = openSync(path, 'r')
  try {
    const { size } = fstatSync(file)
    if (size > TRANSCRIPT_MAX_STREAMING_TAIL_BYTES) throw Object.assign(new Error('session log exceeds the size cap'), { code: 'too-large' })
    const cuts = piecesOf(path, file, size)
    const linesOf = (index: number): string[] => {
      const start = cuts[index]!, packed = Buffer.allocUnsafe(cuts[index + 1]! - start)
      readSync(file, packed, 0, packed.length, start)
      return zstdDecompressSync(packed, { maxOutputLength: TRANSCRIPT_MAX_DECOMPRESSED_BYTES }).toString('utf8').split('\n')
    }
    let last = cuts.length - 2
    if (before !== undefined) {
      // The last piece that begins before the place asked for.
      for (let low = 0; low < last;) {
        const middle = Math.ceil((low + last) / 2), first = placeOf(linesOf(middle).find(line => placeOf(line) !== undefined) ?? '')
        if (first === undefined || first < before) low = middle
        else last = middle - 1
      }
    }
    for (; last >= 0; last--) for (const text of linesOf(last).reverse()) if (text !== '') yield { text, at: 0 }
  } finally { closeSync(file) }
}

/** What a block of a message is on a page. Of a picture or a file only that there was one. */
function blocks(content: unknown): Block[] {
  return (Array.isArray(content) ? content : []).map(object).flatMap((block): Block[] => {
    if (block.type === 'text' || block.type === 'reasoning') return typeof block.text === 'string' && block.text.trim() !== '' ? [{ type: block.type, text: block.text }] : []
    if (block.type === 'tool-call') return [{ type: 'tool-call', id: String(block.id), name: String(block.name), arguments: String(block.arguments ?? '') }]
    return typeof block.type === 'string' ? [{ type: block.type }] : []
  })
}

/**
 * A page as another machine brings it (src/machine-asks.ts), built anew from the fields a page has: whatever else came with it, or
 * has another form, does not go to the owner.
 * @returns undefined when it is no page.
 */
export function readEventsPage(value: unknown): EventsPage | undefined {
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
  const counts = (from: Record<string, unknown>, ...names: readonly string[]): Record<string, number> => {
    const given = names.filter(name => from[name] !== undefined)
    if (!given.every(name => count(from[name]))) throw new TypeError('no count')
    return Object.fromEntries(given.map(name => [name, from[name] as number]))
  }
  const words = (from: Record<string, unknown>, ...names: readonly string[]): Record<string, string> => {
    if (!names.every(name => typeof from[name] === 'string')) throw new TypeError('no text')
    return Object.fromEntries(names.map(name => [name, from[name] as string]))
  }
  const list = (from: unknown): Array<Record<string, unknown>> => { if (!Array.isArray(from)) throw new TypeError('no list'); return from.map(object) }
  const content = (from: unknown): Block[] => list(from).map(block => ({
    ...words(block, 'type', ...(block.type === 'text' || block.type === 'reasoning' ? ['text'] : block.type === 'tool-call' ? ['id', 'name', 'arguments'] : [])), ...counts(block, 'skip', 'total'), ...(block.cut === true ? { cut: true } : {}),
  }))
  try {
    const page = object(value)
    return { events: list(page.events).map((event): PageEvent => {
      const { type, seq } = event, data = object(event.data), message = object(data.message), source = object(data.source)
      if (!count(seq)) throw new TypeError('no place')
      const at = { seq, ...counts(event, 'time', 'steps') }
      if (type === 'user/message') return { type, ...at, data: { content: content(data.content), ...(source.kind === undefined ? {} : { source: words(source, 'kind') }) } }
      if (type === 'assistant/message') return { type, ...at, data: { message: { role: 'assistant', content: content(message.content) } } }
      if (type === 'tool/result') return { type, ...at, data: { message: { role: 'tool', ...words(message, 'toolCallId'), ...(message.isError === true ? { isError: true } : {}), content: content(message.content) } } }
      throw new TypeError('no event')
    }), ...counts(page, 'next', 'steps') }
  } catch { return undefined }
}

/** Whose words a DSH message is: the kind of its source, and who spoke when they came from outside and that was said. */
export function sourceShown(source: unknown): { readonly kind: string; readonly speaker?: Speaker } | undefined {
  const { kind, speaker } = object(source), who = readSpeaker(speaker)
  return typeof kind !== 'string' ? undefined : who ? { kind, speaker: who } : { kind }
}
const dshLine: LogReader = line => {
  const event = rowOf(line), { type, seq, time } = event, data = object(event.data), message = object(data.message)
  if (typeof seq !== 'number') return { events: [] }
  if (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result') return { place: seq, events: [] }
  const content = blocks(type === 'user/message' ? data.content : message.content), source = sourceShown(data.source)
  return { place: seq, events: content.length === 0 && type !== 'tool/result' ? [] : [{
    type, seq, ...(typeof time === 'number' ? { time } : {}),
    data: type === 'user/message' ? { content, ...(source === undefined ? {} : { source }) }
      : { message: type === 'assistant/message' ? { role: 'assistant', content } : { role: 'tool', toolCallId: String(message.toolCallId), ...(message.isError === true ? { isError: true } : {}), content } },
  }] }
}
const placeOf = (line: string): number | undefined => dshLine(line, 0).place

const dshLinesBack = (path: string, before?: number): LinesBack => path.endsWith('.zstd') ? packedLinesBack(path, before) : plainLinesBack(path)
/** A page of a DSH session's log, whose lines are numbered. */
export const dshEventsPage = (path: string, asked: EventsAsked): EventsPage => eventsPage(dshLinesBack(path, asked.before), dshLine, asked)

/** The events of a DSH session from the last to the first: those a loaded one holds, or those of a log as far back as one page may go and as `ms` allow. */
function* dshEventsBack(from: IndexedEvents | string, ms: number): Generator<Record<string, unknown>> {
  if (typeof from !== 'string') { for (let at = from.length - 1; at >= 0; at--) yield object(from.at(at)); return }
  const until = Date.now() + ms
  let read = 0
  for (const { text } of dshLinesBack(from)) { yield rowOf(text); if ((read += text.length) > READ_MOST || Date.now() > until) return }
}
/** What a DSH session itself said last, no more than `most` characters of it. A log is not looked through for longer than `ms`. */
export function dshSaid(from: IndexedEvents | string, most: number, ms = Infinity): { readonly text: string; readonly at: number } | undefined {
  for (const { type, time, data } of dshEventsBack(from, ms)) {
    if (type !== 'assistant/message' || typeof time !== 'number') continue
    const text = blocks(object(object(data).message).content).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
    if (text !== '') return { text: [...text].slice(0, most).join(''), at: time }
  }
  return undefined
}

type EventsOf = (line: string, at: number) => readonly PageEvent[]
const claudeCodeEvents: EventsOf = (line, at) => {
  const row = rowOf(line)
  // What comes while the session is at work waits for it, and stands in the log in a form of its own.
  const waited = row.type === 'attachment' && object(row.attachment).type === 'queued_command' ? object(row.attachment) : undefined
  // What a session's helpers did is in the log as well.
  if ((row.type !== 'user' && row.type !== 'assistant' && waited === undefined) || row.isSidechain === true) return []
  const when = Date.parse(String(row.timestamp)), time = Number.isNaN(when) ? {} : { time: when }
  const content = waited === undefined ? object(row.message).content : waited.prompt, parts = (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []).map(object)
  if (row.type === 'assistant') {
    const shown = blocks(parts.map(part => part.type === 'thinking' ? { type: 'reasoning', text: part.thinking }
      : part.type === 'tool_use' ? { type: 'tool-call', id: part.id, name: part.name, arguments: JSON.stringify(part.input ?? {}) } : part))
    return shown.length === 0 ? [] : [{ type: 'assistant/message', seq: at, ...time, data: { message: { role: 'assistant', content: shown } } }]
  }
  const results = parts.filter(part => part.type === 'tool_result'), said = blocks(parts.filter(part => part.type !== 'tool_result'))
  const { origin, isMeta } = waited ?? row, { kind } = object(origin)
  // What a plan brings is marked as the host's own is, and only its turn says whose it was.
  const from = kind === 'human' ? 'user' : typeof kind === 'string' ? kind : row.isCompactSummary === true ? 'host' : isMeta !== true ? 'user' : row.turnOrigin === 'scheduled' ? 'schedule' : 'host'
  return [
    ...results.map((part, n): PageEvent => ({ type: 'tool/result', seq: at + n, ...time, data: { message: { role: 'tool', toolCallId: String(part.tool_use_id), ...(part.is_error === true ? { isError: true } : {}), content: blocks(typeof part.content === 'string' ? [{ type: 'text', text: part.content }] : part.content) } } })),
    ...(said.length === 0 ? [] : [{ type: 'user/message', seq: at + results.length, ...time,
      data: { content: said, source: { kind: from } } } satisfies PageEvent]),
  ]
}

/** Antigravity writes a step to a line and numbers them: the results of a step's calls are the steps right after it, in their order. */
const antigravityEvents: EventsOf = (line, at) => {
  const row = rowOf(line), { step_index: step, type } = row, text = [row.content, type === 'PLANNER_RESPONSE' ? undefined : row.error].find(words => typeof words === 'string' && words !== '') as string | undefined ?? ''
  if (typeof step !== 'number') return []
  const when = Date.parse(String(row.created_at)), event = { seq: at, ...(Number.isNaN(when) ? {} : { time: when }) }
  if (type === 'GENERIC') return [{ type: 'tool/result', ...event, data: { message: { role: 'tool', toolCallId: String(step), ...(row.status === 'ERROR' || row.status === 'INVALID' ? { isError: true } : {}), content: blocks([{ type: 'text', text }]) } } }]
  if (type === 'PLANNER_RESPONSE') {
    const calls = (Array.isArray(row.tool_calls) ? row.tool_calls : []).map(object)
    const content = blocks([{ type: 'reasoning', text: row.thinking }, { type: 'text', text }, ...calls.map((call, n) => ({ type: 'tool-call', id: step + 1 + n, name: call.name, arguments: JSON.stringify(call.args ?? {}) }))])
    return content.length === 0 ? [] : [{ type: 'assistant/message', ...event, data: { message: { role: 'assistant', content } } }]
  }
  // What a person typed stands between two marks, with the program's own words after them. All else the program says itself.
  const typed = type === 'USER_INPUT' ? /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(text)?.[1] ?? text : undefined
  const content = blocks([{ type: 'text', text: typed ?? text }])
  return content.length === 0 ? [] : [{ type: 'user/message', ...event, data: { content, source: { kind: typed === undefined ? 'host' : 'user' } } }]
}

/** A page of a log whose lines have no number of their own that lasts: where a line begins in the file is its number. */
const byPlace = (events: EventsOf) => (path: string, asked: EventsAsked): EventsPage =>
  eventsPage(plainLinesBack(path, asked.before), (line, at) => ({ place: at, events: events(line, at) }), asked)
/** A page of the log of another harness's session, by the harness. */
export const eventsPageOf: Readonly<Record<string, (path: string, asked: EventsAsked) => EventsPage>> = {
  'claude-code': byPlace(claudeCodeEvents), antigravity: byPlace(antigravityEvents),
}
