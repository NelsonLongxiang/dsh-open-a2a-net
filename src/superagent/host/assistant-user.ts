/**
 * #931 R2b: what a team's observer can do through the `a2a_user` tool (design docs/design/931-team-assistant-remaining-design.md
 * §2.2). One pure core: the gates, the audit that comes before anything runs, the commands, and a sweep of what comes back.
 *
 * Fail-closed throughout: a command that is not in the manifest, or is forbidden there, is refused whatever the scope says; a
 * scope that is off or has no stamp allows nothing; a command runs only after its audit row is written; and what comes back
 * is swept of anything shaped like a credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-user
 */

import { createHash } from 'node:crypto'
import { USER_COMMAND_SPECS } from '../../user-commands-manifest.ts'
import type { AssistantScopeRule } from './assistant-scope.ts'
import { assistantApiAuditTarget, runAssistantApi, type AssistantApiWriteHandler } from './assistant-api.ts'
import { parseAssistantPrompt, type AssistantPrompt } from './assistant-session.ts'

/** Why a command is, or is not, open to the assistant. */
export type UserCommandStatus = 'allowed' | 'scope-disabled' | 'not-in-scope' | 'hard-forbidden'

const SPECS = new Map(USER_COMMAND_SPECS.map(spec => [spec.command, spec]))

/** Whether a scope is on and stamped by the host: only then does it allow anything. */
export function scopeActive(scope: AssistantScopeRule | undefined): scope is AssistantScopeRule & { readonly armedAt: string } {
  return scope !== undefined && scope.enabled && typeof scope.armedAt === 'string' && Number.isFinite(Date.parse(scope.armedAt))
}

/**
 * @param scope - the team's scope.
 * @param command - the canonical command name.
 * @returns where the command stands. `help` is always open; forbidden and unlisted commands are forbidden whatever the scope.
 */
export function userCommandStatus(scope: AssistantScopeRule | undefined, command: string): UserCommandStatus {
  const spec = SPECS.get(command)
  if (spec === undefined || spec.category === 'admin-forbidden') return 'hard-forbidden'
  if (command === 'help') return 'allowed'
  if (!scopeActive(scope)) return 'scope-disabled'
  return scope.allow.includes(command) ? 'allowed' : 'not-in-scope'
}

/** The audit row, written before a command runs. It names what was asked and a digest of the arguments, never the arguments. */
export interface AssistantUserAudit {
  /** `a2a_user:<team>:<session>`. */
  readonly caller: string
  /** `a2a_user.<command>`. */
  readonly action: string
  /** The one session, ticket or card it is about, when it names one; else empty. */
  readonly target: string
  readonly argsDigest: string
}

/** How an `a2a_user` call shows in the node's owner-delegate audit: who it is written as, and the path it carries. */
export const ASSISTANT_AUDIT_NAME = 'team-assistant'
export const ASSISTANT_AUDIT_PATH = '/__dsh_a2a/a2a_user'

/** One call as the team panel shows it: when, which seat, which command, what it named, and the digest of its arguments. Never the arguments. */
export interface AssistantCallRow {
  readonly at: string
  readonly session: string
  readonly command: string
  readonly target: string
  readonly argsDigest: string
}

const CALLER_SESSION = /^[A-Za-z0-9._-]{1,100}$/
/** A command name: words with one space between them (`state`, `request status`, `session prompt`), at most 32 characters. */
const COMMAND = /^(?=.{1,32}$)[a-z][a-z_]*(?: [a-z][a-z_]*)*$/
const DIGEST = /^[0-9a-f]{32}$/
const AUDIT_TARGET = /^[A-Za-z0-9_.:/-]{0,120}$/

/** The audit rows of one team's assistant: written as the assistant, on the tool's path, and by a caller of that team (`a2a_user:<team>:<session>`). */
export function assistantAuditMatch(team: string): (row: { readonly name: string; readonly method: string; readonly path: string; readonly caller?: unknown }) => boolean {
  const prefix = `a2a_user:${team}:`
  return row => row.name === ASSISTANT_AUDIT_NAME && row.method === 'TOOL' && row.path === ASSISTANT_AUDIT_PATH
    && typeof row.caller === 'string' && row.caller.startsWith(prefix) && CALLER_SESSION.test(row.caller.slice(prefix.length))
}

/**
 * A call row for the panel, or undefined when the line is not one this tool wrote (a field missing or odd): fixed fields only, each
 * checked, so a hand-written line cannot put text on the panel.
 */
export function projectAssistantCall(row: { readonly at: string; readonly caller?: unknown; readonly action?: unknown; readonly target?: unknown; readonly argsDigest?: unknown }, team: string): AssistantCallRow | undefined {
  const prefix = `a2a_user:${team}:`
  if (typeof row.caller !== 'string' || !row.caller.startsWith(prefix)) return undefined
  const session = row.caller.slice(prefix.length)
  if (!CALLER_SESSION.test(session)) return undefined
  if (typeof row.action !== 'string' || !row.action.startsWith('a2a_user.')) return undefined
  const command = row.action.slice('a2a_user.'.length)
  if (!COMMAND.test(command)) return undefined
  const target = row.target === undefined ? '' : row.target
  if (typeof target !== 'string' || !AUDIT_TARGET.test(target)) return undefined
  if (typeof row.argsDigest !== 'string' || !DIGEST.test(row.argsDigest)) return undefined
  return { at: row.at, session, command, target, argsDigest: row.argsDigest }
}

export interface AssistantUserDeps {
  /** The team the actor is the observer of, or undefined when it is not an observer. */
  readonly observerTeam: (actor: string) => string | undefined
  readonly scope: () => AssistantScopeRule | undefined
  /** Writes the audit row; false or a throw refuses the call. */
  readonly audit: (row: AssistantUserAudit) => boolean
  /** The observer's read of a teammate (`a2a_ticket_read` kind context). */
  readonly context: (actor: string, args: { session_id?: unknown; view?: unknown; turns?: unknown }) => Record<string, unknown>
  /** This team's one entry: its id and the counts of what it holds. Never another team's. */
  readonly teamView: () => Record<string, unknown>
  /** The team's open tickets and threads, compact, limited to the sections named. */
  readonly stateView: (query: { readonly only: readonly string[]; readonly summaryMax?: number }) => Record<string, unknown>
  /** The cards waiting for the owner on this team, as plain fields. */
  readonly decisionView: () => readonly Record<string, unknown>[]
  /** This team's seats: session, name, role, whether loaded. Never a personal assistant's. */
  readonly membersView: () => Record<string, unknown>
  /** Where one request of this team stands (`requestStatus`). */
  readonly requestStatus: (triggerId: string) => Record<string, unknown>
  /** Decide one card, through the same gate the observer's own decide tool goes through; false options and stale generations are refused there. */
  readonly decide: (actor: string, args: { readonly card_id: string; readonly generation: string; readonly option: string; readonly reason: string }) => Record<string, unknown>
  /** Answer a ticket's open question with one of its options, through that gate, for the card that belongs to this ticket. */
  readonly answerWithOption: (actor: string, args: { readonly ticket_id: string; readonly card_id: string; readonly generation: string; readonly option: string; readonly reason: string }) => Record<string, unknown>
  /** Leave a note on an open ticket of this team, in the assistant's own name. */
  readonly note: (actor: string, ticketId: string, text: string) => Record<string, unknown>
  /** File a request, in the assistant's own name. */
  readonly request: (actor: string, text: string) => Record<string, unknown>
  /** A teammate's newest turns (`session read`): the context read's own rules, redaction, limits and audit. */
  readonly sessionRead: (actor: string, args: { session_id?: unknown; turns?: unknown }) => Record<string, unknown>
  /** Put a line into a teammate's session, marked as the assistant's. */
  readonly sessionPrompt: (actor: string, prompt: AssistantPrompt) => Record<string, unknown>
  /** Canonical identifiers for this team (`teamId`, `canvas`, audit team), used by `api` to refuse cross-team queries/bodies. */
  readonly teamIds?: () => readonly string[]
  /** This team's own projected `a2a_user` audit rows (`GET /__dsh_a2a/superagent/assistant-calls`). */
  readonly assistantCalls?: (limit?: number) => Record<string, unknown>
  /** Closed list of registered write routes for `a2a_user api`; defaults to `ASSISTANT_API_WRITE_ROUTES` (`[]`). Only tests override. */
  readonly apiWriteRoutes?: readonly string[]
  /** Handlers for registered write routes; absent in production while `ASSISTANT_API_WRITE_ROUTES` is empty. */
  readonly apiWriteHandlers?: Readonly<Record<string, AssistantApiWriteHandler>>
}

/** The `state` sections an assistant may ask for: what the team is doing, not how the host is set up or what it has seen. */
export const ASSISTANT_STATE_SECTIONS = ['health', 'threads', 'tickets'] as const
/** How many waiting cards one `decisions` call returns at most; `count` says how many there were. */
export const ASSISTANT_DECISIONS_MAX = 50
/** How many rows of one `state` section one call returns at most, newest first; `counts` says how many there were. */
export const ASSISTANT_STATE_ROWS = 50
/** The size an answer of `state` or `decisions` stays within, whatever the team holds: rows are dropped, never the answer. */
export const ASSISTANT_ANSWER_BYTES = 120_000
/** The longest text of one field in those answers; longer is cut and marked. A report summary is cut at `summaryMax` instead. */
export const ASSISTANT_TEXT_MAX = 500
/** `summaryMax`: what a report summary is cut to unless the call says otherwise, and the most it may ask for. */
export const ASSISTANT_SUMMARY = { min: 20, default: 500, max: 2000 } as const

const bad = (command: string, error: string): Record<string, unknown> => ({ ok: false, code: 'args', command, error })

const cutText = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
/** Every string in a value cut to `max`, so one long field cannot make an answer long. */
function clipped(value: unknown, max: number, depth = 0): unknown {
  if (typeof value === 'string') return cutText(value, max)
  if (depth > 8) return null
  if (Array.isArray(value)) return value.slice(0, depth === 0 ? ASSISTANT_STATE_ROWS : 40).map(item => clipped(item, max, depth + 1))
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipped(item, max, depth + 1)]))
  return value
}
const stamp = (row: unknown): string => {
  const r = row !== null && typeof row === 'object' ? row as Record<string, unknown> : {}
  for (const key of ['updatedAt', 'lastAt', 'createdAt', 'at']) if (typeof r[key] === 'string') return r[key] as string
  return ''
}
/** What an assistant sees of a thread: where it stands and its latest request, not the decisions, actors or replies in it. */
function compactThread(thread: unknown): unknown {
  const t = thread !== null && typeof thread === 'object' ? thread as Record<string, unknown> : {}
  const list = (key: string): unknown[] => Array.isArray(t[key]) ? t[key] as unknown[] : []
  const triggers = list('triggers')
  const latest = [...triggers].sort((a, b) => stamp(b).localeCompare(stamp(a)))[0] as Record<string, unknown> | undefined
  const evaluating = t.evaluating !== null && typeof t.evaluating === 'object' ? t.evaluating as Record<string, unknown> : undefined
  return {
    key: t.key, ref: t.ref, createdAt: t.createdAt, lastAt: t.lastAt ?? null,
    subscriptions: list('subscriptions').slice(0, 20), subscriptionCount: list('subscriptions').length,
    evaluating: evaluating !== undefined ? { id: evaluating.id, deadline: evaluating.deadline } : null,
    pendingCount: list('pending').length, triggerCount: triggers.length, decisionCount: list('decisions').length, replyCount: list('replies').length,
    ...(latest !== undefined ? { latestRequest: { id: latest.id, at: latest.at, text: latest.text } } : {}),
  }
}
/**
 * Rows of several sections, each the newest first and cut to a count, and the whole cut again until it fits the byte limit.
 * @returns the answer with `counts` (how many there were) and `truncated` (the sections that were cut), whatever the team holds.
 */
function boundedRows(sections: Record<string, unknown[]>, extra: Record<string, unknown>, textMax: number): Record<string, unknown> {
  const sorted = Object.fromEntries(Object.entries(sections).map(([key, rows]) => [key, [...rows].sort((a, b) => stamp(b).localeCompare(stamp(a)))]))
  let out: Record<string, unknown> = {}
  for (const rows of [ASSISTANT_STATE_ROWS, 25, 12, 6, 3, 1]) {
    const truncated = Object.keys(sorted).filter(key => sorted[key]!.length > rows)
    out = { ...extra, ...Object.fromEntries(Object.entries(sorted).map(([key, list]) => [key, clipped(list.slice(0, rows), textMax)])),
      counts: Object.fromEntries(Object.entries(sorted).map(([key, list]) => [key, list.length])), truncated }
    if (JSON.stringify(out).length <= ASSISTANT_ANSWER_BYTES) return out
  }
  return out
}

function formatStateCommand(deps: AssistantUserDeps, args: { readonly only?: unknown; readonly summaryMax?: unknown }): Record<string, unknown> {
  const only = args.only === undefined ? ['health', 'tickets'] : args.only
  if (!Array.isArray(only) || only.length === 0 || only.some(name => typeof name !== 'string' || !(ASSISTANT_STATE_SECTIONS as readonly string[]).includes(name))) return bad('state', `only: name some of ${ASSISTANT_STATE_SECTIONS.join(', ')}`)
  const max = args.summaryMax
  if (max !== undefined && !(typeof max === 'number' && Number.isInteger(max) && max >= ASSISTANT_SUMMARY.min && max <= ASSISTANT_SUMMARY.max)) return bad('state', `summaryMax: a whole number from ${ASSISTANT_SUMMARY.min} to ${ASSISTANT_SUMMARY.max}`)
  const summaryMax = typeof max === 'number' ? max : ASSISTANT_SUMMARY.default
  const view = deps.stateView({ only: [...new Set(only as string[])], summaryMax })
  const rows: Record<string, unknown[]> = {}, rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(view)) {
    if (!(ASSISTANT_STATE_SECTIONS as readonly string[]).includes(key)) continue
    if (Array.isArray(value)) rows[key] = key === 'threads' ? value.map(compactThread) : value
    else rest[key] = value
  }
  return boundedRows(rows, { ok: true, command: 'state', openOnly: true, ...rest }, summaryMax)
}

function formatDecisionsCommand(deps: AssistantUserDeps): Record<string, unknown> {
  const all = deps.decisionView()
  const cards = all.map(card => ({ ...card, ...(Array.isArray(card.options) ? { options: card.options.slice(0, 12) } : {}) }))
  const bounded = boundedRows({ decisions: cards }, { ok: true, command: 'decisions' }, ASSISTANT_TEXT_MAX)
  return { ...bounded, count: all.length, truncated: (bounded.truncated as string[]).length > 0 }
}

type Impl = (deps: AssistantUserDeps, actor: string, args: Record<string, unknown>, team: string) => Record<string, unknown>
const IMPLEMENTED: ReadonlyMap<string, Impl> = new Map<string, Impl>([
  ['help', (deps) => helpOf(deps.scope())],
  ['context', (deps, actor, args) => deps.context(actor, { session_id: args.session_id, view: args.view, turns: args.turns })],
  ['teams', deps => ({ ok: true, command: 'teams', teams: [deps.teamView()] })],
  ['state', (deps, _actor, args) => formatStateCommand(deps, { only: args.only, summaryMax: args.summaryMax })],
  ['decisions', deps => formatDecisionsCommand(deps)],
  ['sessions', deps => ({ ok: true, command: 'sessions', ...deps.membersView() })],
  ['session read', (deps, actor, args) => ({ ...deps.sessionRead(actor, { session_id: args.session_id, turns: args.turns }), command: 'session read' })],
  ['session prompt', (deps, actor, args) => {
    const prompt = parseAssistantPrompt(args)
    return typeof prompt === 'string' ? bad('session prompt', prompt) : { ...deps.sessionPrompt(actor, prompt), command: 'session prompt' }
  }],
  ['decide', (deps, actor, args) => {
    const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() !== '' ? (args[key] as string) : undefined
    const card_id = text('card_id'), generation = text('generation'), option = text('option'), reason = text('reason')
    if (card_id === undefined || generation === undefined || option === undefined || reason === undefined) return bad('decide', 'card_id, generation, option and reason are all needed: read the cards with a2a_ticket_read kind=cards for the generation')
    return { command: 'decide', ...deps.decide(actor, { card_id, generation, option, reason }) }
  }],
  ['answer', (deps, actor, args) => {
    const ticket_id = typeof args.ticket_id === 'string' && args.ticket_id.trim() !== '' ? args.ticket_id.trim() : undefined
    const text = typeof args.text === 'string' ? args.text : undefined
    if (ticket_id === undefined) return bad('answer', 'ticket_id: the open ticket of this team')
    if (args.option === undefined && args.card_id === undefined && args.generation === undefined) {
      if (text === undefined || text.trim() === '') return bad('answer', 'text: the note for the ticket')
      return { command: 'answer', ...deps.note(actor, ticket_id, text) }
    }
    // An option is a decision on the ticket's card: it goes through the decision gate, with the card named and its generation,
    // and it needs the owner's leave to decide, which is its own line in the scope: `answer` alone is not that.
    if (userCommandStatus(deps.scope(), 'decide') !== 'allowed') return refuse('not-in-scope', 'answer', 'answering with an option is a decision: the owner has not allowed decide for the assistant')
    const given = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() !== '' ? (args[key] as string) : undefined
    const card_id = given('card_id'), generation = given('generation'), option = given('option')
    if (card_id === undefined || generation === undefined || option === undefined || text === undefined || text.trim() === '') return bad('answer', 'to answer with an option, give card_id, generation, option and text (the reason)')
    return { command: 'answer', ...deps.answerWithOption(actor, { ticket_id, card_id, generation, option, reason: text }) }
  }],
  ['request', (deps, actor, args) => typeof args.text === 'string' && args.text.trim() !== '' ? { command: 'request', ...deps.request(actor, args.text) } : bad('request', 'text: what needs doing and why')],
  ['request status', (deps, _actor, args) => typeof args.trigger_id === 'string' ? { command: 'request status', ...deps.requestStatus(args.trigger_id) } : bad('request status', 'trigger_id: the id a request returned (wb-…)')],
  ['api', (deps, actor, args, team) => {
    const scope = deps.scope()
    return runAssistantApi({
      team,
      teamIds: deps.teamIds?.() ?? [team],
      scope,
      sessionReadAllowed: userCommandStatus(scope, 'session read') === 'allowed',
      teamView: deps.teamView,
      formatState: query => formatStateCommand(deps, query),
      formatDecisions: () => formatDecisionsCommand(deps),
      membersView: deps.membersView,
      assistantCalls: deps.assistantCalls,
      sessionRead: deps.sessionRead,
      writeRoutes: deps.apiWriteRoutes,
      writeHandlers: deps.apiWriteHandlers,
    }, actor, args)
  }],
])

/** The commands an owner can turn on one by one: those `a2a_user` has, other than `help` (always open) and the forbidden. */
export function assistantScopeCommands(): Array<{ readonly command: string; readonly category: string }> {
  return USER_COMMAND_SPECS.filter(spec => spec.command !== 'help' && spec.category !== 'admin-forbidden' && IMPLEMENTED.has(spec.command)).map(spec => ({ command: spec.command, category: spec.category }))
}

/** Every command with where it stands for this scope, so the assistant sees what it may call before it calls. */
function helpOf(scope: AssistantScopeRule | undefined): Record<string, unknown> {
  return {
    ok: true,
    command: 'help',
    scope: { enabled: scopeActive(scope), allow: scopeActive(scope) ? scope.allow : [] },
    commands: USER_COMMAND_SPECS.map(spec => ({
      command: spec.command,
      cliCommand: spec.cliCommand ?? 'not-in-cli',
      summary: spec.summary,
      status: userCommandStatus(scope, spec.command),
      available: IMPLEMENTED.has(spec.command),
    })),
  }
}

const ID = /^[A-Za-z0-9_.:-]{1,120}$/
/** The one thing a call is about, for the audit row. */
function targetOf(command: string, args: Record<string, unknown>): string {
  if (command === 'api') return assistantApiAuditTarget(args)
  for (const key of ['session_id', 'ticket_id', 'card_id', 'trigger_id']) { const value = args[key]; if (typeof value === 'string' && ID.test(value)) return value }
  return ''
}

/** A digest of the arguments in a fixed key order: the same call digests the same, and the arguments themselves are not kept. */
function digestOf(value: unknown): string {
  const plain = (v: unknown): unknown => Array.isArray(v) ? v.map(plain) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(key => [key, plain((v as Record<string, unknown>)[key])])) : v
  return createHash('sha256').update(JSON.stringify(plain(value)) ?? 'null', 'utf8').digest('hex').slice(0, 32)
}

const SECRET_KEY = /token|secret|password|passwd|cookie|authorization|x-dsh-owner|api[-_]?key|credential/i
const SECRET_VALUE = /\bdshod_[A-Za-z0-9_-]+|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g
const SWEEP_DEPTH = 12

/** What comes back, without any field named like a credential and without any value shaped like one. */
export function sweep(value: unknown, depth = 0): unknown {
  if (depth > SWEEP_DEPTH) return '[too deep]'
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '<redacted>')
  if (Array.isArray(value)) return value.map(item => sweep(item, depth + 1))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key)).map(([key, item]) => [key, sweep(item, depth + 1)]))
  }
  return value
}

const refuse = (code: string, command: string, error: string): Record<string, unknown> => ({ ok: false, code, command, error })

/**
 * One `a2a_user` call.
 * @param deps - what the host gives it.
 * @param actor - the calling session.
 * @param raw - the tool's arguments: `{ command, args? }`.
 * @returns the answer, or why it was refused. A command runs only when it is open and its audit row has been written.
 */
export function runAssistantUser(deps: AssistantUserDeps, actor: string, raw: unknown): Record<string, unknown> {
  const team = deps.observerTeam(actor)
  if (team === undefined) return { ok: false, code: 'not-observer', error: 'a2a_user serves a team\'s observer only' }
  const given = raw !== null && typeof raw === 'object' ? raw as { command?: unknown; args?: unknown } : {}
  const command = typeof given.command === 'string' ? given.command.trim() : ''
  if (command === '') return { ok: false, code: 'command', error: 'name the command; help lists them' }
  const args = given.args === undefined ? {} : given.args
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return refuse('args', command, 'args must be an object')
  const status = userCommandStatus(deps.scope(), command)
  if (status !== 'allowed') {
    const why: Record<Exclude<UserCommandStatus, 'allowed'>, string> = {
      'hard-forbidden': 'an assistant never uses this command',
      'scope-disabled': 'the owner has not turned the assistant scope on',
      'not-in-scope': 'the owner has not allowed this command for the assistant',
    }
    return refuse(status, command.slice(0, 60), why[status])
  }
  const impl = IMPLEMENTED.get(command)
  if (impl === undefined) return refuse('not-available', command, 'this command is not built into a2a_user yet')
  const row: AssistantUserAudit = { caller: `a2a_user:${team}:${actor}`, action: `a2a_user.${command}`, target: targetOf(command, args as Record<string, unknown>), argsDigest: digestOf(args) }
  let written = false
  try { written = deps.audit(row) === true } catch { written = false }
  if (!written) return refuse('audit-unavailable', command, 'the call could not be audited, so it did not run')
  try { return sweep(impl(deps, actor, args as Record<string, unknown>, team)) as Record<string, unknown> } catch { return refuse('failed', command, 'the command failed; nothing was changed') }
}
