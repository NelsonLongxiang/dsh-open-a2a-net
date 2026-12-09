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
}

/** The `state` sections an assistant may ask for: what the team is doing, not how the host is set up or what it has seen. */
export const ASSISTANT_STATE_SECTIONS = ['health', 'threads', 'tickets'] as const
/** How many waiting cards one `decisions` call returns; `count` says how many there were. */
export const ASSISTANT_DECISIONS_MAX = 50
const SUMMARY_MAX = { min: 20, max: 20_000 } as const

const bad = (command: string, error: string): Record<string, unknown> => ({ ok: false, code: 'args', command, error })

type Impl = (deps: AssistantUserDeps, actor: string, args: Record<string, unknown>) => Record<string, unknown>
const IMPLEMENTED: ReadonlyMap<string, Impl> = new Map<string, Impl>([
  ['help', (deps) => helpOf(deps.scope())],
  ['context', (deps, actor, args) => deps.context(actor, { session_id: args.session_id, view: args.view, turns: args.turns })],
  ['teams', deps => ({ ok: true, command: 'teams', teams: [deps.teamView()] })],
  ['state', (deps, _actor, args) => {
    const only = args.only === undefined ? ['health', 'tickets'] : args.only
    if (!Array.isArray(only) || only.length === 0 || only.some(name => typeof name !== 'string' || !(ASSISTANT_STATE_SECTIONS as readonly string[]).includes(name))) return bad('state', `only: name some of ${ASSISTANT_STATE_SECTIONS.join(', ')}`)
    const max = args.summaryMax
    if (max !== undefined && !(typeof max === 'number' && Number.isInteger(max) && max >= SUMMARY_MAX.min && max <= SUMMARY_MAX.max)) return bad('state', `summaryMax: a whole number from ${SUMMARY_MAX.min} to ${SUMMARY_MAX.max}`)
    return { ok: true, command: 'state', openOnly: true, ...deps.stateView({ only: [...new Set(only as string[])], ...(max !== undefined ? { summaryMax: max as number } : {}) }) }
  }],
  ['decisions', deps => { const all = deps.decisionView(); return { ok: true, command: 'decisions', count: all.length, decisions: all.slice(0, ASSISTANT_DECISIONS_MAX) } }],
  ['sessions', deps => ({ ok: true, command: 'sessions', ...deps.membersView() })],
  ['request status', (deps, _actor, args) => typeof args.trigger_id === 'string' ? { command: 'request status', ...deps.requestStatus(args.trigger_id) } : bad('request status', 'trigger_id: the id a request returned (wb-…)')],
])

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
function targetOf(args: Record<string, unknown>): string {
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
  const row: AssistantUserAudit = { caller: `a2a_user:${team}:${actor}`, action: `a2a_user.${command}`, target: targetOf(args as Record<string, unknown>), argsDigest: digestOf(args) }
  let written = false
  try { written = deps.audit(row) === true } catch { written = false }
  if (!written) return refuse('audit-unavailable', command, 'the call could not be audited, so it did not run')
  try { return sweep(impl(deps, actor, args as Record<string, unknown>)) as Record<string, unknown> } catch { return refuse('failed', command, 'the command failed; nothing was changed') }
}
