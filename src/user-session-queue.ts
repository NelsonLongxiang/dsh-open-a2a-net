/**
 * The words that wait for a session, for its owner: which they are, and taking one back before the session has it (#951).
 * A loaded session keeps them in the host's inbox. Of one that is not loaded the host's list says what its log still holds, and
 * what was said to it since is kept by this plugin until it is loaded (src/kept-words.ts).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-queue
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { KeptWord } from './kept-words.ts'
import { isScheduledPrompt } from './node-self.ts'
import { sessionEventsView, type IndexedEvents, type SessionEventSource } from './session-events.ts'
import { queuedOn, sourceShown, type EventsAsked, type QueuedFrom, type Waiting } from './session-events-page.ts'
import { SESSION_ID_SHAPE } from './session-log-page.ts'
import { scanZstdFramesFromFd, TRANSCRIPT_MAX_DECOMPRESSED_BYTES, TRANSCRIPT_PAGE_CHARS_MAX, within } from './session-transcript.ts'
import { inboxQueue, ownerOnlySpeaker, type PromptIdempotency } from './user-sessions.ts'
import { OWNER_REQUEST_ID, readSpeaker, type OnBehalfOf, type OwnerAction } from './superagent/host/owner-delegate-scope.ts'

/** Maximum characters returned for non-owner queued message previews on `GET /__dsh_a2a/user/session`. */
export const QUEUED_OTHER_CHARS_MAX = 300

export interface QueuedWords {
  /** Names them for taking them back. */
  readonly key: string
  /** `next`: they begin a turn of their own. `now`: they go into the turn under way, or along with the next one that begins. */
  readonly when: 'next' | 'now'
  /** As the session will read them, with the line that says where they come from. */
  readonly text: string
  /** The text is longer. */
  readonly cut?: true
  /** Whose they are, as on a page of events. */
  readonly source?: ReturnType<typeof sourceShown>
  /** When they were put there. Not known of a session that is not loaded. */
  readonly at?: number
  /** The ticket of a superagent team they are about, or the request its router is to decide on. The team counts on the session to have them: they are not taken back alone. */
  readonly ticket?: string
}
/** How a team's words about a ticket or a request begin (src/superagent/host/cards.ts, executor.ts). What it remembers of them itself goes with a restart. */
const ABOUT = /^\[superagent[ a-z]*\] (?:ticket|eval) ([\w-]+)/

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value : []).map(object)
const eventsOf = (agent: unknown): IndexedEvents => sessionEventsView(object(agent).session as SessionEventSource | undefined)

/** The text of a message, as a person is shown it: of a picture or a file only that there is one. */
export const shownText = ({ content }: Readonly<Record<string, unknown>>): string => list(content).map(block => typeof block.text === 'string' ? block.text : `[${String(block.type)}]`).join('\n')

function row(key: string, when: QueuedWords['when'], message: Record<string, unknown>, at?: number): QueuedWords {
  const text = shownText(message), whose = sourceShown(message.source), ticket = whose?.kind === 'user' ? undefined : ABOUT.exec(text)?.[1]
  return { key, when, ...within(text, TRANSCRIPT_PAGE_CHARS_MAX), ...(whose === undefined ? {} : { source: whose }), ...(at !== undefined ? { at } : {}), ...(ticket !== undefined ? { ticket } : {}) }
}

/** When each of these messages came into the session's inbox, by its events. One that a turn took and put back came when it came first. */
function arrivals(events: IndexedEvents, ids: ReadonlySet<string>): ReadonlyMap<string, number> {
  const at = new Map<string, number>()
  for (let i = events.length - 1; i >= 0; i--) {
    const { type, time, data } = object(events.at(i))
    if (type === 'agent/inbox/spliced') for (const { id } of list(object(data).inserted)) if (ids.has(String(id))) at.set(String(id), Number(time))
  }
  return at
}

/** What the host's inbox holds for a session, in the order the session will have it. Undefined when the host does not show it. */
function inboxWords(agent: unknown): readonly QueuedWords[] | undefined {
  const now = inboxQueue(agent, 'nextStep'), next = inboxQueue(agent, 'nextTurn')
  if (now === undefined || next === undefined) return undefined
  const at = arrivals(eventsOf(agent), new Set(list([...now, ...next]).map(({ id }) => String(id))))
  const rows = (queue: readonly unknown[], when: QueuedWords['when']): readonly QueuedWords[] => list(queue).map(message => row(String(message.id), when, message, at.get(String(message.id))))
  return [...rows(now, 'now'), ...rows(next, 'next')]
}

/** The key of what is kept for a session that sleeps: a message has a number of its own, a line does not. Two lines that say the same have the same key. */
export const keptKey = (word: KeptWord): string => typeof word === 'string' ? `kept-${createHash('sha256').update(word).digest('hex').slice(0, 16)}` : String(word.id)

export interface QueueDeps {
  /** The session, when it is loaded. */
  agent(id: string): unknown
  joined(id: string): boolean
  /** What waits for one that is not loaded: in its log, by the host's list, and what is kept for it since. */
  stored(id: string): { readonly nextTurn: unknown; readonly nextStep: unknown }
  kept(id: string): readonly KeptWord[]
  /** Take one of these back. @returns false when it does not wait any more. */
  takeBack(id: string, words: QueuedWords): Promise<boolean>
  /** Record that an owner saying kept for a sleeping session was recalled (never stores text or hash). */
  noteRecalled?(id: string, said: string, delegateId: string | null): void
  /** Whether an owner saying kept for a sleeping session was already recalled by this delegate. */
  wasRecalled?(id: string, said: string, delegateId: string | null): boolean
}

/** What waits for a session of this host, in the order it will have it. Undefined when the host does not show it. */
export function wordsFor(deps: Pick<QueueDeps, 'agent' | 'stored' | 'kept'>, id: string): readonly QueuedWords[] | undefined {
  const agent = deps.agent(id)
  if (agent !== undefined) return inboxWords(agent)
  const { nextTurn, nextStep } = deps.stored(id)
  return [...inboxWords({ inbox: { nextTurn: list(nextTurn), nextStep: list(nextStep) } }) ?? [], ...deps.kept(id).map(word => row(keptKey(word), 'next', typeof word === 'string' ? { content: [{ text: word }] } : { ...word }))]
}

interface Answer { readonly status: number; readonly response: Record<string, unknown> }
const refuse = (status: number, code: string, error: string): Answer => ({ status, response: { ok: false, code, error } })

/** The list, or why there is none. */
export function ownerQueue(deps: QueueDeps, id: string): Answer & { readonly items?: readonly QueuedWords[] } {
  if (!SESSION_ID_SHAPE.test(id)) return refuse(400, 'id', 'id must be a session id (session-…)')
  if (deps.agent(id) === undefined && !deps.joined(id)) return refuse(404, 'unknown-session', 'no such session on this host')
  const items = wordsFor(deps, id)
  return items === undefined ? refuse(501, 'no-queue-api', 'this host does not show what waits for a session') : { status: 200, items, response: { ok: true, id, items } }
}

/** Who takes words back, and which. */
export interface TakeBack {
  readonly id: unknown
  readonly key: unknown
  readonly requestId: string | undefined
  readonly auditRequestId: string
  readonly delegateId: string | null
  readonly onBehalfOf: OnBehalfOf | undefined
}

/**
 * Take words back. The audit line is written before they are.
 * @param commit - writes an audit line; false when it could not.
 */
export async function takeOwnerWordsBack(deps: QueueDeps, idem: PromptIdempotency, asked: TakeBack, commit: (fields: Readonly<Record<string, unknown>>) => boolean): Promise<Answer> {
  const { key, requestId } = asked, id = String(asked.id)
  if (typeof key !== 'string' || !/^[!-~]{1,200}$/.test(key)) return refuse(400, 'key', 'key must be that of the words to take back')
  const use = JSON.stringify([id, key, asked.delegateId, asked.onBehalfOf?.id, asked.onBehalfOf?.name]), before = requestId === undefined ? undefined : idem.lookup(requestId)
  if (before !== undefined) return before.key === use ? { status: 200, response: { ...before.response, replayed: true } } : refuse(409, 'request-id-conflict', 'this request_id was used for other words')
  const queue = ownerQueue(deps, id), words = queue.items?.find(item => item.key === key)
  const gone = (): Answer => refuse(409, 'taken', 'no such words wait for this session: it has them by now, they were taken back, or there never were any')
  if (queue.items === undefined) return queue
  if (words === undefined) return gone()
  if (words.ticket !== undefined) return refuse(409, 'ticket', `a superagent team said these words about ${words.ticket}, and counts on the session to have them`)
  const audit = { action: 'queue-withdraw', target: id, key, request_id: asked.auditRequestId }
  if (!commit({ ...audit, phase: 'accepted', outcome: 'withdrawn' })) return refuse(503, 'audit', 'nothing was taken back: the audit line could not be written')
  try {
    if (!await deps.takeBack(id, words)) { commit({ ...audit, phase: 'refused', outcome: 'refused', code: 'taken' }); return gone() }
  } catch (error) {
    commit({ ...audit, phase: 'failed', outcome: 'withdraw-failed', code: 'withdraw-failed' })
    return refuse(500, 'withdraw-failed', `the words could not be taken back: ${error instanceof Error ? error.message : 'the host refused'}`)
  }
  const response = { ok: true, id, key, withdrawn: true }
  if (requestId !== undefined) idem.register(requestId, use, response)
  return { status: 200, response }
}

/** One raw unread message of a DSH session in exact read order, with its queue key and source metadata. */
interface RawWaiting { readonly words: QueuedWords; readonly said?: string; readonly delegateId: string | null; readonly ownerOnly: boolean; readonly from?: QueuedFrom; readonly at: number; readonly fromKept?: true }

const cleanFromName = (...candidates: readonly unknown[]): string | undefined => {
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64)
    if (cleaned !== '') return cleaned
  }
  return undefined
}

/** Classify a non-owner queued message for `GET /__dsh_a2a/user/session` `queued[].from`; undefined for owner messages. */
function classifyQueuedFrom(key: string, src: Record<string, unknown>, speaker: ReturnType<typeof readSpeaker>): QueuedFrom | undefined {
  const kind = typeof src.kind === 'string' ? src.kind : ''
  if (kind === 'schedule' || isScheduledPrompt(src)) {
    const name = cleanFromName(src.scheduleName, src.templateName, src.name)
    return { kind: 'schedule', ...(name !== undefined ? { name } : {}) }
  }
  if (kind === 'goal') return { kind: 'goal' }
  if (kind === 'user') {
    if (speaker?.kind === 'owner' && speaker.via !== undefined) {
      const name = cleanFromName(speaker.via.name)
      return { kind: 'deputy', ...(name !== undefined ? { name } : {}) }
    }
    if (speaker?.kind === 'agent') {
      const name = cleanFromName(speaker.name)
      return { kind: 'agent', ...(name !== undefined ? { name } : {}) }
    }
    return undefined
  }
  if (kind === 'a2a-relay' || kind === 'a2a' || key.startsWith('a2a-followup-')) {
    const name = cleanFromName(src.senderName, src.senderTeam, src.senderSessionId)
    return { kind: 'a2a', ...(name !== undefined ? { name } : {}) }
  }
  if (kind === 'a2a-owner-proxy' || kind === 'peer') {
    const name = cleanFromName(speaker?.name, object(src.onBehalfOf).name, src.delegateName, src.name)
    return { kind: 'agent', ...(name !== undefined ? { name } : {}) }
  }
  const name = cleanFromName(src.pluginName, src.name, kind)
  return { kind: 'plugin', ...(name !== undefined ? { name } : {}) }
}

function rawWaitingFor(deps: Pick<QueueDeps, 'agent' | 'stored' | 'kept'>, id: string, now = Date.now()): readonly RawWaiting[] | undefined {
  const buildOne = (key: string, when: QueuedWords['when'], message: Record<string, unknown>, time?: number): RawWaiting => {
    const src = object(message.source), speaker = readSpeaker(src.speaker)
    const scheduled = isScheduledPrompt(src)
    const ownerOnly = src.kind === 'user' && !scheduled && speaker?.kind === 'owner' && speaker.via === undefined
    const said = ownerOnly && typeof src.requestId === 'string' && OWNER_REQUEST_ID.test(src.requestId) ? src.requestId : undefined
    const delegateId = typeof src.delegateId === 'string' && src.delegateId !== '' ? src.delegateId : null
    const from = ownerOnly ? undefined : classifyQueuedFrom(key, src, speaker)
    return { words: row(key, when, message, time), said, delegateId, ownerOnly, ...(from !== undefined ? { from } : {}), at: time ?? now }
  }
  const fromInbox = (raw: unknown): readonly RawWaiting[] | undefined => {
    const step = inboxQueue(raw, 'nextStep'), turn = inboxQueue(raw, 'nextTurn')
    if (step === undefined || turn === undefined) return undefined
    const at = arrivals(eventsOf(raw), new Set(list([...step, ...turn]).map(({ id: mid }) => String(mid))))
    return [
      ...list(step).map(m => buildOne(String(m.id), 'now', m, at.get(String(m.id)))),
      ...list(turn).map(m => buildOne(String(m.id), 'next', m, at.get(String(m.id)))),
    ]
  }
  const agent = deps.agent(id)
  if (agent !== undefined) return fromInbox(agent)
  const { nextTurn, nextStep } = deps.stored(id)
  const stored = fromInbox({ inbox: { nextTurn: list(nextTurn), nextStep: list(nextStep) } }) ?? []
  const keptRows: RawWaiting[] = deps.kept(id).map(word => {
    const message = typeof word === 'string' ? { content: [{ text: word }] } : object(word)
    return { ...buildOne(keptKey(word), 'next', message), fromKept: true as const }
  })
  return [...stored, ...keptRows]
}

/** What waits for this DSH session that it has not read yet, in read order: owner rows keep `text`, `at`, `request_id`, `said` (+ `cut`) unchanged; non-owner rows carry `from` + `text` (first 300 chars, no `said`). */
export function ownerQueued(deps: Pick<QueueDeps, 'agent' | 'stored' | 'kept'>, id: string, asked?: Pick<EventsAsked, 'chars'>): readonly Waiting[] | undefined {
  const items = rawWaitingFor(deps, id)
  if (items === undefined) return undefined
  const mapped: Waiting[] = items.flatMap((item): Waiting[] => {
    if (item.ownerOnly && item.said !== undefined) {
      return [{
        text: item.words.text,
        at: item.at,
        request_id: item.said,
        said: item.said,
        ...(item.words.cut === true ? { cut: true as const } : {}),
      }]
    }
    if (item.from === undefined) return []
    const chars = [...item.words.text]
    const cut = chars.length > QUEUED_OTHER_CHARS_MAX || item.words.cut === true
    const text = chars.length > QUEUED_OTHER_CHARS_MAX ? chars.slice(0, QUEUED_OTHER_CHARS_MAX).join('') : item.words.text
    return [{
      text,
      at: item.at,
      ...(cut ? { cut: true as const } : {}),
      from: item.from,
    }]
  })
  return queuedOn(mapped, asked)
}

const RECALL_LOG_TAIL_BYTES = 2 * 1024 * 1024

/** Reads raw JSONL event rows from the tail of a DSH session log (plain `.jsonl` or `.jsonl.zstd`), preserving full `source.delegateId` and `agent/inbox/spliced` records. */
function readTailEvents(logPath: string): readonly Record<string, unknown>[] {
  const size = statSync(logPath).size
  if (size <= 0) return []
  const parseLines = (lines: string[]): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as Record<string, unknown>)
      } catch { /* skip malformed/partial tail line */ }
    }
    return out
  }
  const fd = openSync(logPath, 'r')
  try {
    if (logPath.endsWith('.zstd')) {
      const { frames } = scanZstdFramesFromFd(fd, size)
      const chunks: string[] = []
      let budget = RECALL_LOG_TAIL_BYTES
      for (let i = frames.length - 1; i >= 0 && budget > 0; i--) {
        const { start: frameStart, end: frameEnd } = frames[i]!
        const frameLen = frameEnd - frameStart
        if (frameLen <= 0) continue
        const packed = Buffer.allocUnsafe(frameLen)
        let pos = 0
        while (pos < frameLen) {
          const n = readSync(fd, packed, pos, frameLen - pos, frameStart + pos)
          if (n <= 0) break
          pos += n
        }
        const decoded = zstdDecompressSync(packed.subarray(0, pos), { maxOutputLength: TRANSCRIPT_MAX_DECOMPRESSED_BYTES }).toString('utf8')
        chunks.push(decoded)
        budget -= decoded.length
      }
      chunks.reverse()
      return parseLines(chunks.join('\n').split('\n'))
    }
    const start = Math.max(0, size - RECALL_LOG_TAIL_BYTES)
    const len = size - start
    const buf = Buffer.allocUnsafe(len)
    let pos = 0
    while (pos < len) {
      const n = readSync(fd, buf, pos, len - pos, start + pos)
      if (n <= 0) break
      pos += n
    }
    const lines = buf.toString('utf8', 0, pos).split('\n')
    if (start > 0 && lines.length > 0) lines.shift()
    return parseLines(lines)
  } finally {
    closeSync(fd)
  }
}

/**
 * Inspects a DSH session's live events or on-disk log (strictly matching owner-only speaker + `delegateId`) to tell what became of `said`,
 * which may have been queued more than once: all of it was canceled (`agent/inbox/spliced` with `outcome: 'canceled'`), some was read
 * (`user/message`), some still waits or is in the hands of a round (`open`), or nothing is known of it.
 */
function recallHistoryHere(agent: unknown, logPath: string | undefined, said: string, delegateId: string | null): 'canceled' | 'read' | 'open' | 'none' {
  const isIt = (message: unknown): boolean => {
    const src = object(object(message).source), speaker = readSpeaker(src.speaker)
    if (src.kind !== 'user' || speaker?.kind !== 'owner' || speaker.via !== undefined) return false
    if (src.requestId !== said && src.request_id !== said) return false
    const srcDelegate = typeof src.delegateId === 'string' && src.delegateId !== '' ? src.delegateId : null
    return srcDelegate === delegateId
  }
  // Where each of it stands, by the id of the message, or how it left. Places are counted from the head of a queue, so they hold from wherever the reading begins, and a load of the session leaves the queues as they are.
  const each = new Map<unknown, { target?: unknown; at: number; canceled?: boolean }>()
  let read = false
  const step = (raw: unknown): void => {
    const ev = object(raw), data = object(ev.data)
    if (ev.type === 'user/message' && isIt(data)) read = true
    if (ev.type !== 'agent/inbox/spliced') return
    const { target } = data, start = Number(data.start), removed = Number(data.removedCount ?? 0), inserted = list(data.inserted)
    for (const one of each.values()) {
      if (one.target !== target || one.at < start) continue
      if (one.at >= start + removed) one.at += inserted.length - removed
      else { one.target = undefined; one.canceled = data.outcome === 'canceled' }
    }
    for (const [n, message] of inserted.entries()) if (isIt(message)) each.set(message.id, { target, at: start + n })
  }
  if (agent !== undefined) {
    const view = eventsOf(agent)
    for (let i = 0; i < view.length; i++) step(view.at(i))
  } else if (logPath !== undefined) {
    try { for (const ev of readTailEvents(logPath)) step(ev) } catch { /* an unreadable log tells nothing */ }
  }
  // Replaced in its place, moved into the turn at hand or put back it still waits, though it was taken out.
  return read ? 'read' : each.size === 0 ? 'none' : [...each.values()].every(({ canceled }) => canceled === true) ? 'canceled' : 'open'
}

export interface RecallAsked {
  readonly id: unknown
  readonly said: unknown
  readonly speaker: unknown
  readonly requestId: string | undefined
  readonly auditRequestId: string
  readonly delegate: { readonly id: string | null; readonly name: string }
  readonly scope?: readonly OwnerAction[]
  readonly onBehalfOf: OnBehalfOf | undefined
  readonly archived?: (id: string) => boolean
  readonly logPath?: (id: string) => string | undefined
}

/**
 * Recall one queued owner message on this DSH host by its `said` (`request_id` when sent).
 * Reuses `deps.takeBack`; strictly enforces owner-only voice (`session.owner-voice`, no deputy `via`) and matching delegate,
 * never logs message text or content hash, and guarantees that `recalled: true` means the message will never be read.
 * Re-sending a recall for an already-canceled `said` (including after host restart or double-click) returns `{ recalled: true, replayed: true }`
 * directly from the session's durable `canceled` log record without a separate request_id table.
 */
export async function recallOwnerWords(
  deps: QueueDeps,
  _idem: PromptIdempotency,
  asked: RecallAsked,
  commit: (fields: Readonly<Record<string, unknown>>) => boolean,
): Promise<Answer> {
  const owned = ownerOnlySpeaker(asked.speaker, { delegate: asked.delegate, scope: asked.scope, callerTaint: '' })
  if (!owned.ok) return refuse(owned.status, owned.code, owned.error)
  const { speaker } = owned
  const id = typeof asked.id === 'string' ? asked.id : ''
  if (!SESSION_ID_SHAPE.test(id)) return refuse(400, 'id', 'id must be a session id (session-…)')
  const said = asked.said
  if (typeof said !== 'string' || !OWNER_REQUEST_ID.test(said)) return refuse(400, 'said', 'said must be the request_id of the queued message (1 to 64 of letters, digits, . _ : -)')
  const { requestId } = asked
  if (deps.agent(id) === undefined && !deps.joined(id)) return refuse(404, 'unknown-session', 'no such session on this host')
  if (asked.archived?.(id) === true) return refuse(409, 'archived', 'the session is archived')
  const items = rawWaitingFor(deps, id)
  if (items === undefined) return { status: 409, response: { ok: false, code: 'no-recall', why: 'no-entry', error: 'this host does not show what waits for a session' } }
  // More than one, when the same request came again: the host knows a request for ten minutes, and while it runs.
  const found = items.filter(item => item.said === said && item.delegateId === asked.delegate.id)
  const auditBase = { action: 'recall', target: id, said, speaker, request_id: asked.auditRequestId }
  const answerPast = (past: ReturnType<typeof recallHistoryHere>, auditPhase: 'accepted' | 'refused'): Answer => {
    if (past === 'canceled') {
      if (auditPhase === 'accepted' && !commit({ ...auditBase, phase: 'accepted', outcome: 'recalled', replayed: true })) {
        return refuse(503, 'audit', 'nothing was recalled: the audit line could not be written')
      }
      return { status: 200, response: { ok: true, id, recalled: true, replayed: true, ...(requestId !== undefined ? { request_id: requestId } : {}) } }
    }
    const why: 'read' | 'gone' = past === 'read' ? 'read' : 'gone'
    if (auditPhase === 'accepted') {
      if (!commit({ ...auditBase, phase: 'accepted', outcome: 'not-recalled', why })) {
        return refuse(503, 'audit', 'nothing was recalled: the audit line could not be written')
      }
    } else {
      commit({ ...auditBase, phase: 'refused', outcome: 'not-recalled', why })
    }
    return { status: 200, response: { ok: true, id, recalled: false, why, ...(requestId !== undefined ? { request_id: requestId } : {}) } }
  }
  const pastOf = (): ReturnType<typeof recallHistoryHere> => {
    const hist = recallHistoryHere(deps.agent(id), asked.logPath?.(id), said, asked.delegate.id)
    if (hist !== 'none') return hist
    return deps.wasRecalled?.(id, said, asked.delegate.id) === true ? 'canceled' : 'none'
  }
  if (found.length === 0) return answerPast(pastOf(), 'accepted')
  if (!commit({ ...auditBase, phase: 'accepted', outcome: 'recalled' })) return refuse(503, 'audit', 'nothing was recalled: the audit line could not be written')
  try {
    let all = true
    // The last first: a round takes them from the head, and what is kept is said to the session as soon as it is loaded.
    for (const { words } of found.reverse()) if (!await deps.takeBack(id, words)) all = false
    const past = pastOf()
    if (!all || past === 'read' || past === 'open') return answerPast(past, 'refused')
    if (found.some(({ fromKept }) => fromKept)) deps.noteRecalled?.(id, said, asked.delegate.id)
  } catch {
    commit({ ...auditBase, phase: 'failed', outcome: 'recall-unconfirmed', code: 'recall-unconfirmed' })
    return refuse(503, 'recall-unconfirmed', 'could not confirm whether the queued message was recalled')
  }
  return { status: 200, response: { ok: true, id, recalled: true, ...(requestId !== undefined ? { request_id: requestId } : {}) } }
}
