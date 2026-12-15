/**
 * #931 R1b/R1e: the observer's read of one teammate (design docs/design/931-team-assistant-remaining-design.md §2.1), behind
 * `a2a_ticket_read { kind: 'context' }`: `summary` (the default, one screen from the host's own facts), and `turns` / `errors`,
 * pure views over the turns #931 R1a projects from the host log.
 *
 * Fail-closed throughout:
 *  - only a session of the observer's own team whose role is router or member can be read; anything else is `not-team`,
 *    whether or not the session exists, so the answer never tells an observer what lives on another team;
 *  - a turn's input is shown only when every line of it has a raw source kind the caller names as visible; any other kind
 *    (the owner, a relayed message, an unknown or missing kind) reads `[owner-input-redacted]`, because R1a does not tell
 *    the owner from a member. Environment lines the harness adds on its own are left out of that judgment and never shown;
 *  - a line naming a credential place reads `[credential-content-redacted]`, and secret-looking values are blanked in the rest;
 *  - the audit row (metadata and the byte count only, never text) is written before anything is returned, and a failed
 *    write refuses the read (`audit-unavailable`);
 *  - a restricted seat (one the host never paraphrases) is not read out in any view: the answer is `restricted`, with the
 *    seat, how many turns its log holds and when it was last active, and nothing it or anyone wrote.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/observer-context
 */

import type { RecentTranscriptProjection, TranscriptTurn } from '../../session-transcript.ts'
import { credentialAccess, redactedPreview } from './credential-audit.ts'

export const OBSERVER_CONTEXT_TURNS_DEFAULT = 5
export const OBSERVER_CONTEXT_TURNS_MAX = 20
/** One text field in the turns view. */
export const OBSERVER_CONTEXT_TEXT_CAP = 2000
/** The whole answer, as UTF-8 JSON. */
export const OBSERVER_CONTEXT_RESPONSE_CAP = 24 * 1024
export const OWNER_INPUT_REDACTED = '[owner-input-redacted]'
export const CREDENTIAL_CONTENT_REDACTED = '[credential-content-redacted]'
/**
 * The input kinds the observer is shown (#1259). Both are set by the host only, and neither holds the owner's words or
 * text from outside this team: the team assistant's own line (`a2a_user session prompt`) and the host's note of a decision
 * on a proposal. `a2a-relay` is not here: one kind carries host dispatches, teammates and other hosts alike.
 */
export const OBSERVER_VISIBLE_INPUT_KINDS: ReadonlySet<string> = new Set(['a2a-team-assistant', 'consent-notice'])
/**
 * Lines the harness adds about the environment. They are never shown and they do not decide whether a turn's input is:
 * most turns carry some, so judging by them would hide everything. Only kinds that cannot carry a person's or another
 * session's words belong here; a kind not listed counts as input.
 */
export const OBSERVER_ENVIRONMENT_KINDS: ReadonlySet<string> = new Set(['runtime-context', 'time-context', 'skill-catalog', 'model-selection', 'tool-registry', 'ptc-mode', 'system-prompt'])

export type ObserverContextView = 'summary' | 'turns' | 'errors'

/** One short text of the summary view (a report, a self-check conclusion); a title is cut shorter. */
export const OBSERVER_SUMMARY_TEXT_CAP = 500
export const OBSERVER_SUMMARY_TITLE_CAP = 200
export const OBSERVER_SUMMARY_TICKETS = 10
export const OBSERVER_SUMMARY_CHECKS = 3
export const OBSERVER_SUMMARY_TEMPLATES = 10
export const OBSERVER_SUMMARY_INTERVENTIONS = 5

/** What the host knows of one seat now. An absent source stays absent: it is never shown as zero or as nothing there. */
export interface SeatFacts {
  /** In a turn now; undefined when the session is not loaded here. */
  readonly busy?: boolean
  /** #931 R3c: the team's configured goal statement, if set. */
  readonly goal?: string
  readonly openTickets: ReadonlyArray<{ readonly id: string; readonly title: string; readonly stage: unknown }>
  readonly lastReport?: { readonly ticketId: string; readonly state: string; readonly summary: string; readonly at: string }
  readonly queues?: { readonly queued: number; readonly steered: number }
  readonly lastStopReason?: string
  /** Oldest first, as the prompt-template plugin keeps them. */
  readonly selfChecks?: ReadonlyArray<{ readonly kind: string; readonly conclusion: string | null; readonly deadline: string | null; readonly at: string }>
  readonly lessons?: { readonly right: number; readonly wrong: number }
  readonly templates?: ReadonlyArray<{ readonly id: string; readonly name: string }>
  /** Oldest first. */
  readonly interventions?: ReadonlyArray<{ readonly at: string; readonly source: string; readonly template: string }>
}

export interface ContextSummary {
  readonly role: string
  readonly state: 'working' | 'idle' | 'unloaded'
  readonly idleMs: number | null
  /** The team's goal; null until the team keeps one (#931 R3). */
  readonly goal: string | null
  openTickets: Array<{ id: string; title: string; stage: unknown }>
  readonly openTicketCount: number
  readonly lastReport: { ticketId: string; state: string; summary: string; at: string } | null
  readonly queues: { queued: number; steered: number } | null
  readonly lastStopReason: string | null
  recentSelfChecks: Array<{ kind: string; conclusion: string | null; deadline: string | null; at: string }> | null
  readonly lessonBalance: { right: number; wrong: number; source: 'dsh-prompt-templates' } | null
  readonly balanceUnavailableReason?: string
  activeTemplates: Array<{ id: string; name: string }> | null
  recentInterventions: Array<{ at: string; source: string; template: string }> | null
}

/** The summary view of one seat: host facts only, no session text; every free text redacted and cut. */
export function contextSummary(role: string, facts: SeatFacts, lastActivity: number | undefined, now: number): ContextSummary {
  const state = facts.busy === undefined ? 'unloaded' : facts.busy ? 'working' : 'idle'
  const short = (text: string, cap = OBSERVER_SUMMARY_TEXT_CAP): string => redactContextText(text, cap)
  return {
    role,
    state,
    idleMs: state === 'idle' && lastActivity !== undefined ? Math.max(0, now - lastActivity) : null,
    goal: facts.goal !== undefined ? short(facts.goal) : null,
    openTickets: facts.openTickets.slice(0, OBSERVER_SUMMARY_TICKETS).map(t => ({ id: t.id, title: short(t.title, OBSERVER_SUMMARY_TITLE_CAP), stage: t.stage })),
    openTicketCount: facts.openTickets.length,
    lastReport: facts.lastReport === undefined ? null : { ticketId: facts.lastReport.ticketId, state: facts.lastReport.state, summary: short(facts.lastReport.summary), at: facts.lastReport.at },
    queues: facts.queues === undefined ? null : { queued: facts.queues.queued, steered: facts.queues.steered },
    lastStopReason: facts.lastStopReason ?? null,
    recentSelfChecks: facts.selfChecks === undefined ? null : facts.selfChecks.slice(-OBSERVER_SUMMARY_CHECKS).map(r => ({ kind: r.kind, conclusion: r.conclusion === null ? null : short(r.conclusion), deadline: typeof r.deadline === 'string' ? short(r.deadline) : null, at: r.at })),
    lessonBalance: facts.lessons === undefined ? null : { right: facts.lessons.right, wrong: facts.lessons.wrong, source: 'dsh-prompt-templates' },
    ...(facts.lessons === undefined ? { balanceUnavailableReason: 'dsh-prompt-templates gives no lesson summary on this host' } : {}),
    activeTemplates: facts.templates === undefined ? null : facts.templates.slice(0, OBSERVER_SUMMARY_TEMPLATES).map(t => ({ id: t.id, name: short(t.name, OBSERVER_SUMMARY_TITLE_CAP) })),
    recentInterventions: facts.interventions === undefined ? null : facts.interventions.slice(-OBSERVER_SUMMARY_INTERVENTIONS).map(r => ({ at: r.at, source: r.source, template: short(r.template, OBSERVER_SUMMARY_TITLE_CAP) })),
  }
}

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
  const lines = turn.lines.filter(l => l.role === 'user' && !OBSERVER_ENVIRONMENT_KINDS.has(l.origin.kind))
  if (lines.length === 0) return { inputKind: null, inputText: null }
  const kind = lines[0]!.origin.kind
  // Any line of the turn that is not of a visible kind hides the turn's input: one owner line mixed in is enough.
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
  /** #990: optional bounded tail reader; when supplied, avoids projecting full session text for summary/errors/tail views. */
  readonly recentTurnsOf?: (session: string, options: { readonly maxTurns: number; readonly includeText: boolean }) => RecentTranscriptProjection | undefined
  readonly factsOf: (session: string) => SeatFacts
  /** Whether the session is restricted: what it holds is never paraphrased. A check that throws reads as restricted. */
  readonly restricted?: (session: string) => boolean
  readonly now: () => number
  /** Raw source kinds whose text is shown ({@link OBSERVER_VISIBLE_INPUT_KINDS} on a real host); everything else is hidden as the owner's. */
  readonly agentKinds: ReadonlySet<string>
  /** Writes the audit row; false or a throw refuses the read. */
  readonly audit: (row: ObserverContextAudit) => boolean
}

export type ObserverContextResult =
  | ({ readonly ok: true; readonly session: string; readonly view: 'summary'; truncated: boolean } & ContextSummary)
  | { readonly ok: true; readonly session: string; readonly view: 'turns'; readonly turns: ContextTurn[]; readonly truncated: boolean }
  | { readonly ok: true; readonly session: string; readonly view: 'errors'; readonly errors: ContextError[]; readonly truncated: boolean }
  | { readonly ok: false; readonly code: 'restricted'; readonly error: string; readonly session: string; readonly role: string; readonly turnCount: number | null; readonly lastActivityAt: string | null }
  | { readonly ok: false; readonly code: 'not-observer' | 'not-team' | 'turns' | 'view' | 'no-log' | 'audit-unavailable'; readonly error: string }

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')

/** When the newest turn of a log was last written to. */
const lastActivityOf = (log: readonly TranscriptTurn[] | undefined): number | undefined =>
  log === undefined || log.length === 0 ? undefined : log[log.length - 1]!.lines.reduce<number | undefined>((at, l) => l.time === undefined ? at : Math.max(at ?? l.time, l.time), undefined)

export function readObserverContext(deps: ObserverContextDeps, actor: string, args: { session_id?: unknown; view?: unknown; turns?: unknown }): ObserverContextResult {
  const team = deps.observerTeam(actor)
  if (team === undefined) return { ok: false, code: 'not-observer', error: 'only a team observer reads a teammate\'s context' }
  const session = typeof args.session_id === 'string' ? args.session_id : ''
  const seat = session === '' ? undefined : deps.seat(session)
  if (seat === undefined || seat.team !== team || (seat.role !== 'router' && seat.role !== 'member')) return { ok: false, code: 'not-team', error: 'name the session id of your own team\'s router or a member' }
  const view = args.view === undefined ? 'summary' : args.view
  if (view !== 'summary' && view !== 'turns' && view !== 'errors') return { ok: false, code: 'view', error: 'view is summary, turns or errors' }
  const count = parseContextTurns(args.turns)
  if (count === undefined) return { ok: false, code: 'turns', error: `turns is an integer from 1 to ${String(OBSERVER_CONTEXT_TURNS_MAX)}` }
  let restricted = false
  try { restricted = deps.restricted?.(session) === true } catch { restricted = true }
  const recent = deps.recentTurnsOf !== undefined
    ? deps.recentTurnsOf(session, {
      maxTurns: restricted || view === 'summary' ? 0 : count,
      includeText: !restricted && view === 'turns',
    })
    : undefined
  const log = deps.recentTurnsOf !== undefined ? recent?.turns : deps.turnsOf(session)
  const record = (answer: ObserverContextResult): ObserverContextResult => {
    let written = false
    try { written = deps.audit({ kind: 'observer.context.read', team, actor, target: session, view, turns: view === 'summary' ? 0 : count, bytes: bytesOf(answer) }) === true } catch { written = false }
    return written ? answer : { ok: false, code: 'audit-unavailable', error: 'the read could not be audited, so it is not returned' }
  }
  if (restricted) {
    const at = deps.recentTurnsOf !== undefined ? recent?.lastActivityAt : lastActivityOf(log)
    const turnCount = deps.recentTurnsOf !== undefined ? (recent === undefined ? null : recent.totalTurns) : (log === undefined ? null : log.length)
    return record({ ok: false, code: 'restricted', error: 'that session is restricted: what it holds is not read out', session, role: seat.role, turnCount, lastActivityAt: at === undefined || !Number.isFinite(at) ? null : new Date(at).toISOString() })
  }
  // The summary is made of the host's own facts, so it answers for a session that is not loaded too.
  if (log === undefined && view !== 'summary') return { ok: false, code: 'no-log', error: 'this host cannot read that session\'s log' }
  let answer: ObserverContextResult
  if (view === 'summary') {
    const last = deps.recentTurnsOf !== undefined ? recent?.lastActivityAt : lastActivityOf(log)
    const summary = { ok: true as const, session, view: 'summary' as const, truncated: false as boolean, ...contextSummary(seat.role, deps.factsOf(session), last, deps.now()) }
    // Lists are what grows: drop their last entries until the answer fits.
    const lists = (): Array<unknown[] | null> => [summary.recentInterventions, summary.activeTemplates, summary.recentSelfChecks, summary.openTickets]
    while (bytesOf(summary) > OBSERVER_CONTEXT_RESPONSE_CAP) {
      const list = lists().find(l => l !== null && l.length > 0)
      if (list === undefined) break
      list!.pop()
      summary.truncated = true
    }
    answer = summary
  } else if (view === 'turns') {
    const rows = contextTurns(log!, count, deps.agentKinds)
    let truncated = false
    // Drop the oldest turns until the answer fits; never cut a turn in half.
    // Measure the answer as it will be sent: `truncated: false` is one byte longer than `true` (#1135 B4).
    while (rows.length > 0 && bytesOf({ ok: true, session, view, turns: rows, truncated }) > OBSERVER_CONTEXT_RESPONSE_CAP) { rows.shift(); truncated = true }
    answer = { ok: true, session, view, turns: rows, truncated }
  } else {
    const rows = contextErrors(log!, count)
    let truncated = false
    while (rows.length > 0 && bytesOf({ ok: true, session, view, errors: rows, truncated }) > OBSERVER_CONTEXT_RESPONSE_CAP) { rows.shift(); truncated = true }
    answer = { ok: true, session, view, errors: rows, truncated }
  }
  return record(answer)
}
