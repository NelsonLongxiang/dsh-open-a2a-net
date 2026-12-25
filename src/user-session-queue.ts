/**
 * The words that wait for a session, for its owner: which they are, and taking one back before the session has it (#951).
 * A loaded session keeps them in the host's inbox. Of one that is not loaded the host's list says what its log still holds, and
 * what was said to it since is kept by this plugin until it is loaded (src/kept-words.ts).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-queue
 */
import { createHash } from 'node:crypto'
import type { KeptWord } from './kept-words.ts'
import { sessionEventsView, type IndexedEvents, type SessionEventSource } from './session-events.ts'
import { sourceShown } from './session-events-page.ts'
import { SESSION_ID_SHAPE } from './session-log-page.ts'
import { TRANSCRIPT_PAGE_CHARS_MAX, within } from './session-transcript.ts'
import { inboxQueue, type PromptIdempotency } from './user-sessions.ts'
import type { OnBehalfOf } from './superagent/host/owner-delegate-scope.ts'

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
