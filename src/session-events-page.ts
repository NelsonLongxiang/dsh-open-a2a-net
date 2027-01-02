/**
 * A page of what a session did: the words of both sides, the model's thoughts, its tool calls and their results, as they were
 * written (`GET /__dsh_a2a/user/session` with `format=events`). Each harness keeps a log of its own form. Its reader turns a line
 * into the events a DSH log has for the same things, so whoever shows a page needs to know one form only. Where a turn begins and
 * how it ended only DSH writes down.
 *
 * A log is read backwards piece by piece, from the place asked for where that can be found without the rest, and nothing of it is kept.
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-events-page
 */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { choiceSaid, effortsOf, modelOf } from './claude-models.ts'
import type { IndexedEvents } from './session-events.ts'
import { questionLine } from './owner-asks.ts'
import { chatReader, saidInStep } from './session-chat-log.ts'
import { OWNER_REQUEST_ID, readSpeaker, type Speaker } from './superagent/host/owner-delegate-scope.ts'
import { stripWindowPictures } from './session-pictures.ts'
import { hideSecrets } from './session-templates.ts'
import { scanZstdFramesFromFd, TRANSCRIPT_MAX_DECOMPRESSED_BYTES } from './session-transcript.ts'

/** How much of a log one page may cost to read, up to its first event and from there on, and how much text it may hold. A page that ends for it says where to go on. */
const READ_MOST = 16 * 1024 * 1024
const PAGE_MOST = 1024 * 1024
const PIECE = 1024 * 1024
const FRAMES_MOST = 1_000_000

/** One thing that happened, in the form a DSH log has for it. */
export interface PageEvent {
  readonly type: 'user/message' | 'assistant/message' | 'tool/result' | 'turn/start' | 'turn/end' | 'deliverables/presented'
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
  /** Of the newest page only what came after this event, the newest that whoever asks has. */
  readonly after?: number
  readonly limit: number
  /** How much of each text, and of each tool's arguments, the page carries. */
  readonly chars: number
  /** From which character on: to read on in a text that a page had to shorten. */
  readonly skip?: number
  /** Only what was said, with the number of steps between. */
  readonly said?: boolean
  /** Preserve `user/message` `data.id` on the returned page events (used by reception desk cold talk reads). */
  readonly messageId?: boolean
  /** Of a harness's log: who said what stands at this place from the owner's page. In the log such words stand like those typed into the window. */
  readonly whose?: (place: number) => FromPage & Lined | undefined
}
/** Who said something from the owner's page, and the number it was sent under. */
export interface FromPage { readonly speaker: Speaker; readonly request_id?: string }
/** Whether it went into a console of Windows, where a line behind it says which way it came. */
interface Lined { readonly lined?: boolean }
/** Non-owner sender category shown on queued messages (`GET /__dsh_a2a/user/session`). */
export const QUEUED_FROM_KINDS = ['deputy', 'agent', 'a2a', 'schedule', 'goal', 'plugin'] as const
export type QueuedFromKind = typeof QUEUED_FROM_KINDS[number]
export interface QueuedFrom { readonly kind: QueuedFromKind; readonly name?: string }
/** What waits for a session that it has not read yet: owner entries carry `said` (+ optional `text`/`request_id`/`cut`/`lost`); non-owner entries carry `from` (+ `text` where it is kept, + `lost`), never `said`. */
export interface Waiting { readonly text?: string; readonly at: number; readonly request_id?: string; readonly cut?: true; readonly said?: string; readonly lost?: string; readonly why?: string; readonly from?: QueuedFrom }
/** How a session stands at the moment its newest page is read. What is not known is left out. */
export interface Standing {
  /** As on the owner's list, with the reason when it has stopped. */
  readonly state?: string
  readonly why?: string
  /** Since when it has been at work. */
  readonly since?: number
  /** When it last did something there: a line in its log, or a piece of an answer that came in. Only of one that is at work, by the host that has it loaded. */
  readonly activeAt?: number
  /** The model it uses, by the id its maker gives it, and how hard it was told to think. Without `effort` the model thinks as it does by itself, or its log does not say. */
  readonly model?: string
  readonly effort?: string
  /** How many tokens the conversation takes, and for how many the model has room. */
  readonly context?: { readonly used: number; readonly window?: number }
  readonly todos?: ReadonlyArray<{ readonly content: string; readonly status: string }>
  /** What it is to reach, in the words that was set with, and which goal that is; `cut` when the words go on. */
  readonly goal?: { readonly id?: string; readonly objective: string; readonly cut?: true }
}
export interface EventsPage {
  /** From the older to the newer. */
  readonly events: readonly PageEvent[]
  /** On the newest page only. */
  readonly now?: Standing
  /** On the newest page only, the oldest first: what waits for the session that it has not read yet. */
  readonly queued?: readonly Waiting[]
  /** The `before` to go on with. Absent when the log's beginning was reached; a page that was full just there still has it. */
  readonly next?: number
  /** Steps read already that belong to the last words on the page before this one. */
  readonly steps?: number
  /** The event whoever asks has is not there any more: the log was begun anew, and this page takes the place of all that was shown. */
  readonly anew?: true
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
  /** What it says of how the session stands. */
  readonly tells?: Tells
  /** A tool's result; before it in the log the calls the tool made while it ran, as a run of code does; and where it `began`: all by the tool's own call. */
  readonly within?: { readonly tool: unknown; readonly call?: Block; readonly began?: true }
}
/** `choice`: the model with its effort, which belong together; `model`, `level`: either of them alone, chosen anew after that. */
type Tells = { readonly choice?: { readonly model: unknown; readonly effort?: unknown } | undefined; readonly model?: unknown; readonly level?: unknown; readonly used?: unknown; readonly window?: unknown; readonly todos?: unknown }
/** The lines of a log from the last to the first, each with the place it begins at. */
export type LinesBack = Iterable<{ readonly text: string; readonly at: number }>

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
/** What a line of a log holds; nothing when it cannot be read. */
const rowOf = (line: string): Record<string, unknown> => { try { return object(JSON.parse(line)) } catch { return {} } }
/** These hold nothing that somebody said. */
const wordless = (event: PageEvent): boolean => event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'deliverables/presented'
const blocksOf = (event: PageEvent): readonly Block[] => {
  const message = event.type === 'user/message' ? event.data : object(event.data.message)
  return Array.isArray(message.content) ? message.content as Block[] : []
}
const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
const sum = (from: Record<string, unknown>, ...names: readonly string[]): number | undefined => names.some(name => count(from[name])) ? names.reduce((all, name) => all + (count(from[name]) ? from[name] : 0), 0) : undefined
const TODO: ReadonlySet<unknown> = new Set(['pending', 'in_progress', 'completed'])
/** So much of a goal's own words is told. */
const GOAL_MOST = 8000
/** How a session stands, built anew from the fields that are known and as they should be: some of it is told by another machine. */
export function standing(value: unknown): Standing {
  const { state, why, since, activeAt, model, effort, context, todos, goal } = object(value), { used, window } = object(context), { id, objective, cut } = object(goal)
  const word = (name: string, said: unknown, most: number): object => typeof said === 'string' && said !== '' ? { [name]: said.slice(0, most) } : {}
  const list = (Array.isArray(todos) ? todos : []).slice(0, 200).map(object).flatMap(({ content, status }) => typeof content === 'string' && TODO.has(status) ? [{ content: content.slice(0, 1000), status: status as string }] : [])
  return {
    ...word('state', state, 32), ...word('why', why, 32), ...(count(since) ? { since } : {}), ...(count(activeAt) ? { activeAt } : {}), ...word('model', model, 200), ...word('effort', effort, 32),
    ...(count(used) ? { context: { used, ...(count(window) ? { window } : {}) } } : {}), ...(list.length > 0 ? { todos: list } : {}),
    ...(typeof objective === 'string' && objective.trim() !== '' ? { goal: { ...word('id', id, 128), objective: objective.slice(0, GOAL_MOST).replace(/[\uD800-\uDBFF]$/, ''), ...(cut === true || objective.length > GOAL_MOST ? { cut: true } : {}) } } : {}),
  }
}
/**
 * The model and the effort by now, each as it was chosen last. An effort that was chosen stays with whatever model comes after it, and one that nobody chose goes with its model. Where
 * the model has no such effort (`auto` is none either) the next answer says which it is.
 */
function byNow({ choice, model, level }: Tells): { readonly model: unknown; readonly effort: unknown } {
  const last = object(choice), its = model ?? last.model
  return { model: its, effort: level === undefined ? (its === last.model ? last.effort : undefined) : effortsOf(String(its)).find(({ id }) => id === level)?.id }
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

/** An event on a page, with what its tool called while it ran, the last call first. `short`: the page ends before the first of them. */
interface Row { readonly event: PageEvent; readonly calls: Block[]; short?: true }

/**
 * A page without what whoever asks has already. One that does not reach back to that stays whole, and says with `next` where to go on.
 * On a page of words the last ones at hand come again: more steps may have followed them. `begun` is the number a log's own first event has
 * when an older log goes before it. Whoever holds a smaller one, and more than a page has come since, may hold it from when this log was still
 * read by itself, with numbers of its own: the page takes the place of all that was shown.
 */
function sinceThen({ next, steps, ...page }: EventsPage, { after, said }: EventsAsked, begun: number): EventsPage {
  const whole = { ...page, ...(next !== undefined ? { next } : {}), ...(steps !== undefined ? { steps } : {}) }
  if (after === undefined || (next ?? 0) > after) return after === undefined || after >= begun ? whole : { ...whole, anew: true }
  const at = page.events.findIndex(event => event.seq === after)
  return at < 0 ? { ...whole, anew: true } : { ...page, events: page.events.slice(said === true ? at : at + 1) }
}

/** Make a page of a log's lines. */
export const eventsPage = (lines: LinesBack, read: LogReader, asked: EventsAsked, begun = 0): EventsPage => sinceThen(wholePage(lines, read, asked), asked, begun)
function wholePage(lines: LinesBack, read: LogReader, asked: EventsAsked): EventsPage {
  const back: Row[] = []
  const told: Record<string, unknown> = {}
  /** The results on the page whose calls are still being read, by the tool's own call: until the line where the tool began, or the words that called it. */
  const open = new Map<unknown, Row>()
  let steps = 0, cost = 0, size = 0, full: number | undefined
  const page = (next?: number): EventsPage => ({
    events: back.reverse().map(({ event, calls, short }) => calls.length === 0 && short === undefined ? event : { ...event, data: { ...event.data, calls: calls.reverse(), ...(short ? { callsCut: true } : {}) } }),
    ...(next !== undefined ? { next } : {}), ...(steps > 0 ? { steps } : {}),
    ...(asked.before === undefined ? { now: standing({ ...byNow(told), context: told, todos: told.todos }) } : {}),
  })
  for (const { text, at } of lines) {
    const { place, events, tells = {}, within: inner } = read(text, at)
    // What the last line says of it stands.
    for (const [what, said] of Object.entries(tells)) if ((what !== 'model' && what !== 'level') || told.choice === undefined) told[what] ??= said
    // What stands at the place asked for or after it was read only to get there: it is not what this page costs.
    if (asked.before !== undefined && place !== undefined && place >= asked.before) continue
    if (inner?.began === true) open.delete(inner.tool)
    const ran = inner?.call !== undefined ? open.get(inner.tool) : undefined
    if (ran !== undefined) {
      // On a page that holds enough already, a call is still named.
      const call = cutBlock(inner!.call!, size > PAGE_MOST ? { ...asked, chars: 0 } : asked)
      ran.calls.push(call); size += JSON.stringify(call).length
    }
    for (const event of [...events].reverse()) {
      if (asked.before !== undefined && event.seq >= asked.before) continue
      if (event.type === 'assistant/message') open.clear()
      if (full !== undefined) { if (open.size === 0) return page(full); continue }
      const blocks = blocksOf(event), words = event.type === 'user/message'
        ? blocks.filter(block => block.type === 'text' || block.type === 'image')
        : blocks.filter(block => block.type === 'text')
      if (asked.said === true) {
        steps += blocks.filter(block => block.type === 'tool-call').length
        if (event.type === 'tool/result' || words.length === 0 || (event.type === 'user/message' && !SPEAKS.has(object(event.data.source).kind ?? 'user'))) continue
      }
      const shown = wordless(event) ? event : withBlocks(event, (asked.said === true ? words : blocks).map(block => cutBlock(block, asked)))
      const row: Row = { event: asked.said === true && steps > 0 ? { ...shown, steps } : shown, calls: [] }
      // The rest of a run that ended the page before this one is not what the first event here costs.
      if (back.length === 0) cost = 0
      back.push(row); steps = 0
      size += JSON.stringify(shown).length
      if (inner !== undefined) open.set(inner.tool, row)
      if (back.length < asked.limit && size <= PAGE_MOST) continue
      // What was called within a tool stands between its result and the words that called the tool: the page is read on to there.
      if (open.size === 0) return page(event.seq)
      full = event.seq
    }
    cost += text.length
    if (cost <= READ_MOST || place === undefined) continue
    // It has read enough. A result whose calls are not all read yet goes to the next page; with nothing newer on this one it has it to itself, and says that there may be more.
    const [first] = open.values()
    if (first === undefined) return page(full ?? place)
    const from = back.indexOf(first)
    if (from === 0) first.short = true
    const [next] = back.splice(from || 1)
    return page(next !== undefined ? next.event.seq + 1 : full ?? place)
  }
  return page(full)
}

/** The lines of a plain log. Read the line containing `before` whole. A limited preview omits a partial line at its older end. */
export function* plainLinesBack(path: string, before?: number, maxBytes = Infinity): Generator<{ text: string; at: number }> {
  const file = openSync(path, 'r')
  try {
    const { size } = fstatSync(file), ahead = Buffer.allocUnsafe(64 * 1024)
    let from = Math.min(size, before ?? size), held = Buffer.alloc(0)
    for (let at = from - 1; from > 0 && from < size;) {
      const got = readSync(file, ahead, 0, ahead.length, at), nl = ahead.subarray(0, got).indexOf(0x0a)
      if (nl >= 0 || got === 0) { from = nl >= 0 ? at + nl + 1 : size; break }
      at += got
    }
    // One byte beyond the window distinguishes a line starting at the boundary from part of a larger line.
    const oldest = Math.max(0, from - maxBytes), floor = Math.max(0, oldest - 1)
    for (;;) {
      const nl = held.lastIndexOf(0x0a)
      if (nl >= 0 || from === 0) {
        if (from + nl + 1 < oldest) return
        if (held.length > nl + 1) yield { text: held.subarray(nl + 1).toString('utf8'), at: from + nl + 1 }
        if (nl < 0) return
        held = held.subarray(0, nl)
        continue
      }
      // A line longer than a piece doubles the next: the whole of it is copied a few times, not once for every piece.
      if (from <= floor) return
      const piece = Buffer.allocUnsafe(Math.min(from - floor, Math.max(PIECE, held.length)))
      from -= piece.length
      if (readSync(file, piece, 0, piece.length, from) !== piece.length) return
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
  let cuts = known !== undefined && end !== undefined && end <= size && before(end).equals(known.last) ? known.cuts : []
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

/** Who spoke and under which number, from what is written with a message; nothing where nobody is named. */
const saidBy = (speaker: unknown, number: unknown): Partial<FromPage> => {
  const who = readSpeaker(speaker)
  return who ? { speaker: who, ...(typeof number === 'string' && OWNER_REQUEST_ID.test(number) ? { request_id: number } : {}) } : {}
}
/** How many of the sayings that wait a page has at most. */
const QUEUED_MOST = 50
const LOST_WHY = /^[a-z0-9_-]{1,40}$/i
const QUEUED_FROM_SET: ReadonlySet<unknown> = new Set(QUEUED_FROM_KINDS)
const queuedFromOf = (raw: unknown): QueuedFrom | undefined => {
  const rec = object(raw)
  if (!QUEUED_FROM_SET.has(rec.kind)) return undefined
  const name = typeof rec.name === 'string' ? rec.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64) : ''
  return { kind: rec.kind as QueuedFromKind, ...(name !== '' ? { name } : {}) }
}
const waiting = ({ text, at, request_id: number, cut, said, lost, why, from }: Record<string, unknown>): Waiting[] => {
  if (!count(at)) return []
  const validLost = typeof lost === 'string' && LOST_WHY.test(lost) ? { lost } : typeof why === 'string' && LOST_WHY.test(why) ? { why } : {}
  const validFrom = queuedFromOf(from)
  const validSaid = validFrom === undefined && typeof said === 'string' && OWNER_REQUEST_ID.test(said) ? said : undefined
  if (typeof text === 'string') {
    return [{
      text, at,
      ...(validFrom === undefined && typeof number === 'string' && OWNER_REQUEST_ID.test(number) ? { request_id: number } : {}),
      ...(cut === true ? { cut } : {}),
      ...(validSaid !== undefined ? { said: validSaid } : {}),
      ...(validFrom !== undefined ? { from: validFrom } : {}),
      ...validLost,
    }]
  }
  return validSaid !== undefined ? [{ said: validSaid, at, ...validLost }] : validFrom !== undefined ? [{ at, from: validFrom, ...validLost }] : []
}
/** What waits as a page has it: window-typed / owner / non-owner entries keep text (cut to `asked.chars` when given, stripped of window pictures); recallable owner entries keep `said` + `at` (+ optional `lost`, or `why` they still wait), non-owner entries carry `from` without `said`. What stands there twice under one number is there once, in read order. */
export const queuedOn = (
  waits: ReadonlyArray<Readonly<{ readonly text?: unknown; readonly lined?: unknown; readonly cut?: unknown; readonly said?: unknown; readonly request_id?: unknown; readonly at?: unknown; readonly lost?: unknown; readonly why?: unknown; readonly from?: unknown }>>,
  asked?: Pick<EventsAsked, 'chars'>,
): Waiting[] => {
  const seen = new Set<string>(), out: Waiting[] = []
  for (const item of waits) {
    if (out.length >= QUEUED_MOST) break
    const said = typeof item.said === 'string' ? item.said : typeof item.request_id === 'string' ? item.request_id : undefined
    if (said !== undefined && seen.has(said)) continue
    if (typeof item.text === 'string') {
      const stripped = stripWindowPictures(item.text, item.lined === true).text
      const cut = asked !== undefined
        ? { ...cutBlock({ type: 'text', text: stripped }, { chars: asked.chars, limit: 1 }), ...(item.cut === true ? { cut: true as const } : {}) }
        : { text: stripped, ...(item.cut === true ? { cut: true as const } : {}) }
      const [valid] = waiting({ ...cut, at: item.at, request_id: item.request_id, said: item.said, lost: item.lost, why: item.why, from: item.from })
      if (valid === undefined) continue
      if (said !== undefined) seen.add(said)
      out.push(valid)
      continue
    }
    const [valid] = waiting({ said, at: item.at, lost: item.lost, from: item.from })
    if (valid !== undefined) { if (said !== undefined) seen.add(said); out.push(valid) }
  }
  return out
}

/**
 * A page as another machine brings it (src/machine-asks.ts), built anew from the fields a page has: whatever else came with it, or
 * has another form, does not go to the owner.
 * @returns undefined when it is no page.
 */
export function readEventsPage(value: unknown): EventsPage | undefined {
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
      if (type === 'user/message') return { type, ...at, data: { content: content(data.content), ...(source.kind === undefined ? {} : { source: { ...words(source, 'kind'), ...(source.command === true ? { command: true } : {}), ...saidBy(source.speaker, source.request_id) } }) } }
      if (type === 'assistant/message') return { type, ...at, data: { message: { role: 'assistant', content: content(message.content) } } }
      if (type === 'tool/result') return { type, ...at, data: { message: { role: 'tool', ...words(message, 'toolCallId'), ...(message.isError === true ? { isError: true } : {}), content: content(message.content) } } }
      throw new TypeError('no event')
    }), ...counts(page, 'next', 'steps'), ...(page.anew === true ? { anew: true } : {}), ...(page.now !== undefined ? { now: standing(page.now) } : {}), ...(Array.isArray(page.queued) ? { queued: queuedOn(page.queued.map(object)) } : {}) }
  } catch { return undefined }
}

/** Whose words a DSH message is: the kind of its source, and who spoke, with the number it was sent under, when they came from outside and that was said. */
export function sourceShown(source: unknown): { readonly kind: string } & Partial<FromPage> | undefined {
  const { kind, speaker, requestId } = object(source)
  return typeof kind !== 'string' ? undefined : { kind, ...saidBy(speaker, requestId) }
}

/** The same as the host says of a session it has loaded. An effort that nobody chose is not told, and a new turn begins without to-dos. */
const dshTells = (type: unknown, data: Record<string, unknown>): Tells => {
  if (type === 'assistant/message') return { used: sum(object(data.usage), 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens') }
  if (type === 'request/context') return { window: data.contextWindow }
  if (type === 'todo/write' || type === 'turn/start') return { todos: data.todos ?? [] }
  if (type !== 'model/selection' && type !== 'request/header') return {}
  const header = object(data.header), { model, reasoningEffort } = type === 'request/header' ? object(header.config) : data
  return { choice: { model, effort: object(header.adapterDefaults).reasoningEffort === true ? undefined : reasoningEffort } }
}
/**
 * How a turn broke off: the host's own code for what failed, `max-tokens` when the model had said as much as it may, `interrupted` when the host went down in
 * the middle of it. Nothing of one that ended by itself or was stopped.
 */
export function brokeOff(reason: unknown): string | undefined {
  const { kind, error, reason: by } = object(reason), { code } = object(error)
  if (kind === 'error') return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) ? code : 'error'
  if (kind === 'interrupted' || (kind === 'aborted' && object(by).kind === 'disposed')) return 'interrupted'
  return kind === 'max-tokens' ? kind : undefined
}
const makeDshLine = (includeMessageId = false): LogReader => (line, shift) => {
  const event = rowOf(line), { type, time, surfaceOp } = event, data = object(event.data), message = object(data.message)
  if (typeof event.seq !== 'number') return { events: [] }
  const seq = event.seq + shift
  const tells = dshTells(type, data), at = { seq, ...(typeof time === 'number' ? { time } : {}) }
  if (type === 'tool/ptc-dispatch') return { place: seq, events: [], within: { tool: data.rootCallId, call: {
    id: String(data.subCallId), name: String(data.name), arguments: JSON.stringify(data.arguments ?? {}), ...(data.isError === true ? { isError: true } : {}),
  } } }
  if (type === 'tool/call') return { place: seq, events: [], within: { tool: data.callId, began: true } }
  if (type === 'turn/start') return { place: seq, tells, events: [{ type, ...at, data: count(data.turn) ? { turn: data.turn } : {} }] }
  if (type === 'turn/end') {
    // Why it ended, of one that was stopped by whom, and of one that failed the host's code for it. What a failure says in words stays in the log.
    const { kind, reason } = object(data.reason), by = object(reason).kind
    return { place: seq, tells, events: [{ type, ...at, data: { ...(count(data.turn) ? { turn: data.turn } : {}), reason: { kind: String(kind), ...(typeof by === 'string' ? { reason: { kind: by } } : {}), ...(kind === 'error' ? { code: brokeOff(data.reason) } : {}) } } }] }
  }
  // The files its tool `present` handed over.
  if (type === 'deliverables/presented') {
    const files = (Array.isArray(data.files) ? data.files : []).slice(0, 100).map(object).flatMap(({ path, description }) => typeof path !== 'string' || path === '' ? [] : [{ path, ...(typeof description === 'string' && description !== '' ? { description: description.slice(0, 2000) } : {}) }])
    return { place: seq, tells, events: files.length === 0 ? [] : [{ type, ...at, data: { files } }] }
  }
  // Besides what was said and done, a log has copies of it that the host made for the model: shorter, or many in one.
  if ((type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result') || (surfaceOp !== undefined && surfaceOp !== 'append')) return { place: seq, events: [], tells }
  const content = blocks(type === 'user/message' ? data.content : message.content), source = sourceShown(data.source)
  return { place: seq, tells, ...(type === 'tool/result' ? { within: { tool: message.toolCallId } } : {}), events: content.length === 0 && type !== 'tool/result' ? [] : [{
    type, ...at,
    data: type === 'user/message' ? { ...(includeMessageId && typeof data.id === 'string' ? { id: data.id } : {}), content, ...(source === undefined ? {} : { source }) }
      : { message: type === 'assistant/message' ? { role: 'assistant', content } : { role: 'tool', toolCallId: String(message.toolCallId), ...(message.isError === true ? { isError: true } : {}), content } },
  }] }
}
const dshLine: LogReader = makeDshLine(false)
const dshLineWithId: LogReader = makeDshLine(true)
const placeOf = (line: string): number | undefined => dshLine(line, 0).place

/**
 * One log that a DSH session's history stands in. A log can be cut at its last compaction: of what stood before, it then has only what people said and what
 * the host still needs, and its lines are numbered anew. The log as it was stays beside the sessions, in `session-cut-backups/<session>/`: for each cut a
 * whole copy (`….bak`) and a small file that says of the log before and after how many events it had and what its bytes were (`….meta.json`).
 */
interface Part {
  readonly path: string
  /** Its places that count. What stands before them is read in the part that comes next, the one this was cut from. */
  readonly from: number
  readonly to?: number
  /** Where the copy that would go on is not to be had. */
  readonly ends?: number
  /** What a place in it is counted on by, so that an event keeps the number it had before the cut. */
  shift: number
}
/** How much of a log may be read to find where another was cut from it. */
const SEEK_MOST = 4 * READ_MOST
const HISTORIES_MOST = 64
const histories = new Map<string, { readonly as: string; readonly parts: readonly Part[] }>()
const linesIn = (path: string, before?: number): LinesBack => basename(path).includes('.zstd') ? packedLinesBack(path, before) : plainLinesBack(path)

/** The last compaction of a log, or the last before a place in it. */
function compactionIn(path: string, before?: number): { readonly at: number; readonly name: unknown } | undefined {
  let read = 0
  for (const { text } of linesIn(path, before)) {
    if (text.includes('"compaction/summary"')) {
      const { type, seq, data } = rowOf(text)
      if (type === 'compaction/summary' && count(seq) && !(seq >= before!)) return { at: seq, name: object(data).compactionId }
    }
    if ((read += text.length) > SEEK_MOST) return undefined
  }
  return undefined
}

/** Whether a log begins with the bytes that a cut left, whatever was written on to it since. */
function madeBy(path: string, bytes: unknown, hash: unknown): boolean {
  if (!count(bytes) || bytes === 0 || typeof hash !== 'string') return false
  const file = openSync(path, 'r'), held = Buffer.allocUnsafe(Math.min(PIECE, bytes)), seen = createHash('sha256')
  try {
    for (let at = 0; at < bytes;) {
      const got = readSync(file, held, 0, Math.min(held.length, bytes - at), at)
      if (got === 0) return false
      seen.update(held.subarray(0, got)); at += got
    }
  } finally { closeSync(file) }
  return seen.digest('hex') === hash
}

/**
 * The logs that hold a session's history, its own first and from there on back. What was found stands until the log is another file or something was cut again, so
 * that a copy which cannot be read for a while changes no number; what could not be read at first is looked for each time, and the log is then read as far as it goes.
 */
function historyOf(path: string): readonly Part[] {
  const folder = join(dirname(path), '..', '..', '..', 'session-cut-backups', basename(dirname(path)))
  let names: string[]
  try { names = readdirSync(folder).sort() } catch { return [{ path, from: 0, shift: 0 }] }
  const as = [statSync(path, { bigint: true }).ino, ...names].join(' '), known = histories.get(path)
  histories.delete(path)
  if (known?.as === as) { histories.set(path, known); return known.parts }
  const cuts = names.filter(name => name.endsWith('.meta.json')).reverse(), parts: Part[] = []
  let sure = true
  /**
   * Where a log was cut, and where that stands in the copy made before. A cut that was undone is none: the log then has what the copy ends with in the same
   * place, or has another compaction there. Without the copy its bytes tell it.
   */
  const cutOf = (log: string): { readonly from: number; readonly copy?: string; readonly to?: number } | undefined => {
    for (let cut = cuts.shift(); cut !== undefined; cut = cuts.shift()) {
      try {
        const { afterEvents, beforeBytes, afterBytes, afterSha256 } = object(JSON.parse(readFileSync(join(folder, cut), 'utf8')))
        const here = count(afterEvents) ? compactionIn(log, afterEvents) : undefined, copy = join(folder, cut.replace(/\.meta\.json$/, '.bak'))
        if (here === undefined) continue
        let there: typeof here | undefined
        try { if (statSync(copy).size === beforeBytes) there = compactionIn(copy) } catch { /* It is not to be had, as one of another size is not. */ }
        if (there === undefined) { if (madeBy(log, afterBytes, afterSha256)) return { from: here.at } }
        else if (there.name === here.name && there.at > here.at) return { from: here.at, copy, to: there.at }
      } catch { sure = false }
    }
    return undefined
  }
  for (let log: string | undefined = path, to: number | undefined; log !== undefined;) {
    const cut = cutOf(log)
    parts.push({ path: log, from: cut?.copy === undefined ? 0 : cut.from, ...(to !== undefined ? { to } : {}), ...(cut !== undefined && cut.copy === undefined ? { ends: cut.from } : {}), shift: 0 })
    log = cut?.copy; to = cut?.to
  }
  for (let n = parts.length - 2; n >= 0; n--) parts[n]!.shift = parts[n + 1]!.shift + parts[n + 1]!.to! - parts[n]!.from
  if (sure && parts.at(-1)!.ends === undefined) histories.set(path, { as, parts })
  if (histories.size > HISTORIES_MOST) for (const [oldest] of histories) { histories.delete(oldest); break }
  return parts
}

/** What stands where the older part of a log is not to be had. */
const elsewhere = (path: string, seq: number, time?: unknown): string => JSON.stringify({
  type: 'user/message', seq, time, data: { content: [{ type: 'text', text: `更早的内容在备份里，现在读不到：session-cut-backups/${basename(dirname(path))}` }], source: { kind: 'host' } },
})
/** The lines of a DSH session's history, each with what its number is counted on by. A copy that cannot be read to its beginning ends it there. */
function* dshLinesBack(path: string, before = Infinity, parts = historyOf(path)): Generator<{ text: string; at: number }> {
  for (const [n, { path: log, from, to = Infinity, ends, shift }] of parts.entries()) {
    const upTo = Math.min(to, before - shift)
    if (upTo <= from) continue
    let last = upTo
    try {
      for (const { text } of linesIn(log, upTo === Infinity ? undefined : upTo)) {
        const place = from > 0 || to < Infinity || ends !== undefined ? placeOf(text) : undefined
        if (place !== undefined && place < from) break
        if (place !== undefined && place >= to) continue
        last = place ?? last
        yield { text: place !== undefined && place === ends ? elsewhere(path, place, rowOf(text).time) : text, at: shift }
      }
    } catch (error) {
      if (n === 0) throw error
      if (last > 0) yield { text: elsewhere(path, last - 1), at: shift }
      return
    }
  }
}
/** What the number of an event in a DSH session's own log is counted on by for the one it has on a page. */
export const dshShift = (path: string): number => historyOf(path)[0]!.shift
/** A page of a DSH session's log, whose lines are numbered. */
export const dshEventsPage = (path: string, asked: EventsAsked): EventsPage => {
  const parts = historyOf(path), { from, shift } = parts[0]!
  return eventsPage(dshLinesBack(path, asked.before, parts), asked.messageId === true ? dshLineWithId : dshLine, asked, from + shift)
}

/** The events of a DSH session from the last to the first: those a loaded one holds, or those of a log as far back as one page may go and as `ms` allow. */
function* dshEventsBack(from: IndexedEvents | string, ms: number): Generator<Record<string, unknown>> {
  if (typeof from !== 'string') { for (let at = from.length - 1; at >= 0; at--) yield object(from.at(at)); return }
  const until = Date.now() + ms
  let read = 0
  for (const { text, at } of dshLinesBack(from)) {
    const row = rowOf(text)
    yield at === 0 ? row : { ...row, seq: row.seq as number + at }
    if ((read += text.length) > READ_MOST || Date.now() > until) return
  }
}
/** What a host writes down only while a turn goes on. (A result it may write down again between two, cut short for the model.) */
const GOES_ON: ReadonlySet<unknown> = new Set(['turn/start', 'step/start', 'tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'])
/** How the last turn of a DSH session broke off (`brokeOff`), when, and after which words to it: their `seq`, when they stand no further back than a log is read. */
export interface BrokenOff { readonly code: string; readonly at: number; readonly after?: number }
/** Message sources that count as a person speaking (clearing a prior unanswered `ask_user_question`). */
const PERSON_SPOKE: ReadonlySet<unknown> = new Set(['user', 'user-question-reply', 'a2a-owner-proxy'])
/** Log events that represent an `ask_user_question` call; the newest one decides whether the last ask went unanswered. */
const ASK_EVENTS: ReadonlySet<unknown> = new Set(['tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'])
/**
 * What a DSH session itself said last, no more than `most` characters of it (none are looked for with 0), and how its last turn broke off, when it did and no
 * other has begun. A log is not looked through for longer than `ms`. It is read of a session that is not loaded: a turn without an end is one in whose middle
 * the host went down.
 */
export function dshLast(from: IndexedEvents | string, most: number, ms = Infinity): { readonly said?: { readonly text: string; readonly at: number }; readonly failed?: BrokenOff; readonly unanswered?: { readonly what: string; readonly at: number } } {
  let said: { text: string; at: number } | undefined, code: string | undefined, at = 0, after: number | undefined, newest = 0, over = false
  let unanswered: { what: string; at: number } | undefined, askOver = most === 0, seen = 0
  for (const { type, seq, time, data } of dshEventsBack(from, ms)) {
    const rec = object(data), { message, reason, source } = rec, when = count(time) ? time : 0
    newest ||= when
    if (most > 0 && said === undefined && type === 'assistant/message' && when > 0) {
      const text = blocks(object(message).content).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
      if (text !== '') said = { text: [...text].slice(0, most).join(''), at: when }
    }
    if (!over) {
      if (type === 'turn/end') { code = brokeOff(reason); at = when; over = code === undefined }
      else if (code === undefined && typeof from === 'string' && GOES_ON.has(type)) { code = 'interrupted'; at = newest }
      if (type === 'turn/start') over = true
      else if (type === 'user/message' && after === undefined && count(seq) && SPEAKS.has(object(source).kind ?? 'user')) after = seq
    }
    if (!askOver) {
      if (++seen > 2000 || (type === 'user/message' && PERSON_SPOKE.has(object(source).kind ?? 'user')) || (type === 'turn/end' && object(reason).kind === 'aborted' && object(object(reason).reason).kind === 'user')) askOver = true
      else if (ASK_EVENTS.has(type) && rec.name === 'ask_user_question') {
        askOver = true
        if (type === 'tool/ptc-dispatch' && rec.isError === true && object(rec.error).code === 'ASK_ABORTED') {
          const what = questionLine(Array.isArray(object(rec.arguments).questions) ? object(rec.arguments).questions as ReadonlyArray<{ readonly question?: unknown }> : [])
          if (what !== '' && (when || newest) > 0) unanswered = { what, at: when || newest }
        }
      }
    }
    if (over && askOver && (said !== undefined || most === 0)) break
  }
  return { ...(said === undefined ? {} : { said }), ...(code === undefined ? {} : { failed: { code, at, ...(after === undefined ? {} : { after }) } }), ...(unanswered === undefined ? {} : { unanswered }) }
}

type EventsOf = (row: Record<string, unknown>, at: number) => readonly PageEvent[]
/** What a command in Claude Code, or a line for the shell, leaves in its log, without the marks and the colours around it: the words it was typed in, or those that its user was `told`. */
function commandIn(text: string): { readonly words: string; readonly told: boolean } | undefined {
  const of = (mark: string): string => new RegExp(`<${mark}>([^]*?)</${mark}>`).exec(text)?.[1] ?? ''
  if (/^<(local-command|bash)-std(out|err)>/.test(text)) return { words: [...text.matchAll(/<((?:local-command|bash)-std(?:out|err))>([^]*?)<\/\1>/g)].map(([, , words = '']) => words).join('\n').replace(/\x1b\[[0-9;]*m/g, '').trim(), told: true }
  if (text.startsWith('<bash-input>')) return { words: `!${of('bash-input')}`, told: false }
  return /^<command-(name|message)>/.test(text) ? { words: `${of('command-name')} ${of('command-args')}`.trim(), told: false } : undefined
}
const claudeCodeEvents: EventsOf = (row, at) => {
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
  // Where it put the pictures of the row before, or that a command comes next, said to the model: the pictures themselves stand in that row, the command in its own.
  if (isMeta === true && said.length > 0 && said.every(({ text }) => typeof text === 'string' && /^(\[Image: source: |<local-command-caveat>)/.test(text))) return []
  // What a plan brings is marked as the host's own is, and only its turn says whose it was. That its user ended a turn it says in words nobody typed.
  const from = said.length === 1 && /^\[Request interrupted by user( for tool use)?\]$/.test(String(said[0]!.text)) ? 'host' : kind === 'human' ? 'user' : typeof kind === 'string' ? kind : row.isCompactSummary === true ? 'host' : isMeta !== true ? 'user' : row.turnOrigin === 'scheduled' ? 'schedule' : 'host'
  const command = from === 'user' && said.length === 1 ? commandIn(String(said[0]!.text)) : undefined, shown = command === undefined ? said : command.words === '' ? [] : [{ type: 'text', text: command.words }]
  return [
    ...results.map((part, n): PageEvent => ({ type: 'tool/result', seq: at + n, ...time, data: { message: { role: 'tool', toolCallId: String(part.tool_use_id), ...(part.is_error === true ? { isError: true } : {}), content: blocks(typeof part.content === 'string' ? [{ type: 'text', text: part.content }] : part.content) } } })),
    ...(shown.length === 0 ? [] : [{ type: 'user/message', seq: at + results.length, ...time,
      data: { content: shown, source: command === undefined ? { kind: from } : command.told ? { kind: 'host' } : { kind: from, command: true } } } satisfies PageEvent]),
  ]
}

/** Antigravity writes a step to a line and numbers them: the results of a step's calls are the steps right after it, in their order. */
const antigravityEvents: EventsOf = (row, at) => {
  const { step_index: step, type } = row, text = [row.content, type === 'PLANNER_RESPONSE' ? undefined : row.error].find(words => typeof words === 'string' && words !== '') as string | undefined ?? ''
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
  const content = blocks([{ type: 'text', text: typed ?? text }, ...(typed !== undefined && Array.isArray(row.media) ? row.media.map(() => ({ type: 'image' })) : [])])
  return content.length === 0 ? [] : [{ type: 'user/message', ...event, data: { content, source: { kind: typed === undefined ? 'host' : 'user' } } }]
}

const EVENTS_OF: Readonly<Record<string, EventsOf>> = { 'claude-code': claudeCodeEvents, antigravity: antigravityEvents }

/**
 * An answer names its model and says what the conversation takes. Words the program itself puts in the session's mouth name none. When its user has chosen another model or level the
 * program says so in a row of its own, before the next answer.
 */
const claudeCodeTells = (row: Record<string, unknown>): Tells => {
  const { model, usage, content } = object(row.message)
  if (row.type === 'user' && row.isSidechain !== true && typeof content === 'string') {
    const { name, effort } = choiceSaid(/^<local-command-stdout>((?:Set|Effort) .*?)(?:\n[^]*)?<\/local-command-stdout>$/.exec(content.replace(/\x1b\[[0-9;]*m/g, ''))?.[1] ?? '') ?? {}
    return { ...(name === undefined ? {} : { model: modelOf(name) }), ...(effort === undefined ? {} : { level: effort }) }
  }
  if (row.type !== 'assistant' || row.isSidechain === true || model === '<synthetic>') return {}
  const list = (Array.isArray(content) ? content : []).map(object).find(part => part.name === 'TodoWrite')
  return { choice: { model, effort: row.effort }, used: sum(object(usage), 'input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'), todos: object(list?.input).todos }
}
/** A model and an effort that were chosen in the window of a Claude Code session. At work nothing in its log says so. */
export interface Chosen {
  readonly model: unknown; readonly effort?: unknown
  /** Somebody named the effort: it does not just come with the model. */
  readonly named?: boolean
  /** The place in the log from which on this counts. */
  readonly from: number
  /** Whether its user has said something since, and whether an answer was made with this model. */
  readonly said?: boolean; readonly took?: boolean
}
/**
 * What stands of such a choice by now, with what its user has changed of it since, for the next time. Nothing once the answers say more: one to words that came after it, or one that was
 * made with another model after this one had answered. Until then they may still be made with what it had before.
 */
export function choiceSince(path: string, { from, ...chosen }: Chosen): Chosen | undefined {
  const rows: Array<Record<string, unknown>> = []
  let end: number | undefined
  for (const { text, at } of plainLinesBack(path)) {
    const row = rowOf(text)
    // The last line may be in the middle of being written.
    end ??= Object.keys(row).length === 0 ? at : at + Buffer.byteLength(text) + 1
    if (at < from) break
    rows.push(row)
  }
  let { model, effort, named = false, said = false, took = false } = chosen
  for (const row of rows.reverse()) {
    const { choice, model: other, level } = claudeCodeTells(row)
    if (choice !== undefined) {
      if (said || (took && choice.model !== model)) return undefined
      took ||= choice.model === model
    } else if (other !== undefined || level !== undefined) {
      took &&= (other ?? model) === model;
      ({ model, effort } = byNow({ choice: { model, effort }, model: other, level: level ?? (named ? effort : undefined) }))
      named = effort !== undefined && (named || level !== undefined)
    }
    said ||= row.type === 'user' && claudeCodeEvents(row, 0).some(({ type, data }) => type === 'user/message' && object(data.source).kind !== 'host')
  }
  return { model, effort, named, said, took, from: end ?? from }
}
/** Its models have the effort in their name. */
const antigravityTells = (row: Record<string, unknown>): Tells => {
  if (row.type !== 'PLANNER_RESPONSE') return {}
  const { steps } = object((Array.isArray(row.tool_calls) ? row.tool_calls : []).map(object).find(call => call.name === 'update_steps')?.args)
  return {
    choice: typeof row.model === 'string' ? { model: row.model } : undefined, used: sum(row, 'input_tokens', 'cache_read_tokens', 'output_tokens'),
    todos: Array.isArray(steps) ? steps.map(object).map(({ title, status }) => ({ content: title, status: status === 'done' ? 'completed' : status })) : undefined,
  }
}

/** Claude Code wraps inbox-delivered messages in a peer envelope; strip it to recover the inner prompt text. */
const PEER_PREFIX = 'Another Claude session sent a message:\n'
const PEER_SUFFIX = '\n\nThis came from another Claude session'
function unwrapPeerPrompt(text: string): string | undefined {
  const end = text.lastIndexOf(PEER_SUFFIX)
  return text.startsWith(PEER_PREFIX) && end > PEER_PREFIX.length ? text.slice(PEER_PREFIX.length, end) : undefined
}

/** Words that went to a session, as one text. */
const wordsIn = (event: PageEvent): string => blocksOf(event).map(block => block.text ?? '').join('\n')
const saidByPerson = (event: PageEvent): boolean => event.type === 'user/message' && object(event.data.source).kind === 'user'
/** What a person said: with who spoke, where that is known, and each picture in place of where it lies on that machine. */
const spoken = (event: PageEvent, whose: EventsAsked['whose']): PageEvent => {
  const { kind } = object(event.data.source), inner = kind === 'peer' ? unwrapPeerPrompt(wordsIn(event)) : undefined
  if (event.type !== 'user/message' || (kind !== 'user' && inner === undefined)) return event
  const from = whose?.(event.seq), { lined, ...known } = from ?? {}
  if (inner !== undefined) {
    return from === undefined ? event : { ...event, data: { ...event.data, content: [{ type: 'text', text: inner }], source: { kind: 'user', ...known } } }
  }
  const content = blocksOf(event).flatMap((block): Block[] => {
    const said = String(block.text ?? ''), { text, images } = stripWindowPictures(said, lined)
    return text === said ? [block] : [...(text === '' ? [] : [{ ...block, text }]), ...Array.from({ length: images }, (): Block => ({ type: 'image' }))]
  })
  return { ...event, data: { ...event.data, content, ...(from === undefined ? {} : { source: { kind: 'user', ...known } }) } }
}
/** What its program says by itself comes in a tag of its own, and a command is none of the words. */
const NOT_WORDS = /^(?:<[a-z]+(?:-[a-z]+)+[\s>]|[/!])/
/** Whether several sayings were put into one row: it names the others. */
const isSeveral = (row: Readonly<Record<string, unknown>>): boolean => Array.isArray(row.mergedSendUuids) && row.mergedSendUuids.length > 0
/**
 * What people said to Claude Code that it has not read yet, the oldest first. Its log says what came in and, of most, what became of it: taken up in the
 * middle of a turn it is taken out by name, and the words stand in a row of their own kind, at times only one of the two; as the next turn they stand in a
 * row like any other, at times several in one. When somebody takes the line back into the box, nothing waits any more. The prompt of a timer comes in like
 * the words of a person: it is told by the row it had before, and left out unless `all` is asked for, as is what comes in a tag of its own.
 */
function claudeCodeWaits(path: string, before?: number, all = false): WaitsInLog {
  const waits: WaitsInLog = [], met = new Map<string, { out: number; amid: number; next: number; readonly late: WaitsInLog }>(), together: string[] = [], timers = new Set<string>()
  let cost = 0
  const its = (words: string) => { const known = met.get(words.trim()) ?? { out: 0, amid: 0, next: 0, late: [] }; met.set(words.trim(), known); return known }
  for (const { text, at: place } of plainLinesBack(path, before)) {
    if ((cost += text.length) > READ_MOST) break
    if (!text.includes('"queue-operation"') && !text.includes('"type":"user"') && !text.includes('"queued_command"')) continue
    const row = rowOf(text), { type, operation, content } = row, attachment = object(row.attachment)
    if (type === 'queue-operation') {
      if (operation === 'popAll') break
      if (typeof content !== 'string') continue
      if (operation === 'remove') its(content).out++
      const at = Date.parse(String(row.timestamp)), of = its(content)
      if (operation !== 'enqueue' || (!all && NOT_WORDS.test(content)) || !count(at)) continue
      // Of the same words said more than once those that came first are gone: what is left are the last of them.
      of.late.push({ text: content, at, place })
      if (of.next > 0) of.next--
      else if (of.out + of.amid > 0) { of.out = Math.max(0, of.out - 1); of.amid = Math.max(0, of.amid - 1) }
      else if (!together.some(one => one.includes(`\n${content.trim()}\n`))) waits.push(of.late.shift()!)
    } else if (row.isSidechain !== true && (type === 'user' || attachment.type === 'queued_command')) {
      const said = type === 'user' ? object(row.message).content : attachment.prompt
      const words = typeof said === 'string' ? said : (Array.isArray(said) ? said : []).map(object).flatMap(part => part.type === 'text' ? [String(part.text)] : []).join('\n')
      its(words)[type === 'user' ? 'next' : 'amid']++
      if (isSeveral(row)) together.push(`\n${words}\n`)
      if (row.isMeta === true) timers.add(words.trim())
    }
  }
  return waits.filter(({ text }) => all || !timers.has(text.trim())).sort((one, other) => one.place - other.place)
}
/** What waits in a harness log, the oldest first, with the place in the log where it came in. */
type WaitsInLog = Array<{ readonly text: string; readonly at: number; readonly place: number }>
/** What waits for a session of another harness that is at work, or did when its log was only so long, by the harness; none where its log does not say it. */
export const waitsOf: Readonly<Record<string, (path: string, before?: number, all?: boolean) => WaitsInLog>> = { 'claude-code': claudeCodeWaits }

/**
 * What a log tells of words on their way to its session: they `came` into its line, or stand there as said, by a `person` or via `peer` inbox, and after
 * they `waited` in the line or not. What it does not say is undefined.
 */
export interface WordStep { readonly place: number; readonly at: number; readonly text?: string | undefined; readonly came?: boolean; readonly person?: boolean; readonly peer?: boolean; readonly waited?: boolean | undefined; /** Codex read it beside a tool's result, out of a hook of ours. */ readonly hooked?: boolean; /** The number Codex has it under from whoever sent it. */ readonly key?: string }
/** How Claude Code says where the words of a row come from. Those of several sayings are nobody's own. */
const WAITED: Readonly<Record<string, boolean>> = { queued: true, typed: false, suggestion_accepted: false }
/** The number of a person's words in a row of Codex, in either form of its history. */
const keyOf = ({ client_id: id, item }: Record<string, unknown>): { readonly key?: string } => { const key = id ?? object(item).client_id; return typeof key === 'string' ? { key } : {} }
/** Those steps from a place in the log of another harness's session on, the oldest first; `end` is where to go on from the next time. */
export function wordSteps(harness: string, path: string, from: number): { readonly steps: readonly WordStep[]; readonly end: number } {
  const steps: WordStep[] = []
  let end: number | undefined
  if (harness === 'codex' || harness === 'pi-web') {
    const read = chatReader(harness)
    for (const { text: line, at } of plainLinesBack(path)) {
      const row = rowOf(line)
      end ??= Object.keys(row).length === 0 ? at : at + Buffer.byteLength(line) + 1
      if (at < from) break
      const entry = read(row)
      if (entry.role === 'user' && (entry.text !== undefined || (entry.images ?? 0) > 0)) steps.push({ place: at, at: entry.at ?? NaN, text: entry.text ?? '', person: true, ...(harness === 'codex' && saidInStep(object(row.payload)) !== undefined ? { hooked: true } : {}), ...keyOf(object(row.payload)) })
    }
    return { steps: steps.reverse(), end: end ?? from }
  }
  const events = EVENTS_OF[harness]!
  for (const { text: line, at } of plainLinesBack(path)) {
    const row = rowOf(line), { content } = row, time = Date.parse(String(row.timestamp ?? row.created_at))
    // The last line may be in the middle of being written.
    end ??= Object.keys(row).length === 0 ? at : at + Buffer.byteLength(line) + 1
    if (at < from) break
    if (row.type === 'queue-operation' && row.operation === 'enqueue') steps.push({ came: true, place: at, at: time, text: typeof content === 'string' ? content : undefined })
    if (isSeveral(row)) continue
    const waited = row.type === 'attachment' ? true : WAITED[String(row.promptSource)]
    for (const event of events(row, at)) {
      if (event.type !== 'user/message') continue
      if (object(event.data.source).kind === 'peer') {
        const inner = unwrapPeerPrompt(wordsIn(event))
        if (inner !== undefined) { steps.push({ place: event.seq, at: time, text: inner, person: false, peer: true, waited: true }); continue }
      }
      steps.push({ place: event.seq, at: time, text: wordsIn(event), person: saidByPerson(event), waited })
    }
  }
  return { steps: steps.reverse(), end: end ?? from }
}

/** A page of a log whose lines have no number of their own that lasts: where a line begins in the file is its number. */
const byPlace = (events: EventsOf, tells: (row: Record<string, unknown>) => Tells) => (path: string, asked: EventsAsked): EventsPage =>
  eventsPage(plainLinesBack(path, asked.before), (line, at) => { const row = rowOf(line); return { place: at, events: events(row, at).map(event => spoken(event, asked.whose)), tells: tells(row) } }, asked)

/** Timestamp from ISO string or positive safe integer ms. */
const chatInstant = (value: unknown): number | undefined => {
  const n = typeof value === 'string' ? Date.parse(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** Join shell argv arrays into a single readable command string. */
const joinShellCmd = (parts: readonly unknown[]): string => parts
  .filter((p): p is string => typeof p === 'string')
  .map(p => (/[\s"'$`\\]/.test(p) ? JSON.stringify(p) : p))
  .join(' ')

/** Extract the first file path mentioned in a Codex `apply_patch` body. */
const patchFilePath = (patch: string): string | undefined =>
  /^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$/m.exec(patch)?.[1]

/** Redact secrets in every JSON string leaf before serializing and on the serialized JSON so both inner quoted secrets and JSON key-value secrets are masked. */
const hideJson = (value: unknown): unknown =>
  typeof value === 'string' ? hideSecrets(value)
  : Array.isArray(value) ? value.map(hideJson)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideJson(v)]))
  : value

const hideJsonStringify = (value: unknown): string => hideSecrets(JSON.stringify(hideJson(value)))

const hideJsonText = (raw: string): string => {
  try { return hideJsonStringify(JSON.parse(raw)) } catch { return hideSecrets(raw) }
}

/** Normalize built-in Codex tool calls to standard names/arguments understood by the session UI; preserve unknown/MCP names. */
function codexToolCall(rawName: string, namespace: unknown, rawArgs: string, isCustom: boolean): { readonly name: string; readonly arguments: string } {
  const ns = typeof namespace === 'string' && namespace.trim() !== '' ? `${namespace.trim()}:` : ''
  const fullName = ns + rawName
  const parseObj = (): Record<string, unknown> | undefined => {
    try { const v = JSON.parse(rawArgs); return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined } catch { return undefined }
  }
  if (ns === '') {
    if (rawName === 'exec_command' || rawName === 'shell_command' || rawName === 'shell') {
      const obj = parseObj()
      if (obj !== undefined) {
        const cmd = typeof obj.command === 'string' ? obj.command
          : Array.isArray(obj.command) ? joinShellCmd(obj.command)
          : typeof obj.cmd === 'string' ? obj.cmd : undefined
        const { cmd: _c, ...rest } = obj
        const normalized = cmd !== undefined ? { ...rest, command: cmd } : obj
        return { name: 'bash', arguments: hideJsonStringify(normalized) }
      }
      return { name: 'bash', arguments: hideJsonText(rawArgs) }
    }
    if (rawName === 'apply_patch') {
      const obj = isCustom ? undefined : parseObj()
      const patch = typeof obj?.patch === 'string' ? obj.patch : typeof obj?.input === 'string' ? obj.input : rawArgs
      const filePath = typeof obj?.file_path === 'string' ? obj.file_path : patchFilePath(patch)
      return { name: 'edit', arguments: hideJsonStringify({ ...(filePath ? { file_path: filePath } : {}), patch }) }
    }
    if (rawName === 'read_file' || rawName === 'write_file') {
      const target = rawName === 'read_file' ? 'read' : 'write'
      const obj = parseObj()
      if (obj !== undefined && typeof obj.path === 'string' && obj.file_path === undefined) {
        const { path: filePath, ...rest } = obj
        return { name: target, arguments: hideJsonStringify({ file_path: filePath, ...rest }) }
      }
      return { name: target, arguments: hideJsonText(rawArgs) }
    }
    if (rawName === 'grep_files') return { name: 'grep', arguments: hideJsonText(rawArgs) }
    if (rawName === 'list_dir' || rawName === 'glob_files') return { name: 'glob', arguments: hideJsonText(rawArgs) }
    if (rawName === 'update_plan') {
      const obj = parseObj()
      if (obj !== undefined && Array.isArray(obj.plan)) {
        const todos = obj.plan.map(object).flatMap(({ step, status }) => typeof step === 'string' ? [{ content: step, status: typeof status === 'string' ? status : 'pending' }] : [])
        return { name: 'todo_write', arguments: hideJsonStringify({ todos }) }
      }
    }
    if (isCustom && rawName === 'exec') {
      return { name: 'exec', arguments: hideJsonStringify({ code: rawArgs }) }
    }
  }
  return { name: fullName, arguments: hideJsonText(rawArgs) }
}

/** Parse Codex `function_call_output` / `custom_tool_call_output` body into standard blocks + error flag. */
function codexToolOutput(raw: unknown, explicitError: boolean): { readonly content: Block[]; readonly isError: boolean } {
  let isError = explicitError
  if (typeof raw === 'string') {
    let text = raw
    if (raw.startsWith('{')) {
      try {
        const parsed = object(JSON.parse(raw))
        const meta = object(parsed.metadata)
        if (typeof parsed.output === 'string') text = parsed.output
        if (typeof meta.exit_code === 'number' && meta.exit_code !== 0) isError = true
      } catch { /* plain text output */ }
    }
    if (!isError && /^(?:Process exited with code [1-9]\d*|Exit code:\s*[1-9]\d*)/m.test(text)) isError = true
    const clean = hideSecrets(text)
    return { content: clean.trim() !== '' ? [{ type: 'text', text: clean }] : [], isError }
  }
  if (Array.isArray(raw)) {
    const out: Block[] = []
    for (const item of raw.map(object)) {
      if ((item.type === 'input_text' || item.type === 'output_text' || item.type === 'text') && typeof item.text === 'string') {
        const clean = hideSecrets(item.text)
        if (clean.trim() !== '') out.push({ type: 'text', text: clean })
      } else if (item.type === 'input_image' || item.type === 'image') {
        out.push({ type: 'image' })
      }
    }
    return { content: out, isError }
  }
  return { content: [], isError }
}

/** Extract Codex step events (`reasoning`, tool calls, tool outputs) from a `response_item` payload. Never emits `message` or `encrypted_content`. */
function codexStepEvents(payload: Record<string, unknown>, place: number, at: number | undefined, saidOnly: boolean): readonly PageEvent[] {
  const pt = payload.type
  const time = at !== undefined ? { time: at } : {}
  if (pt === 'function_call' || pt === 'custom_tool_call') {
    const isCustom = pt === 'custom_tool_call'
    const id = typeof payload.call_id === 'string' && payload.call_id !== '' ? payload.call_id : typeof payload.id === 'string' && payload.id !== '' ? payload.id : undefined
    const rawName = typeof payload.name === 'string' && payload.name !== '' ? payload.name : undefined
    if (id === undefined || rawName === undefined) return []
    if (saidOnly) return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: rawName, arguments: '' }] } } }]
    const rawArgs = isCustom
      ? (typeof payload.input === 'string' ? payload.input : payload.input === undefined || payload.input === null ? '' : JSON.stringify(payload.input))
      : typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments ?? {})
    const call = codexToolCall(rawName, payload.namespace, rawArgs, isCustom)
    return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: call.name, arguments: call.arguments }] } } }]
  }
  if (pt === 'local_shell_call') {
    const id = typeof payload.call_id === 'string' && payload.call_id !== '' ? payload.call_id : typeof payload.id === 'string' && payload.id !== '' ? payload.id : `shell-${place}`
    if (saidOnly) return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'bash', arguments: '' }] } } }]
    const action = object(payload.action)
    const cmd = Array.isArray(action.command) ? joinShellCmd(action.command) : typeof action.command === 'string' ? action.command : ''
    const args = hideJsonStringify({ command: cmd, ...(typeof action.working_directory === 'string' && action.working_directory !== '' ? { workdir: action.working_directory } : {}) })
    return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'bash', arguments: args }] } } }]
  }
  if (pt === 'web_search_call') {
    const id = typeof payload.id === 'string' && payload.id !== '' ? payload.id : `ws-${place}`
    if (saidOnly) return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'web_search', arguments: '' }] } } }]
    const action = object(payload.action)
    const isFetch = action.type === 'open_page' || action.type === 'find_in_page'
    const name = isFetch ? 'web_fetch' : 'web_search'
    const args = isFetch
      ? hideJsonStringify({ ...(typeof action.url === 'string' ? { url: action.url } : {}), ...(typeof action.pattern === 'string' ? { pattern: action.pattern } : {}) })
      : hideJsonStringify({ query: typeof action.query === 'string' ? action.query : Array.isArray(action.queries) ? action.queries.filter((q): q is string => typeof q === 'string').join(' ') : '' })
    return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: args }] } } }]
  }
  if (saidOnly) return []
  if (pt === 'reasoning') {
    const texts: string[] = []
    for (const part of (Array.isArray(payload.summary) ? payload.summary : []).map(object)) {
      if (typeof part.text === 'string' && part.text.trim() !== '') texts.push(part.text.trim())
    }
    if (texts.length === 0) {
      for (const part of (Array.isArray(payload.content) ? payload.content : []).map(object)) {
        if (typeof part.text === 'string' && part.text.trim() !== '') texts.push(part.text.trim())
      }
    }
    if (texts.length === 0) return []
    return [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: hideSecrets(texts.join('\n\n')) }] } } }]
  }
  if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
    const id = typeof payload.call_id === 'string' && payload.call_id !== '' ? payload.call_id : undefined
    if (id === undefined) return []
    const { content, isError } = codexToolOutput(payload.output, payload.is_error === true)
    return [{ type: 'tool/result', seq: place, ...time, data: { message: { role: 'tool', toolCallId: id, ...(isError ? { isError: true } : {}), content } } }]
  }
  return []
}

/** Codex session page with both visible messages and tool/reasoning steps; skips non-event/non-step lines before JSON.parse. */
const codexPage = (path: string, asked: EventsAsked): EventsPage => {
  const read = chatReader('codex')
  const saidOnly = asked.said === true
  return eventsPage(plainLinesBack(path, asked.before), (line, place) => {
    const isEvent = line.includes('"event_msg"')
    const isResp = !isEvent && line.includes('"response_item"')
    if (!isEvent && !isResp) return { place, events: [] }
    if (isResp && saidOnly && !line.includes('_call"') && !line.includes('"developer"')) return { place, events: [] }
    const row = rowOf(line), { at, role, text, images } = read(row)
    if (row.type === 'response_item' && role === undefined) {
      const payload = object(row.payload)
      const at = chatInstant(row.timestamp) ?? chatInstant(payload.completed_at_ms)
      return { place, events: codexStepEvents(payload, place, at, saidOnly) }
    }
    const imgCount = role === 'user' && typeof images === 'number' && images > 0 ? images : 0
    if (role === undefined || (text === undefined && imgCount === 0)) return { place, events: [] }
    const content: Block[] = [
      ...(text !== undefined ? [{ type: 'text', text }] : []),
      ...Array.from({ length: imgCount }, (): Block => ({ type: 'image' })),
    ]
    const event = { seq: place, ...(at !== undefined ? { time: at } : {}) }
    return { place, events: [role === 'user'
      ? spoken({ ...event, type: 'user/message', data: { content, source: { kind: 'user' } } }, asked.whose)
      : { ...event, type: 'assistant/message', data: { message: { role, content } } }] }
  }, asked)
}

/** Pi Web session page along the active parentId branch, including thinking, toolCall, and toolResult steps. */
const piWebPage = (path: string, asked: EventsAsked): EventsPage => {
  let parent: string | null | undefined
  const saidOnly = asked.said === true
  return eventsPage(plainLinesBack(path), (line, place) => {
    if (parent === null) return { place, events: [] }
    const row = rowOf(line)
    if (row.type === 'session' || typeof row.id !== 'string' || row.id === '') return { place, events: [] }
    if (parent !== undefined && row.id !== parent) return { place, events: [] }
    parent = typeof row.parentId === 'string' ? row.parentId : null
    if (row.type !== 'message') return { place, events: [] }
    const msg = object(row.message), at = chatInstant(msg.timestamp) ?? chatInstant(row.timestamp)
    const time = at !== undefined ? { time: at } : {}
    const rawParts = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content.map(object) : []
    if (msg.role === 'user') {
      const content = blocks(rawParts)
      return { place, events: content.length === 0 ? [] : [spoken({ type: 'user/message', seq: place, ...time, data: { content, source: { kind: 'user' } } }, asked.whose)] }
    }
    if (msg.role === 'assistant') {
      const mapped = rawParts.flatMap((part): Block[] => {
        if (part.type === 'thinking') {
          if (saidOnly) return []
          const txt = typeof part.thinking === 'string' ? part.thinking : typeof part.text === 'string' ? part.text : ''
          return txt.trim() !== '' ? [{ type: 'reasoning', text: hideSecrets(txt) }] : []
        }
        if (part.type === 'toolCall') {
          const id = typeof part.id === 'string' && part.id !== '' ? part.id : `pi-${place}`
          const name = typeof part.name === 'string' && part.name !== '' ? part.name : 'tool'
          const args = saidOnly ? '' : (typeof part.arguments === 'string' ? hideJsonText(part.arguments) : hideJsonStringify(part.arguments ?? {}))
          return [{ type: 'tool-call', id, name, arguments: args }]
        }
        return [part]
      })
      const content = blocks(mapped)
      return { place, events: content.length === 0 ? [] : [{ type: 'assistant/message', seq: place, ...time, data: { message: { role: 'assistant', content } } }] }
    }
    if (msg.role === 'toolResult') {
      if (saidOnly) return { place, events: [] }
      const toolCallId = typeof msg.toolCallId === 'string' && msg.toolCallId !== '' ? msg.toolCallId : undefined
      if (toolCallId === undefined) return { place, events: [] }
      const content = blocks(rawParts.map(part => part.type === 'text' && typeof part.text === 'string' ? { type: 'text', text: hideSecrets(part.text) } : part))
      return { place, events: [{ type: 'tool/result', seq: place, ...time, data: { message: { role: 'tool', toolCallId, ...(msg.isError === true ? { isError: true } : {}), content } } }] }
    }
    return { place, events: [] }
  }, asked)
}

/** A page of the log of another harness's session, by the harness. */
export const eventsPageOf: Readonly<Record<string, (path: string, asked: EventsAsked) => EventsPage>> = {
  'claude-code': byPlace(claudeCodeEvents, claudeCodeTells), antigravity: byPlace(antigravityEvents, antigravityTells),
  codex: codexPage, 'pi-web': piWebPage,
}
