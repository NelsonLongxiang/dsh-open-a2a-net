/**
 * #931 5e (design docs/design/931-team-assistant-remaining-design.md §2.2): `a2a_user` command `api` — a team-scoped narrow
 * allowlist over this team's own read-only GET routes, plus an opt-in closed write registry (`apiWriteAllow` ∩
 * `ASSISTANT_API_WRITE_ROUTES` \ `ASSISTANT_API_NEVER_WRITE_ROUTES`).
 *
 * Fail-closed throughout:
 * - Never proxies raw HTTP to owner routes with owner authority; every allowed GET dispatches directly to the team's own
 *   sanitized, bounded host view, and every allowed POST requires an explicit code-registered write handler AND owner opt-in.
 * - Rejects path traversal (`..`, `.`, `%2e`, `%2f`, `//`, `\`, trailing `/`, non-`/__dsh_a2a/`), forbidden route prefixes,
 *   unlisted routes, unsupported HTTP methods, cross-team `team`/`teamId` parameters, unknown query keys, and duplicate query
 *   keys (HTTP parameter pollution).
 * - `GET /__dsh_a2a/user/session` additionally requires `session read` in `assistantScope.allow`, matching 5c's rule that one
 *   command never bypasses another sensitive toggle.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-api
 */

import {
  ASSISTANT_API_WRITE_ROUTES,
  isNeverWriteRoute,
  plainApiPathFault,
  type AssistantScopeRule,
} from './assistant-scope.ts'

/** Closed positive allowlist of team-scoped read-only GET routes an assistant may call via `a2a_user api`. */
export const ASSISTANT_API_GET_ROUTES = [
  '/__dsh_a2a/superagent/teams',
  '/__dsh_a2a/superagent',
  '/__dsh_a2a/superagent/decisions',
  '/__dsh_a2a/superagent/members',
  '/__dsh_a2a/superagent/assistant-calls',
  '/__dsh_a2a/user/sessions',
  '/__dsh_a2a/user/session',
] as const

export type AssistantApiGetRoute = (typeof ASSISTANT_API_GET_ROUTES)[number]

/**
 * Second line of defence on GET (in addition to exact membership in `ASSISTANT_API_GET_ROUTES`): case-insensitive prefix deny
 * list covering owner/admin/global/forbidden routes so no future edit can accidentally open them.
 */
export const ASSISTANT_API_NEVER_GET_ROUTES = [
  '/__dsh_a2a/owner-delegates',
  '/__dsh_a2a/owner-settings',
  '/__dsh_a2a/node-ops',
  '/__dsh_a2a/admin',
  '/__dsh_a2a/canvas',
  '/__dsh_a2a/fleet-canvas-op',
  '/__dsh_a2a/superagent/deliverables',
  '/__dsh_a2a/superagent/builder',
  '/__dsh_a2a/superagent/consent',
  '/__dsh_a2a/superagent/diagnostics',
  '/__dsh_a2a/superagent/staffing',
  '/__dsh_a2a/superagent/models',
  '/__dsh_a2a/superagent/assistant-scope',
  '/__dsh_a2a/superagent/decisions/file',
  '/__dsh_a2a/superagent/peer-channels',
  '/__dsh_a2a/user/session/stop',
  '/__dsh_a2a/user/session/release',
  '/__dsh_a2a/user/session/answer',
  '/__dsh_a2a/user/session/state',
  '/__dsh_a2a/user/session/model',
  '/__dsh_a2a/state',
  '/__dsh_a2a/nodes',
  '/__dsh_a2a/pair',
  '/__dsh_a2a/blob',
  '/__dsh_a2a/net-doctor',
  '/__dsh_a2a/session-log',
  '/__dsh_a2a/remote-session-log',
  '/__dsh_a2a/tasks',
  '/__dsh_a2a/dispatch',
] as const

/** Maximum `limit` for `GET /__dsh_a2a/superagent/assistant-calls` (matches `OWNER_DELEGATE_AUDIT_LIMIT_MAX`). */
export const ASSISTANT_API_CALLS_LIMIT_MAX = 200

const RAW_PATH_MAX = 1024
const QUERY_PARAMS_MAX = 16
const QUERY_VALUE_MAX = 512
const ALLOWED_ARG_KEYS = new Set(['method', 'path', 'query', 'body'])
const CONTROL_OR_FRAGMENT = /[\u0000-\u001f\u007f#\\]/
const GET_ROUTE_SET: ReadonlySet<string> = new Set(ASSISTANT_API_GET_ROUTES)

export interface AssistantApiWriteRequest {
  readonly actor: string
  readonly team: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly body: Readonly<Record<string, unknown>>
}

export type AssistantApiWriteHandler = (req: AssistantApiWriteRequest) => Record<string, unknown>

export interface AssistantApiDeps {
  /** The calling observer's team name (audit team). */
  readonly team: string
  /** Canonical identifiers that name this team (`teamId`, `canvas`, audit team). Any other `team`/`teamId` is refused. */
  readonly teamIds: readonly string[]
  readonly scope: AssistantScopeRule | undefined
  /** Whether `session read` is also allowed in the active scope (required for `GET /__dsh_a2a/user/session`). */
  readonly sessionReadAllowed: boolean
  readonly teamView: () => Record<string, unknown>
  /** Bounded open-only state formatter shared with `a2a_user state`. */
  readonly formatState: (args: { readonly only?: unknown; readonly summaryMax?: unknown }) => Record<string, unknown>
  /** Bounded waiting-cards formatter shared with `a2a_user decisions`. */
  readonly formatDecisions: () => Record<string, unknown>
  readonly membersView: () => Record<string, unknown>
  readonly assistantCalls?: (limit?: number) => Record<string, unknown>
  readonly sessionRead: (actor: string, args: { session_id?: unknown; turns?: unknown }) => Record<string, unknown>
  /** Closed list of code-registered write paths; defaults to `ASSISTANT_API_WRITE_ROUTES` (`[]`). Only tests pass another list. */
  readonly writeRoutes?: readonly string[]
  /** Handlers for code-registered write routes; absent in production while `ASSISTANT_API_WRITE_ROUTES` is empty. */
  readonly writeHandlers?: Readonly<Record<string, AssistantApiWriteHandler>>
}

export interface ParsedAssistantApiCall {
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly body: Readonly<Record<string, unknown>>
}

type ParseResult = { readonly ok: true; readonly call: ParsedAssistantApiCall } | { readonly ok: false; readonly code: 'args' | 'api-not-allowed'; readonly error: string }

const refuseApi = (code: string, error: string): Record<string, unknown> => ({ ok: false, code, command: 'api', error })

/** Whether a path begins with a GET-forbidden route prefix (case-insensitive, prefix match). */
export function isNeverGetRoute(path: string): boolean {
  const lower = path.toLowerCase()
  return ASSISTANT_API_NEVER_GET_ROUTES.some(route => lower.startsWith(route))
}

function parseRawQuery(raw: string): Record<string, string> | string {
  if (raw === '') return 'query string after ? cannot be empty'
  const parts = raw.split('&')
  if (parts.length > QUERY_PARAMS_MAX) return `query may have at most ${String(QUERY_PARAMS_MAX)} parameters`
  const out: Record<string, string> = {}
  for (const part of parts) {
    if (part === '') return 'query contains an empty parameter'
    const eq = part.indexOf('=')
    const rawKey = eq === -1 ? part : part.slice(0, eq)
    const rawVal = eq === -1 ? '' : part.slice(eq + 1)
    let key: string, val: string
    try {
      key = decodeURIComponent(rawKey)
      val = decodeURIComponent(rawVal)
    } catch {
      return 'query contains an invalid percent-encoding'
    }
    if (key === '' || key.length > 64 || CONTROL_OR_FRAGMENT.test(key)) return 'query contains an invalid parameter name'
    if (val.length > QUERY_VALUE_MAX || /[\u0000-\u001f\u007f]/.test(val)) return 'query contains an invalid parameter value'
    if (Object.prototype.hasOwnProperty.call(out, key)) return `duplicate query parameter "${key}" is not allowed`
    out[key] = val
  }
  return out
}

function parseQueryObject(raw: unknown): Record<string, string> | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'query must be a plain object'
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > QUERY_PARAMS_MAX) return `query may have at most ${String(QUERY_PARAMS_MAX)} parameters`
  const out: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key === '' || key.length > 64 || CONTROL_OR_FRAGMENT.test(key)) return 'query contains an invalid parameter name'
    let str: string
    if (typeof value === 'string') str = value
    else if (typeof value === 'number' && Number.isFinite(value)) str = String(value)
    else if (typeof value === 'boolean') str = String(value)
    else return `query.${key} must be a string, number or boolean`
    if (str.length > QUERY_VALUE_MAX || /[\u0000-\u001f\u007f]/.test(str)) return `query.${key} is too long or contains control characters`
    out[key] = str
  }
  return out
}

/**
 * Parse and strictly validate `a2a_user { command: 'api', args }` before dispatch.
 * Rejects path traversal, percent-encoding in pathnames, forbidden methods, duplicate query keys, and body-on-GET.
 */
export function parseAssistantApiArgs(args: Record<string, unknown>): ParseResult {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_ARG_KEYS.has(key)) return { ok: false, code: 'args', error: `unknown api argument "${key.slice(0, 40)}": expected method, path, query, body` }
  }
  const rawMethod = typeof args.method === 'string' ? args.method.trim().toUpperCase() : ''
  if (rawMethod === '') return { ok: false, code: 'args', error: 'method: GET or POST' }
  if (rawMethod !== 'GET' && rawMethod !== 'POST') {
    return { ok: false, code: 'api-not-allowed', error: `method "${rawMethod.slice(0, 20)}" is not allowed; api only allows GET (and registered POST routes in apiWriteAllow)` }
  }
  if (typeof args.path !== 'string' || args.path.trim() === '') return { ok: false, code: 'args', error: 'path: a plain route under /__dsh_a2a/' }
  if (args.path.length > RAW_PATH_MAX || CONTROL_OR_FRAGMENT.test(args.path)) {
    return { ok: false, code: 'api-not-allowed', error: 'path contains disallowed characters or is too long' }
  }
  const qIndex = args.path.indexOf('?')
  const pathname = qIndex === -1 ? args.path : args.path.slice(0, qIndex)
  const fault = plainApiPathFault(pathname)
  if (fault !== undefined) {
    return { ok: false, code: 'api-not-allowed', error: `path ${fault}` }
  }
  let query: Record<string, string> = {}
  if (qIndex !== -1) {
    if (args.query !== undefined) return { ok: false, code: 'args', error: 'pass query parameters either in path or in query, not both' }
    const parsed = parseRawQuery(args.path.slice(qIndex + 1))
    if (typeof parsed === 'string') return { ok: false, code: 'args', error: parsed }
    query = parsed
  } else if (args.query !== undefined) {
    const parsed = parseQueryObject(args.query)
    if (typeof parsed === 'string') return { ok: false, code: 'args', error: parsed }
    query = parsed
  }
  if (rawMethod === 'GET') {
    if (args.body !== undefined) return { ok: false, code: 'args', error: 'GET does not take a body' }
    return { ok: true, call: { method: 'GET', path: pathname, query, body: {} } }
  }
  const rawBody = args.body === undefined ? {} : args.body
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, code: 'args', error: 'body must be a JSON object' }
  }
  return { ok: true, call: { method: 'POST', path: pathname, query, body: rawBody as Record<string, unknown> } }
}

/**
 * Safe audit target for an `a2a_user api` call: `<METHOD>:<plain-pathname>` when both are valid plain forms and fit the audit
 * target budget (`<= 120` chars), never query parameters, body content, traversal payloads or markup.
 */
export function assistantApiAuditTarget(args: Record<string, unknown>): string {
  const method = typeof args.method === 'string' ? args.method.trim().toUpperCase() : ''
  if (method !== 'GET' && method !== 'POST') return ''
  if (typeof args.path !== 'string' || args.path.length > RAW_PATH_MAX || CONTROL_OR_FRAGMENT.test(args.path)) return ''
  const qIndex = args.path.indexOf('?')
  const pathname = qIndex === -1 ? args.path : args.path.slice(0, qIndex)
  if (plainApiPathFault(pathname) !== undefined) return ''
  const target = `${method}:${pathname}`
  return target.length <= 120 ? target : ''
}

function teamMatchFault(ownTeamIds: ReadonlySet<string>, source: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of ['teamId', 'team'] as const) {
    if (!Object.prototype.hasOwnProperty.call(source, key) || source[key] === undefined) continue
    const value = source[key]
    if (typeof value !== 'string' || value.trim() === '' || !ownTeamIds.has(value)) {
      return 'api is bound to your own team only'
    }
  }
  return undefined
}

function unknownQueryKey(query: Readonly<Record<string, string>>, allowed: ReadonlySet<string>): string | undefined {
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) return key
  }
  return undefined
}

function parseIntParam(raw: string | undefined, name: string, min: number, max: number): number | undefined | string {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw)) return `${name} must be an integer from ${String(min)} to ${String(max)}`
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer from ${String(min)} to ${String(max)}`
  return n
}

const Q_TEAM_ONLY = new Set(['teamId', 'team'])
const Q_STATE = new Set(['teamId', 'team', 'only', 'summaryMax'])
const Q_CALLS = new Set(['teamId', 'team', 'limit'])
const Q_SESSION = new Set(['teamId', 'team', 'id', 'session_id', 'turns'])

/**
 * Execute one validated, audited `a2a_user { command: 'api' }` call for the caller's own team.
 */
export function runAssistantApi(deps: AssistantApiDeps, actor: string, raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseAssistantApiArgs(raw)
  if (!parsed.ok) return refuseApi(parsed.code, parsed.error)
  const { method, path, query, body } = parsed.call
  const ownTeams = new Set([deps.team, ...deps.teamIds].filter(id => typeof id === 'string' && id !== ''))

  if (method === 'GET') {
    if (isNeverGetRoute(path) || !GET_ROUTE_SET.has(path)) {
      return refuseApi('api-not-allowed', `GET ${path} is not on the assistant read allowlist`)
    }
    const teamFault = teamMatchFault(ownTeams, query)
    if (teamFault !== undefined) return refuseApi('not-team', teamFault)

    switch (path as AssistantApiGetRoute) {
      case '/__dsh_a2a/superagent/teams': {
        const extra = unknownQueryKey(query, Q_TEAM_ONLY)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        return { ok: true, command: 'api', method: 'GET', path, teams: [deps.teamView()] }
      }
      case '/__dsh_a2a/superagent': {
        const extra = unknownQueryKey(query, Q_STATE)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        const only = query.only === undefined ? undefined : query.only.split(',').map(s => s.trim())
        if (only !== undefined && (only.length === 0 || only.some(s => s === ''))) return refuseApi('args', 'query.only must name one or more sections separated by commas')
        let summaryMax: number | undefined
        if (query.summaryMax !== undefined) {
          if (!/^\d+$/.test(query.summaryMax)) return refuseApi('args', 'query.summaryMax must be a whole number')
          summaryMax = Number(query.summaryMax)
        }
        const out = deps.formatState({ only, summaryMax })
        return out.ok === true ? { ...out, command: 'api', method: 'GET', path } : { ...out, command: 'api' }
      }
      case '/__dsh_a2a/superagent/decisions': {
        const extra = unknownQueryKey(query, Q_TEAM_ONLY)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        const out = deps.formatDecisions()
        return out.ok === true ? { ...out, command: 'api', method: 'GET', path } : { ...out, command: 'api' }
      }
      case '/__dsh_a2a/superagent/members':
      case '/__dsh_a2a/user/sessions': {
        const extra = unknownQueryKey(query, Q_TEAM_ONLY)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        return { ok: true, command: 'api', method: 'GET', path, ...deps.membersView() }
      }
      case '/__dsh_a2a/superagent/assistant-calls': {
        const extra = unknownQueryKey(query, Q_CALLS)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        const limit = parseIntParam(query.limit, 'limit', 1, ASSISTANT_API_CALLS_LIMIT_MAX)
        if (typeof limit === 'string') return refuseApi('args', limit)
        if (deps.assistantCalls === undefined) return refuseApi('not-available', 'this host keeps no assistant call audit to read')
        const out = deps.assistantCalls(limit)
        return out.ok === true ? { ...out, command: 'api', method: 'GET', path } : { ...out, command: 'api' }
      }
      case '/__dsh_a2a/user/session': {
        const extra = unknownQueryKey(query, Q_SESSION)
        if (extra !== undefined) return refuseApi('args', `query.${extra} is not accepted by GET ${path}`)
        if (!deps.sessionReadAllowed) {
          return refuseApi('not-in-scope', 'reading a teammate session through api also requires session read in assistantScope.allow')
        }
        if (query.id !== undefined && query.session_id !== undefined && query.id !== query.session_id) {
          return refuseApi('args', 'query.id and query.session_id must match when both are given')
        }
        const session_id = query.id ?? query.session_id
        if (session_id === undefined || session_id.trim() === '') return refuseApi('args', 'query.id (or query.session_id) is required')
        let turns: number | undefined
        if (query.turns !== undefined) {
          if (!/^\d+$/.test(query.turns)) return refuseApi('args', 'query.turns must be a whole number')
          turns = Number(query.turns)
        }
        const out = deps.sessionRead(actor, { session_id, ...(turns !== undefined ? { turns } : {}) })
        return out.ok === true ? { ...out, command: 'api', method: 'GET', path } : { ...out, command: 'api' }
      }
    }
  }

  // POST (write): 4-layer defence in depth — plain path (done), NEVER_ROUTES, owner's apiWriteAllow, AND code-registered list+handler.
  if (isNeverWriteRoute(path)) {
    return refuseApi('api-not-allowed', `POST ${path} is a route an assistant may never call`)
  }
  const writeAllow = deps.scope?.apiWriteAllow ?? []
  if (!writeAllow.includes(path)) {
    return refuseApi('api-not-allowed', `POST ${path} is not listed in assistantScope.apiWriteAllow`)
  }
  const registeredWrites = deps.writeRoutes ?? ASSISTANT_API_WRITE_ROUTES
  if (!registeredWrites.includes(path)) {
    return refuseApi('api-not-allowed', `POST ${path} is not a registered assistant write route`)
  }
  const handler = deps.writeHandlers?.[path]
  if (handler === undefined) {
    return refuseApi('api-not-allowed', `POST ${path} has no registered assistant write handler`)
  }
  const queryTeamFault = teamMatchFault(ownTeams, query)
  if (queryTeamFault !== undefined) return refuseApi('not-team', queryTeamFault)
  const bodyTeamFault = teamMatchFault(ownTeams, body)
  if (bodyTeamFault !== undefined) return refuseApi('not-team', bodyTeamFault)

  const out = handler({ actor, team: deps.team, path, query, body })
  return out.ok === true ? { ...out, command: 'api', method: 'POST', path } : { ...out, command: 'api' }
}
