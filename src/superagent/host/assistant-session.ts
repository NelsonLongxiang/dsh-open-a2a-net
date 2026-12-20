/**
 * #931 5d: `a2a_user session prompt` — a line the team's assistant puts into a teammate's session, in its own name.
 *
 * What reaches the seat is marked twice: the host sets `source.kind = 'a2a-team-assistant'` (the call cannot say it), and the
 * text opens with a marker line naming the assistant. The kind is no person's: it is never read as the owner typing (the
 * latest-person-message read ends at it, no consent comes from it) and it joins none of node-self's local source sets. A text
 * that carries the owner's marker is refused, so the line cannot pass for the owner's by eye either.
 *
 * Only `steer` (into the running turn) and `queue` (the next turn): nothing here stops a session or cancels a turn.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-session
 */
import { createHash, randomUUID } from 'node:crypto'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { OWNER_REQUEST_ID, ownerLiveSeat, type PromptAgent, type PromptIdempotency, type UserSessionsDeps } from '../../user-sessions.ts'
import { shortSessionId } from '../../session-short-id.ts'

export type AssistantPromptMode = 'steer' | 'queue'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** The team's assistant putting a line into a teammate's session (`a2a_user session prompt`, #931); set by the host only. */
    'a2a-team-assistant': { kind: 'a2a-team-assistant'; senderSessionId: string; mode: AssistantPromptMode }
  }
}

/** The longest line, in Unicode code points: shorter than the owner's, an assistant nudges rather than hands over a document. */
export const ASSISTANT_PROMPT_TEXT_MAX = 4000
/** The longest reason, in code points. */
export const ASSISTANT_PROMPT_REASON_MAX = 300

export interface AssistantPrompt {
  readonly session_id: string
  readonly mode: AssistantPromptMode
  readonly text: string
  readonly reason: string
  readonly request_id: string
}

/** How the owner's own delegated or browser-login line opens (`ownerPromptMarker`, #1341 neutral provenance + legacy marker), after look-alike spellings are folded. */
const OWNER_MARKER = /[\[【〔]\s*(?:来\s*源\s*[:：]\s*属\s*主\s*(?:授\s*权|浏\s*览\s*器)|属\s*主\s*代\s*输\s*入)/
/** Characters that show nothing (Unicode's default-ignorable ones: zero-width, direction controls, variation selectors, tags, …): removed before looking for the owner's marker, so they cannot split it. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu

/** Whether a text carries the owner's delegated-input marker, however it is spelled to the eye. */
export function carriesOwnerMarker(text: string): boolean {
  return OWNER_MARKER.test(text.normalize('NFKC').replace(INVISIBLE, ''))
}

/** @returns the prompt, or what is wrong with the arguments. */
export function parseAssistantPrompt(args: Record<string, unknown>): AssistantPrompt | string {
  const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() !== '' ? args[key] as string : undefined
  const session_id = text('session_id'), line = text('text'), reason = text('reason'), request_id = text('request_id')
  if (session_id === undefined) return 'session_id: the router or a member of this team'
  if (args.mode !== 'steer' && args.mode !== 'queue') return 'mode: steer (into the running turn) or queue (the next turn); an assistant cannot trigger or stop a session'
  if (line === undefined) return 'text: what to tell the seat'
  if ([...line].length > ASSISTANT_PROMPT_TEXT_MAX) return `text is at most ${String(ASSISTANT_PROMPT_TEXT_MAX)} characters`
  if (reason === undefined) return 'reason: why you are putting this into the session'
  if ([...reason].length > ASSISTANT_PROMPT_REASON_MAX) return `reason is at most ${String(ASSISTANT_PROMPT_REASON_MAX)} characters`
  if (request_id === undefined || !OWNER_REQUEST_ID.test(request_id)) return 'request_id: 1 to 64 of letters, digits, . _ : - (the same id again is the same line, not a second one)'
  if (carriesOwnerMarker(line) || carriesOwnerMarker(reason)) return 'text and reason may not carry the owner\'s input marker: the line is yours, not the owner\'s'
  return { session_id, mode: args.mode, text: line, reason, request_id }
}

const oneLine = (text: string): string => text.replace(INVISIBLE, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\[\]]+/g, ' ').trim()

/** The message as the seat receives it. */
export function assistantPromptMessage(actor: string, prompt: AssistantPrompt): UserMessage {
  return {
    id: MessageId(`a2a-team-assistant-${randomUUID()}`), role: 'user',
    content: [{ type: 'text', text: `[助理代输入 · 团队观察者 ${shortSessionId(oneLine(actor))} · ${prompt.mode}] 这是团队助理的话，不是属主的指示。\n理由：${oneLine(prompt.reason)}\n${prompt.text}` }],
    source: { kind: 'a2a-team-assistant', senderSessionId: actor, mode: prompt.mode },
  }
}

export type SeatDelivery = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly error: string }

/** Puts a message into a loaded, joined, unarchived session: into the running turn, or queued for the next. Never stops anything. */
export function deliverToSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'> & { readonly agent: (id: string) => PromptAgent | undefined }, id: string, message: UserMessage, mode: AssistantPromptMode): SeatDelivery {
  const target = ownerLiveSeat(deps, id)
  if (!target.ok) return { ok: false, code: target.code, error: target.error }
  const agent = deps.agent(id)
  if (agent === undefined) return { ok: false, code: 'not-live', error: 'the session stopped before the line was delivered' }
  try { if (mode === 'queue') agent.followup(message); else agent.steer(message) } catch { return { ok: false, code: 'deliver-failed', error: 'the line was not delivered' } }
  return { ok: true }
}

export interface AssistantPromptDeps {
  /** Whether the session is the router or a member of this team on this host: the only ones a line may go to. */
  readonly isSeat: (session: string) => boolean
  readonly idempotency: PromptIdempotency
  readonly deliver: (session: string, message: UserMessage, mode: AssistantPromptMode) => SeatDelivery
  /** Whether the assistant's own session is known to hold nothing from outside this host. */
  readonly actorClean: (actor: string) => boolean
  /** Marks a session as holding content from outside this host. */
  readonly mark: (session: string) => void
}

/**
 * Puts one line into one seat. The caller has written its audit row already.
 * The same request id with the same line is answered from memory; with another line it is refused.
 */
export function promptSeat(deps: AssistantPromptDeps, actor: string, prompt: AssistantPrompt): Record<string, unknown> {
  // The same answer for a session of another team, one that does not exist and one that is not a seat to talk to.
  if (!deps.isSeat(prompt.session_id)) return { ok: false, code: 'not-team', error: 'name the session id of your own team\'s router or a member' }
  const key = createHash('sha256').update(JSON.stringify([actor, prompt.session_id, prompt.mode, prompt.text, prompt.reason]), 'utf8').digest('hex')
  const earlier = deps.idempotency.lookup(prompt.request_id)
  if (earlier !== undefined) return earlier.key === key ? { ...earlier.response, replayed: true } : { ok: false, code: 'request-id-conflict', error: 'this request_id was used for a different line' }
  const response = { ok: true, session: prompt.session_id, mode: prompt.mode, delivered: prompt.mode === 'queue' ? 'queued' : 'steered', request_id: prompt.request_id }
  // What the assistant has read from outside goes with its words. Marked before the delivery, so the mark is never behind the line.
  if (!deps.actorClean(actor)) deps.mark(prompt.session_id)
  const sent = deps.deliver(prompt.session_id, assistantPromptMessage(actor, prompt), prompt.mode)
  if (!sent.ok) return { ok: false, code: sent.code, error: sent.error }
  deps.idempotency.register(prompt.request_id, key, response)
  return response
}
