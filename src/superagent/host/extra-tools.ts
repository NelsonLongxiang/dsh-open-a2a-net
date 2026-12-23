/**
 * #920: validate `extraTools` entries against the tools actually registered on this host and in each
 * member's scope, surface missing registrations and closest public-name candidates at write time, in
 * team state, and in team health.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/extra-tools
 */
import type { HealthProblem } from './health-reminders.ts'
import type { TeamSettings } from './policy.ts'
import { blockableTool, grantClass, grantableTool, roleToolRefusal } from './role-tools.ts'

export type UnresolvedExtraToolReason =
  | 'tool-registry-unavailable'
  | 'mcp-server-unregistered'
  | 'team-mcp-server-missing'
  | 'tool-not-registered'
  | 'not-in-session-scope'
  | 'session-scope-unknown'
  | 'blocked-by-policy'
  | 'not-grantable'

export interface UnresolvedExtraTool {
  readonly role: 'router' | 'member'
  readonly name: string
  readonly reason: UnresolvedExtraToolReason
  readonly server?: string
  readonly session?: string
  readonly suggestions?: readonly string[]
  readonly nextStep: string
}

export interface MemberToolsView {
  readonly session: string
  readonly name?: string
  readonly role: 'router' | 'member' | 'observer'
  readonly sessionLoaded: boolean
  readonly effective: readonly string[]
  readonly unresolved: readonly UnresolvedExtraTool[]
}

export interface ParsedMcpToolName {
  readonly kind: 'mcp' | 'team'
  readonly server: string
  readonly tool: string
}

/** Parse `mcp__<server>__<tool>` or `team__<server>__<tool>`; undefined for plain tool names. */
export function parseMcpToolName(name: string): ParsedMcpToolName | undefined {
  const kind = name.startsWith('mcp__') ? 'mcp' : name.startsWith('team__') ? 'team' : undefined
  if (kind === undefined) return undefined
  const rest = name.slice(kind === 'mcp' ? 5 : 6)
  const sep = rest.indexOf('__')
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  return { kind, server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

/** Bounded Levenshtein distance for short tool names (names are capped at 64 chars by policy). */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  let curr = new Array<number>(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
    }
    const swap = prev
    prev = curr
    curr = swap
  }
  return prev[b.length]!
}

/**
 * Closest registered public tool names for a mistyped or wrong-prefix extraTools entry (#920 comment 7164527357).
 * Prioritizes exact tool suffix matches on another MCP server (e.g. `mcp__workbench-market__dataset_list`
 * -> `mcp__json-workbench-market__dataset_list`), then close names on the same server, then close full names.
 */
export function closestTools(target: string, registered: readonly string[], limit = 3): string[] {
  const unique = [...new Set(registered)].filter(name => name !== target)
  if (unique.length === 0 || limit <= 0) return []
  const tLow = target.toLowerCase()
  const tp = parseMcpToolName(target)
  const scored: Array<{ name: string; score: number }> = []
  for (const cand of unique) {
    const cLow = cand.toLowerCase()
    const cp = parseMcpToolName(cand)
    if (tp !== undefined && cp !== undefined) {
      const tpTool = tp.tool.toLowerCase()
      const cpTool = cp.tool.toLowerCase()
      const tpSrv = tp.server.toLowerCase()
      const cpSrv = cp.server.toLowerCase()
      if (cpTool === tpTool) {
        const sub = cpSrv.includes(tpSrv) || tpSrv.includes(cpSrv) ? 0 : 100
        const kindPenalty = cp.kind === tp.kind ? 0 : 50
        scored.push({ name: cand, score: sub + kindPenalty + levenshtein(tpSrv, cpSrv) })
        continue
      }
      if (cp.kind === tp.kind && cpSrv === tpSrv) {
        const d = levenshtein(tpTool, cpTool)
        const maxTool = Math.max(tpTool.length, cpTool.length)
        if (cpTool.includes(tpTool) || tpTool.includes(cpTool) || d <= Math.max(3, Math.floor(maxTool * 0.45))) {
          scored.push({ name: cand, score: 1000 + d })
          continue
        }
      }
    }
    const d = levenshtein(tLow, cLow)
    const maxLen = Math.max(tLow.length, cLow.length)
    const subMatch = tLow.length >= 4 && (cLow.includes(tLow) || tLow.includes(cLow))
    if (subMatch || d <= Math.max(3, Math.floor(maxLen * 0.35))) {
      scored.push({ name: cand, score: 2000 + d })
    }
  }
  scored.sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const exactToolHits = scored.filter(s => s.score < 1000)
  const pool = exactToolHits.length > 0 ? exactToolHits : scored
  return pool.slice(0, limit).map(s => s.name)
}

function configuredServers(registered: readonly string[], teamMcpServers: readonly string[]): { hostMcp: Set<string>; teamMcp: Set<string> } {
  const hostMcp = new Set<string>()
  const teamMcp = new Set<string>(teamMcpServers)
  for (const name of registered) {
    const parsed = parseMcpToolName(name)
    if (parsed === undefined) continue
    if (parsed.kind === 'mcp') hostMcp.add(parsed.server)
    else teamMcp.add(parsed.server)
  }
  return { hostMcp, teamMcp }
}

function classifyMissing(
  role: 'router' | 'member',
  name: string,
  registered: readonly string[] | undefined,
  servers: { hostMcp: Set<string>; teamMcp: Set<string> },
): UnresolvedExtraTool {
  const parsed = parseMcpToolName(name)
  if (registered === undefined) return {
    role, name, reason: 'tool-registry-unavailable',
    ...(parsed !== undefined ? { server: parsed.server } : {}),
    nextStep: 'The host tool registry is unavailable; this entry is not confirmed effective. Check host tool discovery and read team state again. This does not establish whether an MCP server is configured or connected.',
  }
  const suggestions = closestTools(name, registered)
  const sug = suggestions.length > 0 ? { suggestions } : {}
  const sugHint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(', ')}?` : ''
  if (parsed?.kind === 'mcp' && !servers.hostMcp.has(parsed.server)) {
    return {
      role,
      name,
      reason: 'mcp-server-unregistered',
      server: parsed.server,
      ...sug,
      nextStep: `No tools from MCP server "${parsed.server}" are registered on this host; its configuration and connection state are unknown. Check host DSH MCP settings (cordis.yml / MCP connectors) and discovery status, or use a registered public tool name.${sugHint}`,
    }
  }
  if (parsed?.kind === 'team' && !servers.teamMcp.has(parsed.server)) {
    return {
      role,
      name,
      reason: 'team-mcp-server-missing',
      server: parsed.server,
      ...sug,
      nextStep: `Team MCP server "${parsed.server}" is not configured in this team's mcp settings. Add it under team settings -> mcp or update extraTools.${sugHint}`,
    }
  }
  return {
    role,
    name,
    reason: 'tool-not-registered',
    ...(parsed !== undefined ? { server: parsed.server } : {}),
    ...sug,
    nextStep: parsed !== undefined
      ? `Tool "${name}" is not registered. Check MCP server "${parsed.server}" configuration and discovery status; registrations do not prove its configuration state.${sugHint}`
      : `Tool "${name}" is not registered on this host.${sugHint}`,
  }
}

/** Resolve all configured extraTools entries against the host's registered tool names. */
export function resolveExtraTools(
  extraTools: TeamSettings['extraTools'],
  registered: readonly string[] | undefined,
  teamMcpServers: readonly string[] = [],
): { readonly effective: { readonly router: readonly string[]; readonly member: readonly string[] }; readonly unresolved: readonly UnresolvedExtraTool[] } {
  const regSet = new Set(registered)
  const servers = configuredServers(registered ?? [], teamMcpServers)
  const effective = { router: [] as string[], member: [] as string[] }
  const unresolved: UnresolvedExtraTool[] = []
  for (const role of ['router', 'member'] as const) {
    const seen = new Set<string>()
    for (const name of extraTools?.[role] ?? []) {
      if (seen.has(name)) continue
      seen.add(name)
      if (role === 'router' && !grantableTool('router', name)) {
        unresolved.push({ role, name, reason: 'not-grantable', nextStep: `Tool "${name}" cannot be granted to the router role.` })
        continue
      }
      // Preserve the existing host-registration view when known; only fill the previously silent unknown-registry path.
      if (role === 'member' && registered === undefined && roleToolRefusal(role, name, undefined, extraTools?.member) !== undefined) {
        unresolved.push({ role, name, reason: 'not-grantable', nextStep: `Tool "${name}" is refused by the existing member role policy.` })
        continue
      }
      if (regSet.has(name)) effective[role].push(name)
      else unresolved.push(classifyMissing(role, name, registered, servers))
    }
  }
  return { effective, unresolved }
}

/** Per-member view of effective and unresolved extraTools for superagent state and `a2a-net user state`. */
export function buildMemberToolsView(
  settings: TeamSettings,
  registered: readonly string[] | undefined,
  sessionToolsOf: ((sessionId: string) => readonly string[] | undefined) | undefined,
  sessionLoadedOf: ((sessionId: string) => boolean) | undefined,
  memberNameOf: (sessionId: string) => string | undefined,
  isAssistant?: (sessionId: string) => boolean,
  toolsKnown?: (sessionId: string) => boolean,
): MemberToolsView[] {
  const regSet = new Set(registered)
  const teamMcpServers = (settings.mcp ?? []).map(s => s.name)
  const servers = configuredServers(registered ?? [], teamMcpServers)
  const blocked = settings.blockedTools ?? []
  const entries: Array<{ session: string; role: 'router' | 'member' | 'observer' }> = []
  const seenSessions = new Set<string>()
  if (settings.router !== undefined) {
    seenSessions.add(settings.router)
    entries.push({ session: settings.router, role: 'router' })
  }
  for (const id of settings.members) {
    if (id.includes('@') || seenSessions.has(id) || isAssistant?.(id) === true) continue
    seenSessions.add(id)
    entries.push({ session: id, role: settings.observers.includes(id) ? 'observer' : 'member' })
  }
  return entries.map(({ session, role }) => {
    const cls = grantClass(role)
    const configured = settings.extraTools?.[cls] ?? []
    const visible = sessionToolsOf?.(session)
    const loaded = visible !== undefined || sessionLoadedOf?.(session) === true
    const visibleSet = visible !== undefined ? new Set(visible) : undefined
    const effective: string[] = []
    const unresolved: UnresolvedExtraTool[] = []
    const seen = new Set<string>()
    for (const name of configured) {
      if (seen.has(name)) continue
      seen.add(name)
      if (role === 'router' && !grantableTool('router', name)) {
        unresolved.push({ role: cls, name, reason: 'not-grantable', nextStep: `Tool "${name}" cannot be granted to the router role.` })
        continue
      }
      if (role !== 'router' && blocked.includes(name) && blockableTool(role, name)) {
        unresolved.push({ role: cls, name, reason: 'blocked-by-policy', nextStep: `Tool "${name}" is blocked by blockedTools for this team's members; remove it from blockedTools to allow it.` })
        continue
      }
      if (roleToolRefusal(role, name, undefined, configured, blocked) !== undefined) {
        unresolved.push({ role: cls, name, reason: 'not-grantable', nextStep: `Tool "${name}" is refused by the existing ${role} role policy.` })
        continue
      }
      if (visibleSet !== undefined) {
        if (visibleSet.has(name)) effective.push(name)
        else if (regSet.has(name)) unresolved.push({ role: cls, name, session, reason: 'not-in-session-scope', nextStep: `Tool "${name}" is registered on this host, but not visible in session ${session}'s tool scope.` })
        else unresolved.push(classifyMissing(cls, name, registered, servers))
      } else {
        if (regSet.has(name) || toolsKnown?.(session) === false) unresolved.push({ role: cls, name, session, reason: 'session-scope-unknown', nextStep: `Tool "${name}" is ${regSet.has(name) ? 'registered' : 'not registered for the whole host'}, ${regSet.has(name) ? 'but' : 'and'} this session's tool scope is unknown. Load the session and verify its scope before treating the tool as effective.` })
        else unresolved.push(classifyMissing(cls, name, registered, servers))
      }
    }
    const display = memberNameOf(session)
    return {
      session,
      ...(display !== undefined && display !== session ? { name: display } : {}),
      role,
      sessionLoaded: loaded,
      effective,
      unresolved,
    }
  })
}

/**
 * Group unresolved extraTools by reason and tool/server, preserving affected sessions and name candidates.
 * Registration absence alone never proves that a host MCP server is unconfigured.
 */
export function unresolvedExtraToolHealth(unresolved: readonly UnresolvedExtraTool[]): HealthProblem[] {
  const groups = new Map<string, { title: string; reason: UnresolvedExtraToolReason; names: Set<string>; sessions: Set<string>; suggestions: Set<string> }>()
  for (const item of unresolved) {
    const byServer = item.reason === 'mcp-server-unregistered' || item.reason === 'team-mcp-server-missing'
    const title = byServer ? (item.reason === 'team-mcp-server-missing' ? 'team:' : '') + (item.server ?? item.name) : item.name
    const key = item.reason + ':' + title
    let group = groups.get(key)
    if (group === undefined) {
      group = { title, reason: item.reason, names: new Set(), sessions: new Set(), suggestions: new Set() }
      groups.set(key, group)
    }
    group.names.add(item.name)
    if (item.session !== undefined) group.sessions.add(item.session)
    for (const suggestion of item.suggestions ?? []) group.suggestions.add(suggestion)
  }
  return [...groups.values()].map(group => ({
    code: 'extra-tool-unresolved',
    title: group.title,
    reason: group.reason,
    detail: [...group.names, ...(group.sessions.size > 0 ? ['sessions: ' + [...group.sessions].join(', ')] : []), ...[...group.suggestions].slice(0, 3)].join('; '),
  }))
}
