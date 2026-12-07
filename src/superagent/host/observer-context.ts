/**
 * #931 R1b: the observer's read of one teammate's recent work (design docs/design/931-team-assistant-remaining-design.md §2.1),
 * as pure views over the turns #931 R1a projects from the host log. Not wired to a tool yet: the next slice adds
 * `a2a_ticket_read { kind: 'context' }` on top of `readObserverContext`.
 *
 * Fail-closed throughout:
 *  - only a session of the observer's own team whose role is router or member can be read; anything else is `not-team`,
 *    whether or not the session exists, so the answer never tells an observer what lives on another team;
 *  - a user line is shown only when its raw source kind is one the caller names as an agent's; every other kind (the owner,
 *    an unknown or missing kind) reads `[owner-input-redacted]`, because R1a does not tell the owner from a member;
 *  - a line naming a credential place reads `[credential-content-redacted]`, and secret-looking values are blanked in the rest;
 *  - the audit row (metadata and the byte count only, never text) is written before anything is returned, and a failed
 *    write refuses the read (`audit-unavailable`).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/observer-context
 */

import type { TranscriptTurn } from '../../session-transcript.ts'
import { credentialAccess, redactedPreview } from './credential-audit.ts'

export const OBSERVER_CONTEXT_TURNS_DEFAULT = 5
export const OBSERVER_CONTEXT_TURNS_MAX = 20
/** One text field in the turns view. */
export const OBSERVER_CONTEXT_TEXT_CAP = 2000
/** The whole answer, as UTF-8 JSON. */
export const OBSERVER_CONTEXT_RESPONSE_CAP = 24 * 1024
export const OWNER_INPUT_REDACTED = '[owner-input-redacted]'
export const CREDENTIAL_CONTENT_REDACTED = '[credential-content-redacted]'

export type ObserverContextView = 'turns' | 'errors'

export interface ContextTurn {
  readonly turnIndex: number | null
  readonly at: number | null
  readonly inputKind: string | null
  readonly inputText: string | null
  readonly assistantText: string | null
  readonly toolCalls: ReadonlyArray<{ readonly name: string; readonly ok: boolean; readonly errorCode?: string }>
}
export interface ContextError { readonly turnIndex: number | null; readonly at: number | null; readonly tool: string; readonly code: string }

/** `turns`: absent is the default; anything but an integer 1..20 is refused, never clamped into a different read. */
export function parseContextTurns(value: unknown): number | undefined {
  if (value === undefined) return OBSERVER_CONTEXT_TURNS_DEFAULT
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= OBSERVER_CONTEXT_TURNS_MAX ? value : undefined
}

// A private key block, closed or not (#1135 B1): the whole text is credential content.
// PEM (`… PRIVATE KEY-----`) and armored PGP (`… PRIVATE KEY BLOCK-----`) (#1135 third review F2).
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
// A Cookie / Set-Cookie header carries every pair to the end of the line (#1135 B3); `cookie=value` is one value.
const COOKIE_HEADER = /\b(set-cookie|cookie)("?\s*:\s*)[^\r\n"]*/gi
const DELEGATE_OR_COOKIE = /\b(x-dsh-owner-delegate|cookie|set-cookie)("?\s*[:=]\s*"?|\s+)[^\s"'&,;}]+/gi
const DELEGATE_TOKEN = /\bdshod_[A-Za-z0-9_-]+/g
// Any Authorization scheme (Bearer, Token, Digest, ApiKey, …): the value after the scheme is blanked before the shared
// preview, which on its own blanks only the scheme word and leaves the token (#1135 B2). A bare `Bearer x` in prose is the
// shared preview's.
// The value runs to the end of the line, quotes included: a quoted token (`Token "x"`, Digest `k="v"`) is still the
// credential (#1135 review F1).
// `:` (a header) or `=` (a form field, a curl argument) (#1135 third review F3).
const AUTHORIZATION = /\b(authorization"?\s*[:=]\s*"?)([A-Za-z][\w-]*)(\s+)[^\r\n]+/gi

/** One text field as the observer may see it: credential places blanked whole, secret-looking values blanked, then cut. */
export function redactContextText(text: string, cap = OBSERVER_CONTEXT_TEXT_CAP): string {
  if (credentialAccess(text).includes('credential-file') || PRIVATE_KEY_BLOCK.test(text)) return CREDENTIAL_CONTENT_REDACTED
  const scrubbed = text.replace(AUTHORIZATION, '$1$2$3<redacted>').replace(COOKIE_HEADER, '$1$2<redacted>').replace(DELEGATE_OR_COOKIE, '$1$2<redacted>').replace(DELEGATE_TOKEN, '<redacted>')
  return redactedPreview(scrubbed, cap)
}

const inputOf = (turn: TranscriptTurn, agentKinds: ReadonlySet<string>): Pick<ContextTurn, 'inputKind' | 'inputText'> => {
  const lines = turn.lines.filter(l => l.role === 'user')
  if (lines.length === 0) return { inputKind: null, inputText: null }
  const kind = lines[0]!.origin.kind
  // Any line of the turn that is not plainly an agent's hides the turn's input: one owner line mixed in is enough.
  if (!lines.every(l => agentKinds.has(l.origin.kind))) return { inputKind: kind, inputText: OWNER_INPUT_REDACTED }
  return { inputKind: kind, inputText: redactContextText(lines.map(l => l.text).join(' ')) }
}

const atOf = (turn: TranscriptTurn): number | null => turn.lines.find(l => l.time !== undefined)?.time ?? null

/** The newest `count` turns, oldest first, as the observer may read them. */
export function contextTurns(turns: readonly TranscriptTurn[], count: number, agentKinds: ReadonlySet<string>): ContextTurn[] {
  // slice(-0) is the whole log: a count below one reads nothing (#1135 N2).
  if (!(count >= 1)) return []
  return turns.slice(-count).map(turn => {
    const replies = turn.lines.filter(l => l.role === 'assistant').map(l => l.text)
    return {
      turnIndex: turn.turn,
      at: atOf(turn),
      ...inputOf(turn, agentKinds),
      assistantText: replies.length === 0 ? null : redactContextText(replies.join(' ')),
      toolCalls: turn.toolCalls.map(c => ({ name: c.name, ok: c.error === undefined, ...(c.error !== undefined ? { errorCode: c.error.code } : {}) })),
    }
  })
}

/** The failed tool calls in the newest `count` turns. R1a keeps the code only, so there is no message to leak. */
export function contextErrors(turns: readonly TranscriptTurn[], count: number): ContextError[] {
  if (!(count >= 1)) return []
  return turns.slice(-count).flatMap(turn => turn.toolCalls.filter(c => c.error !== undefined).map(c => ({ turnIndex: turn.turn, at: atOf(turn), tool: c.name, code: c.error!.code })))
}

export interface ObserverContextAudit {
  readonly kind: 'observer.context.read'
  readonly team: string
  readonly actor: string
  readonly target: string
  readonly view: ObserverContextView
  readonly turns: number
  readonly bytes: number
}

export interface ObserverContextDeps {
  /** The team the reading observer serves, or undefined when the caller is not an observer. */
  readonly observerTeam: (actor: string) => string | undefined
  /** The team and role of a session, or undefined when it is on no team here. */
  readonly seat: (session: string) => { readonly team: string; readonly role: string } | undefined
  readonly turnsOf: (session: string) => readonly TranscriptTurn[] | undefined
  /** Raw source kinds that are an agent's, never the owner's; everything else is hidden as the owner's. */
  readonly agentKinds: ReadonlySet<string>
  /** Writes the audit row; false or a throw refuses the read. */
  readonly audit: (row: ObserverContextAudit) => boolean
}

export type ObserverContextResult =
  | { readonly ok: true; readonly session: string; readonly view: 'turns'; readonly turns: ContextTurn[]; readonly truncated: boolean }
  | { readonly ok: true; readonly session: string; readonly view: 'errors'; readonly errors: ContextError[]; readonly truncated: boolean }
  | { readonly ok: false; readonly code: 'not-observer' | 'not-team' | 'turns' | 'view' | 'no-log' | 'audit-unavailable'; readonly error: string }

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')

export function readObserverContext(deps: ObserverContextDeps, actor: string, args: { session_id?: unknown; view?: unknown; turns?: unknown }): ObserverContextResult {
  const team = deps.observerTeam(actor)
  if (team === undefined) return { ok: false, code: 'not-observer', error: 'only a team observer reads a teammate\'s context' }
  const session = typeof args.session_id === 'string' ? args.session_id : ''
  const seat = session === '' ? undefined : deps.seat(session)
  if (seat === undefined || seat.team !== team || (seat.role !== 'router' && seat.role !== 'member')) return { ok: false, code: 'not-team', error: 'name the session id of your own team\'s router or a member' }
  const view = args.view === undefined ? 'turns' : args.view
  if (view !== 'turns' && view !== 'errors') return { ok: false, code: 'view', error: 'view is turns or errors' }
  const count = parseContextTurns(args.turns)
  if (count === undefined) return { ok: false, code: 'turns', error: `turns is an integer from 1 to ${String(OBSERVER_CONTEXT_TURNS_MAX)}` }
  const log = deps.turnsOf(session)
  if (log === undefined) return { ok: false, code: 'no-log', error: 'this host cannot read that session\'s log' }
  let answer: ObserverContextResult
  if (view === 'turns') {
    const rows = contextTurns(log, count, deps.agentKinds)
    let truncated = false
    // Drop the oldest turns until the answer fits; never cut a turn in half.
    // Measure the answer as it will be sent: `truncated: false` is one byte longer than `true` (#1135 B4).
    while (rows.length > 0 && bytesOf({ ok: true, session, view, turns: rows, truncated }) > OBSERVER_CONTEXT_RESPONSE_CAP) { rows.shift(); truncated = true }
    answer = { ok: true, session, view, turns: rows, truncated }
  } else {
    const rows = contextErrors(log, count)
    let truncated = false
    while (rows.length > 0 && bytesOf({ ok: true, session, view, errors: rows, truncated }) > OBSERVER_CONTEXT_RESPONSE_CAP) { rows.shift(); truncated = true }
    answer = { ok: true, session, view, errors: rows, truncated }
  }
  let written = false
  try { written = deps.audit({ kind: 'observer.context.read', team, actor, target: session, view, turns: count, bytes: bytesOf(answer) }) === true } catch { written = false }
  if (!written) return { ok: false, code: 'audit-unavailable', error: 'the read could not be audited, so it is not returned' }
  return answer
}
