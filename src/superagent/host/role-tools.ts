/**
 * superagent design v4, PR-D: what the router and the members may call, enforced by the host.
 *
 * Upstream gives its main Session and its Executor Sessions their own agent presets (`dsh-superagent-router`,
 * `dsh-superagent-worker`) and restricts a worker to `WORK_TOOLS`. Here the router and the members are existing sessions
 * the owner named (S39: no new sessions), so a preset chosen at creation cannot carry the rule. The host carries it:
 * - a global tool guard refuses every call outside the role's list, whatever preset the session runs under, including
 *   calls from a subagent of a role session (it inherits the role);
 * - each live role session's visible tools are restricted to the same list, so its model is not offered the rest.
 * - every other session is not offered the team's tools at all: the engine is on by default, and a session outside a team
 *   has no use for them.
 *
 * The router decides only through `superagent_*`. A member keeps upstream's work tools without the ones that reach other
 * sessions (`subagent`, `send_message`, `list_agents`, `interrupt_agent`), plus `a2a_ticket_report` and `a2a_file_fetch`:
 * no `a2a_route` or `a2a_report`, so no A2A side channel exists at the tool layer either (the route seams refuse it too).
 * `run_code` is the tool runtime's transport: each call it makes is guarded on its own.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/role-tools
 */

export type Role = 'router' | 'member' | 'observer' | 'builder' | 'assistant'
import { isDeskSessionId } from '../../desk.ts'

/** The router's tools: upstream orchestrator_route / _read / _reply / _ticket_request_status. */
/**
 * The agent presets a team's sessions run under (shipped in this package's bundle layer, cordis.patch.yml): the router's
 * composition is read-only routing, a member's is the work tools; the persona carries the role. The host refuses a router
 * or member on any other preset, so the role's boundary is the composition, not instructions in cards.
 */
export const ROUTER_PRESET = 'superagent-router'
export const MEMBER_PRESET = 'superagent-member'
export const MEMBER_WORK_PRESET = 'superagent-member-work'
export const MEMBER_PRESETS: ReadonlySet<string> = new Set([MEMBER_PRESET, MEMBER_WORK_PRESET])
/** A member who may also open tickets (design D15): the preset is what makes a session one. */
export const OBSERVER_PRESET = 'superagent-observer'
/** The team builder (组队顾问, docs/design/superagent-builder.md TB1): no team role; it reads and proposes, the owner decides. */
export const BUILDER_PRESET = 'superagent-builder'
/** Personal assistant (#971, workbench-market#1107): assigned seat excluded from team dispatch flow; acts via market MCP tools. */
export const ASSISTANT_PRESET = 'personal-assistant'

/**
 * DSH's schedule tools, for each role's own session (owner 2026-11-10): reminders and follow-ups it keeps for itself. A target
 * other than `this_session` would open new sessions outside the team, so the guard refuses it. Two generations of the tool are
 * in use: DSH 0.2.2 has create/edit/list/view and a required `target`; DSH 0.2.1 has create/list/update/delete, no `target`
 * at all, and binds every task to the calling session (a 0.2.1 host, 2026-11-11). Both sets are listed; a session sees the
 * ones its DSH registers.
 */
export const SCHEDULE_TOOLS: readonly string[] = ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', 'schedule_update', 'schedule_delete']

/** Read-only and about the session itself: which identity and team it is (owner 2026-11-10). */
export const SELF_TOOLS: readonly string[] = ['a2a_whoami']

/**
 * The session's own lessons and wrap-up self-check (dsh-prompt-templates, its LESSON_SELF_TOOLS): each takes its session from
 * the calling agent (exec.agent.session.header.id), never from a parameter, and reads or writes only that session's own rows
 * and session-scoped templates; no other session, file, shell or credential, and a proposed lesson type stays pending until
 * the owner approves it. The allowlisted roles (router, builder) need them to close a workshop card round; members and
 * observers have them already (they are not on MEMBER_DENY). Not team tools: a session outside a team keeps them too.
 */
export const SELF_REFLECT_TOOLS: readonly string[] = ['lesson_write', 'lesson_none', 'lesson_keep', 'lesson_timeline', 'lesson_type_propose', 'selfcheck_write', 'selfcheck_conclude']

/**
 * ygl-trees, the team's memory, through its MCP server (the presets mount it as `ygl`; the server runs outside the session's
 * sandbox, which keeps the CLI from opening the shared workspace). Its MCP face has no delete or admin action. The router
 * only reads; members and observers read, write, verify and check health (owner 2026-11-10). `trees` (ygl-trees/1) is the
 * same server's single entry point: the router gets it narrowed to the old read routes; the old four names stay for one release.
 */
/** ygl-trees' single progressive-disclosure tool (ygl-trees PR #311, contract ygl-trees/1): {domain, action, params}. */
export const YGL_TREES = 'mcp__ygl__trees'
/**
 * The routes the old read-only `mcp__ygl__read` tool offered (ygl-trees master 546976ac, packages/ops/tools/src/mcp.ts
 * READ_ROUTES). Through `trees` the router keeps exactly these, plus `help`: its reading does not shrink and nothing else is
 * added. Read and write action names never overlap there, so a write route never matches.
 */
export const YGL_TREES_READ_ROUTES: Readonly<Record<string, readonly string[]>> = {
  agent: ['brief', 'match', 'log'], kb: ['search', 'list', 'show'], library: ['list', 'show'],
  research: ['query-list', 'source-list', 'source-search', 'source-show', 'evidence-list', 'evidence-show', 'claim-list', 'claim-show', 'claim-evaluate', 'claim-calibration', 'predict-list'],
  tree: ['state', 'list', 'show'], node: ['can', 'ready', 'path', 'ancestors', 'descendants', 'validate'], task: ['list'], rel: ['list'],
  produce: ['report-show', 'report-list'], project: ['list', 'show'], db: ['stats', 'timeline'], skill: ['list', 'match', 'show'],
}
const plainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
/**
 * Why a router's `trees` call is refused (owner's option A), or undefined for help and the old read routes. #897 review B2:
 * the outer shape is checked as ygl-trees' dispatcher checks it before dispatch (546976ac mcp-trees.ts): an object with only
 * domain, action and params; params, when present, a plain object; help takes at most params.action. The parameters of a
 * read route are then the dispatcher's to validate against that route's schema: none of them can turn a read into a write.
 */
export function yglTreesReadRefusal(args: unknown): string | undefined {
  const refuse = (what: string): string => `[superagent-role-tools] the team router only reads the team's memory: ${YGL_TREES} takes help and the read routes, not ${what}`
  if (!plainObject(args)) return refuse('a call that is not an object')
  const extra = Object.keys(args).find(k => k !== 'domain' && k !== 'action' && k !== 'params')
  if (extra !== undefined) return refuse(`an unknown field ${JSON.stringify(extra)}`)
  if (Object.prototype.hasOwnProperty.call(args, 'params') && !plainObject(args.params)) return refuse('params that are not an object')
  const { domain, action } = args as { domain?: unknown; action?: unknown }
  // #897 re-review B2: the selectors are checked before any of them goes into the refusal's text, so no value can throw there.
  if (action !== undefined && typeof action !== 'string') return refuse('an action that is not a string')
  if (domain !== undefined && typeof domain !== 'string') return refuse('a domain that is not a string')
  if (action === 'help') {
    const helpExtra = plainObject(args.params) ? Object.keys(args.params).find(k => k !== 'action') : undefined
    if (helpExtra !== undefined) return refuse(`help with params.${JSON.stringify(helpExtra)}`)
    return undefined
  }
  if (typeof domain === 'string' && typeof action === 'string' && Object.prototype.hasOwnProperty.call(YGL_TREES_READ_ROUTES, domain) && YGL_TREES_READ_ROUTES[domain]!.includes(action)) return undefined
  return refuse(`${domain ?? '?'}/${action ?? '?'}`)
}
export const YGL_READ_TOOLS: readonly string[] = ['mcp__ygl__read', YGL_TREES]
export const YGL_WORK_TOOLS: readonly string[] = [...YGL_READ_TOOLS, 'mcp__ygl__write', 'mcp__ygl__verify', 'mcp__ygl__doctor']

/** The router's reads (owner 2026-11-18): files, search and skills, to see which member and repository a request fits. */
export const ROUTER_READ_TOOLS: readonly string[] = ['read', 'glob', 'grep', 'skill']

export const ROUTER_TOOLS: readonly string[] = [...SCHEDULE_TOOLS, ...SELF_TOOLS, ...SELF_REFLECT_TOOLS, ...YGL_READ_TOOLS, ...ROUTER_READ_TOOLS, 'a2a_tool_request', 'a2a_outbound_request', 'superagent_route', 'superagent_split', 'superagent_read', 'superagent_reply', 'superagent_status', 'superagent_note', 'superagent_request', 'superagent_assign', 'superagent_rules_propose', 'superagent_rules_apply', 'superagent_decision_propose']

/** Upstream `WORK_TOOLS` (src/app/sessions.ts) without the tools that start, list, message or interrupt other sessions. */
export const MEMBER_WORK_TOOLS: readonly string[] = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list',
  'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write']

/** A member's tools: its work tools, its report, the file channel for inputs it was handed, and proposing new work (#717). */
export const MEMBER_TOOLS: readonly string[] = [...MEMBER_WORK_TOOLS, ...SCHEDULE_TOOLS, ...SELF_TOOLS, ...YGL_WORK_TOOLS, 'a2a_outbound_request', 'a2a_decision_decide', 'a2a_ticket_read', 'a2a_ticket_report', 'a2a_ticket_ack', 'a2a_ticket_handback', 'a2a_ticket_request', 'a2a_member_rules_propose', 'a2a_member_rules_apply', 'a2a_file_fetch']

/** An observer's tools: a member's, and its own decision cards (design D15; since #717 every member may file a request). */
export const OBSERVER_TOOLS: readonly string[] = [...MEMBER_TOOLS, 'a2a_decision_propose', 'a2a_ticket_note', 'a2a_card_cast', 'a2a_card_queue', 'a2a_card_draft']

/** #791: the network as this host sees it, read-only — peers, routes in flight, the task ledger, reachable teams. Nothing sends. */
export const BUILDER_CHECK_TOOLS: readonly string[] = ['a2a_status', 'a2a_tasks', 'a2a_teams']
/** #791: an issue drafted by the builder, filed by the host only after the owner's own typed message (D10). */
export const BUILDER_ISSUE_TOOLS: readonly string[] = ['superagent_issue_propose', 'superagent_issue_file']

/**
 * The team builder's tools (TB2): its own inventory and the rule templates, read-only files and skills, and its own schedules
 * and identity. Everything else is refused at the call, whatever its preset carries: no shell, no writes, no other session, no
 * A2A sending, no canvas or team route. A loaded skill is text to read: it grants no tool, and what a skill's text asks for
 * does not widen this list (#83). Blueprints (BS2) go to the host's staffing executor, never straight to a route.
 * #791: it also reads the network to check itself, and drafts issues the host files after the owner agrees.
 */
export const BUILDER_TOOLS: readonly string[] = [...SCHEDULE_TOOLS, ...SELF_TOOLS, ...SELF_REFLECT_TOOLS, ...BUILDER_CHECK_TOOLS, 'read', 'glob', 'grep', 'skill', 'superagent_net_doctor', 'superagent_org_read', 'superagent_rule_templates', 'superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw', ...BUILDER_ISSUE_TOOLS]

/**
 * #971: the personal assistant's built-in tools (read-only checks, its own schedules, follow-up checklist, presenting
 * summaries, and self-reflection). On top of this list, only host MCP tools from explicitly declared non-ygl market
 * MCP server names (default: none, fail-closed) are allowed; arbitrary host MCP servers, member extraTools grants,
 * shell, file writes, team execution/routing tools, ygl-trees, and cross-session tools are refused.
 */
export const ASSISTANT_TOOLS: readonly string[] = [...SCHEDULE_TOOLS, ...SELF_TOOLS, ...SELF_REFLECT_TOOLS, ...ROUTER_READ_TOOLS, 'todo_write', 'present']

/** Whether `name` is `mcp__<server>__<tool>` for an explicitly declared non-ygl MCP server (#971). */
export function isAllowedAssistantMcpTool(name: string, allowedMcpServers: readonly string[]): boolean {
  if (allowedMcpServers.length === 0 || !name.startsWith('mcp__')) return false
  const rest = name.slice(5)
  const sep = rest.indexOf('__')
  if (sep <= 0 || sep + 2 >= rest.length) return false
  const server = rest.slice(0, sep)
  return server !== 'ygl' && allowedMcpServers.includes(server)
}

/** The tools only a team's sessions have: a session with no role is not offered them. */
const PEER_CHANNEL_TOOL = 'a2a_team_message'
/** #931 R2b: the observer's way to the owner's commands, offered only while the owner's assistant scope is on. */
export const ASSISTANT_USER_TOOL = 'a2a_user'
/** #971: personal-assistant confirmation-card proposal door, offered only while `assistantCardPropose` is on. */
export const ASSISTANT_DECISION_PROPOSE_TOOL = 'a2a_assistant_decision_propose'

export const TEAM_TOOLS: readonly string[] = [...ROUTER_TOOLS.filter(name => !SCHEDULE_TOOLS.includes(name) && !SELF_TOOLS.includes(name) && !SELF_REFLECT_TOOLS.includes(name) && !YGL_READ_TOOLS.includes(name) && !ROUTER_READ_TOOLS.includes(name)), 'a2a_ticket_read', 'a2a_ticket_report', PEER_CHANNEL_TOOL, 'a2a_ticket_ack', 'a2a_ticket_handback', 'a2a_member_rules_propose', 'a2a_member_rules_apply', 'a2a_ticket_request', 'a2a_decision_propose', 'a2a_ticket_note', 'a2a_card_cast', 'a2a_card_queue', 'a2a_card_draft', 'a2a_decision_decide', 'superagent_net_doctor', 'superagent_org_read', 'superagent_rule_templates', 'superagent_blueprint_propose', 'superagent_blueprint_apply', 'superagent_blueprint_withdraw', ...BUILDER_ISSUE_TOOLS, ASSISTANT_USER_TOOL, ASSISTANT_DECISION_PROPOSE_TOOL]

/**
 * Design tool-requests T6 (owner 2026-11-11: granting tools one by one was too much to operate). A member or an observer may
 * use every tool its host offers, the owner's MCP servers and plugins included, except these, which leave the team: other
 * sessions and subagents, the host's plugins, a question that waits on a person in the UI (a team asks on a decision card),
 * and the A2A network's own sending, joining and settings. The router keeps its list.
 */
export const MEMBER_DENY: readonly string[] = ['subagent', 'subagent_fork', 'list_subagent_models', 'interrupt_agent', 'list_agents', 'send_message', 'workflow',
  'plugin_manager', 'ask_user_question', 'a2a_route', 'a2a_file_send', 'a2a_team_join', 'a2a_team_leave', 'a2a_exposure', 'a2a_report']
/** Names that start or reach other sessions, whatever plugin brings them: refused at the call even when not hidden. */
export const BOUNDARY_NAME = /subagent|^task$|^agents?$|^session[_/]|^sessions?$/i

/** Whether a tool leaves the team for a member or an observer (T6): the boundary list, another role's team tools, or ygl-trees beyond its own. */
export function memberBoundary(role: Role, name: string): boolean {
  if (roleTools(role).includes(name)) return false
  return MEMBER_DENY.includes(name) || BOUNDARY_NAME.test(name) || TEAM_TOOLS.includes(name) || name.startsWith('mcp__ygl__')
}

/** The tool runtime's own transport (programmatic tool calling); never restricted, every inner call is guarded. */
const TRANSPORT = new Set(['run_code'])

export function roleTools(role: Role): readonly string[] {
  return role === 'router' ? ROUTER_TOOLS : role === 'builder' ? BUILDER_TOOLS : role === 'assistant' ? ASSISTANT_TOOLS : role === 'observer' ? OBSERVER_TOOLS : MEMBER_TOOLS
}

/** Why a schedule call would reach beyond the calling session, or undefined when it stays in it. */
export function scheduleTargetRefusal(name: string, args: unknown): string | undefined {
  if (!name.startsWith('schedule_')) return undefined
  const target = args !== null && typeof args === 'object' ? (args as { target?: unknown }).target : undefined
  // No target: DSH 0.2.1 has none and binds the task to the calling session; on 0.2.2 create requires one, so DSH refuses the
  // call itself; an edit without one keeps the task's, which a team session could only have made this_session.
  if (target === undefined || target === 'this_session') return undefined
  return `[superagent-role-tools] a team session schedules only for itself: target must be this_session, not ${String(target)} (a new session would sit outside the team)`
}

/** Why a role session may not call a tool, or undefined when it may. */
/**
 * Whether a tool outside a role's list may be asked for (design tool-requests T2): never the team's own protocol tools, a
 * route out of the team, team membership, subagents or other sessions, nor the ygl-trees tools each role is narrowed to.
 */
export function grantableTool(role: Role, name: string): boolean {
  if (role === 'assistant' || role === 'builder') return false
  if (roleTools(role).includes(name) || TEAM_TOOLS.includes(name) || TRANSPORT.has(name) || name === ROOT_TOOL) return false
  if (['a2a_route', 'a2a_file_send', 'a2a_team_join', 'a2a_team_leave'].includes(name) || name.startsWith('mcp__ygl__') || name.startsWith('schedule_')) return false
  return !/subagent|^task$|^agent$|^session[_/]|^sessions?$/i.test(name) && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(name)
}

/** The role class a granted tool is kept under: an observer shares the members' grants (design tool-requests T1); assistant and builder take no team extraTools. */
export function grantClass(role: 'router' | 'member' | 'observer'): 'router' | 'member'
export function grantClass(role: Role): 'router' | 'member' | undefined
export function grantClass(role: Role): 'router' | 'member' | undefined {
  return role === 'router' ? 'router' : role === 'member' || role === 'observer' ? 'member' : undefined
}

/**
 * #825 review: what the owner's blockedTools can take from a member or an observer: a tool beyond its role's list, or one of
 * its work tools (bash, edit, read…). Never its team tools (reporting, tickets, schedules, its own ygl), which it needs to
 * report and be stopped, and never the run_code transport.
 */
export function blockableTool(role: Role, name: string): boolean {
  return !TRANSPORT.has(name) && name !== ROOT_TOOL && (!roleTools(role).includes(name) || MEMBER_WORK_TOOLS.includes(name))
}

export function roleToolRefusal(role: Role, name: string, args?: unknown, granted: readonly string[] = [], blocked: readonly string[] = [], allowedMcpServers: readonly string[] = []): string | undefined {
  if (TRANSPORT.has(name)) return undefined
  if (role === 'builder') return roleTools(role).includes(name) ? scheduleTargetRefusal(name, args) : `[superagent-role-tools] the team builder only reads and proposes, through ${BUILDER_TOOLS.join(', ')}; ${name} is not one of them`
  if (role === 'assistant') {
    if (blocked.includes(name) && blockableTool(role, name)) return `[superagent-role-tools] the owner has blocked ${name} for this team's members`
    if (MEMBER_DENY.includes(name) || BOUNDARY_NAME.test(name) || TEAM_TOOLS.includes(name) || name.startsWith('mcp__ygl__')) {
      return `[superagent-role-tools] a personal assistant acts for its person via recognized market MCP tools and read-only checks; ${name} is not allowed`
    }
    if (ASSISTANT_TOOLS.includes(name) || isAllowedAssistantMcpTool(name, allowedMcpServers)) {
      return scheduleTargetRefusal(name, args)
    }
    return `[superagent-role-tools] a personal assistant acts only through its read/follow-up tools and recognized market MCP tools; ${name} is not one of them`
  }
  if (role !== 'router') {
    // T6: a member or an observer has everything but the boundary and what the owner blocked.
    if (blocked.includes(name) && blockableTool(role, name)) return `[superagent-role-tools] the owner has blocked ${name} for this team's members`
    if (memberBoundary(role, name)) return `[superagent-role-tools] a team member works with its host's tools and reports with a2a_ticket_report; ${name} leaves the team (other sessions, subagents, A2A sending or another role's tools)`
    return scheduleTargetRefusal(name, args)
  }
  if (name === YGL_TREES && roleTools(role).includes(name)) return yglTreesReadRefusal(args)
  if (roleTools(role).includes(name) || (granted.includes(name) && grantableTool(role, name))) return scheduleTargetRefusal(name, args)
  return `[superagent-role-tools] the team router acts only through ${ROUTER_TOOLS.join(', ')}; ${name} is not one of them`
}

/** The parts of an Agent the host reads: its id, its parent session (a subagent's), and its scoped tool registry. */
export interface RoleAgent {
  readonly id: unknown
  readonly session?: { readonly header?: { readonly parentSession?: unknown } }
  readonly ctx?: { readonly tools?: ToolSource & { restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void } }
}

/** The tools a scope has, by either interface the host has had: `schemas` up to DSH 0.2.2, `getAll` since DSH 0.3.0. */
export interface ToolSource {
  get(name: string, scope?: object): unknown
  schemas?(scope?: object): readonly { readonly name: string }[]
  getAll?(scope?: object): readonly { readonly name: string }[]
}

/** The names a source lists for a scope; undefined when it has neither interface. */
export const toolNames = (source: ToolSource | undefined, scope?: object): string[] | undefined =>
  (source?.schemas?.(scope) ?? source?.getAll?.(scope))?.map(tool => tool.name)

/**
 * The agent's scope key (what `scopeOf(agent.ctx)` returns in DSH): the tool registry's view for that scope includes the
 * tools its preset contributes from an ancestor scope, which the global view does not. The key sits on the context under
 * dsh-scope's `Symbol("dsh.scope")`, possibly up the context's prototype chain (cordis `extend`). It is read by its
 * description because the plugin's own copy of dsh-scope would hold another symbol and another parent map.
 */
export function scopeKeyOf(ctx: unknown): object | undefined { return scopeTagOf(ctx)?.key }

function scopeTagOf(ctx: unknown): { readonly symbol: symbol; readonly key: object } | undefined {
  for (let cursor = ctx, depth = 0; cursor !== null && typeof cursor === 'object' && depth < 32; cursor = Object.getPrototypeOf(cursor), depth++) {
    for (const symbol of Object.getOwnPropertySymbols(cursor)) {
      if (symbol.description !== 'dsh.scope') continue
      const key = (cursor as Record<symbol, unknown>)[symbol]
      if (key !== null && typeof key === 'object') return { symbol, key }
    }
  }
  return undefined
}

/**
 * What a session can call, where the host's `ctx.tools` does not say (#1450). Since DSH 0.3.0 that answers with the
 * entries the model sees, and for a session in code mode this is `run_code` alone. What each scope has is handed to every
 * root registry instead, so the plugin sets one up too, in a scope of its own that no session runs in.
 * @param ctx - the plugin's context, which owns that registry.
 * @returns a read that takes a session's context, whose scope shows how this host tags one. It gives undefined up to
 *   DSH 0.2.2, and as long as it was never given a session's context.
 */
function toolProbeRegistry(onSource: (source: ToolSource) => void): object {
  return {
    register: () => () => {},
    include: (source: ToolSource) => { onSource(source); return () => {} },
    get: () => undefined,
    getAll: () => [],
  }
}

export function toolSourceOf(ctx: { extend(meta: object): unknown }, logger: { warn(format: string, ...args: unknown[]): void }): (session?: unknown) => ToolSource | undefined {
  let handed: ToolSource | undefined, asked = false
  return session => {
    const tag = asked ? undefined : scopeTagOf(session)
    if (tag === undefined) return handed
    asked = true
    try {
      const own = ctx.extend({ [tag.symbol]: {} }) as { readonly tools: { setRoot?(registry: object): unknown } }
      const dispose = own.tools.setRoot?.(toolProbeRegistry(source => { handed = source }))
      // Drop the probe effect right away: setRoot runs on the first session's stack, so Cordis's outer-stack Error would otherwise retain that session forever.
      if (typeof dispose === 'function') dispose()
    } catch (error) { logger.warn('superagent: the host did not say which tools a session in code mode has: %s', String(error)) }
    return handed
  }
}

/** The root `a2a` entry's name, as the guard and the visibility rules see it (#909 S4w). */
export const ROOT_TOOL = 'a2a'

/** What the S4w wiring tells the role rules about the root `a2a` tool; absent while progressive disclosure is off. */
export interface RoleToolsProgressive {
  /** Whether the root tool is registered on this host (true only once the wiring has finished enrolling). */
  readonly rootRegistered: () => boolean
  /** The legacy tool a root call resolves to, with its params; 'help' for a help call; undefined when it resolves to nothing. */
  readonly targetOf: (args: unknown) => { readonly legacy: string; readonly params: unknown } | 'help' | undefined
  /** Whether this caller sees enough enrolled actions for the root tool to be worth showing it. */
  readonly rootVisible: (caller: { readonly role: Role | undefined; readonly session: string; readonly granted: readonly string[]; readonly blocked: readonly string[]; readonly allowedMcpServers: readonly string[]; readonly peerMessage?: boolean }) => boolean
}

export interface RoleToolsDeps {
  /** #909 S4w: present only when `superagentProgressiveDisclosure` is on. */
  readonly progressive?: RoleToolsProgressive
  /** Whether this host has ygl-trees, so that a router without the team memory's tools gets them later on. */
  readonly yglInstalled?: () => boolean
  /** A local session's role in the team (or the team this host serves). */
  readonly roleOf: (sessionId: string) => Role | undefined
  readonly peerMessageOf?: (sessionId: string) => boolean
  /** #931 R2b: whether the owner's assistant scope is on for this observer, so that `a2a_user` is offered. */
  readonly assistantUserOf?: (sessionId: string) => boolean
  /** #971: whether the owner turned on `assistantCardPropose` for this personal-assistant seat. */
  readonly assistantCardProposeOf?: (sessionId: string) => boolean
  /** Tools the owner granted this session's team for its role (design tool-requests T1). */
  readonly grantedOf?: (sessionId: string) => readonly string[]
  /** The tools the owner blocked for this team's members and observers (T6). */
  readonly blockedOf?: (sessionId: string) => readonly string[]
  /** Recognized non-ygl market MCP server names declared for a personal-assistant session (#971; empty = fail-closed). */
  readonly assistantMcpServersOf?: (sessionId: string) => readonly string[]
  /** The ticket the owner stopped under this member's running turn, while that turn has not ended. */
  readonly haltedOf?: (sessionId: string) => string | undefined
  readonly isLocalReceiptNote?: (agent: RoleAgent, args: unknown) => boolean
  /** #1125 S2: unacknowledged decision card stop-hand notice on an open ticket held by this member. */
  readonly cardNoticeOf?: (sessionId: string) => { readonly ticketId: string; readonly cardId: string; readonly notice: string } | undefined
  /** A grantable tool was refused: the host may raise a request and say so in the refusal (T3). */
  readonly onRefused?: (sessionId: string, role: Role, name: string) => string | undefined
  /** A loaded agent by session id (for a subagent's parents). */
  readonly agentOf: (sessionId: string) => RoleAgent | undefined
  /** {@link toolSourceOf}; absent, the session's own registry is asked. */
  readonly toolSource?: (session: unknown) => ToolSource | undefined
  readonly logger: { warn(format: string, ...args: unknown[]): void }
}

/** How far up a subagent's parents the role is looked for (upstream climbs 8). */
const PARENT_DEPTH = 8
/** #990: upper bound on one-shot short-catalogue warning markers across session churn. */
export const ROLE_WARNED_SHORT_CAP = 512
/** #1125 S2: read/report/yield tools that remain callable while a member has an unread decision card stop-hand notice. */
export const CARD_NOTICE_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'a2a_ticket_read',
  'a2a_ticket_report',
  'a2a_ticket_ack',
  'a2a_ticket_handback',
  'a2a_whoami',
])

export class RoleTools {
  /** Restrictions in force, by session id: the role they were made for and their disposer. */
  private readonly applied = new Map<string, { role: Role | undefined; key: string; dispose: () => void; allow?: readonly string[] }>()
  private readonly warnedShort = new Set<string>()

  constructor(private readonly d: RoleToolsDeps) {}

  /** The role an agent acts in: its own, or the nearest parent session's (a subagent inherits it). */
  roleOfAgent(agent: RoleAgent | undefined): Role | undefined { return this.roleSessionOf(agent)?.role }
  /** The team session an agent belongs to (itself, or the session a subagent descends from), with its role. */
  heldBy(agent: RoleAgent | undefined): { role: Role; session: string } | undefined { return this.roleSessionOf(agent) }

  /** The role an agent acts in and the session that holds it (its own, or the nearest parent's). */
  private roleSessionOf(agent: RoleAgent | undefined): { role: Role; session: string } | undefined {
    let current = agent
    for (let depth = 0; current !== undefined && depth <= PARENT_DEPTH; depth++) {
      const role = this.d.roleOf(String(current.id))
      if (role !== undefined) return { role, session: String(current.id) }
      const parent = current.session?.header?.parentSession
      if (parent === undefined || parent === null) return undefined
      current = this.d.agentOf(String(parent))
    }
    return undefined
  }

  /** What a root `a2a` call is dispatched under: the role the agent acts in, the session that holds it, its grants and blocks (as the guard reads them). */
  dispatchContextOf(agent: RoleAgent | undefined): { readonly role?: Role; readonly authoritySession?: string; readonly granted: readonly string[]; readonly blocked: readonly string[]; readonly allowedMcpServers: readonly string[]; readonly peerMessage: boolean } {
    const held = this.roleSessionOf(agent)
    if (held === undefined) return { granted: [], blocked: [], allowedMcpServers: [], peerMessage: false }
    const isOwnSession = agent !== undefined && held.session === String(agent.id)
    return {
      role: held.role,
      authoritySession: held.session,
      granted: this.d.grantedOf?.(held.session) ?? [],
      blocked: this.d.blockedOf?.(held.session) ?? [],
      allowedMcpServers: held.role === 'assistant' ? (this.d.assistantMcpServersOf?.(held.session) ?? []) : [],
      peerMessage: isOwnSession && (held.role === 'member' || held.role === 'observer') && this.d.peerMessageOf?.(held.session) === true,
    }
  }

  /** The global guard: a role session (or its subagent) calls only its role's tools. */
  guard(name: string, agent: RoleAgent | undefined, args?: unknown): string | undefined {
    const held = this.roleSessionOf(agent)
    if (name === PEER_CHANNEL_TOOL) {
      return (held?.role === 'member' || held?.role === 'observer') && held.session === String(agent?.id) && this.d.peerMessageOf?.(held.session) === true ? undefined : '[superagent] not-granted'
    }
    if (name === ASSISTANT_USER_TOOL) {
      return held?.role === 'observer' && held.session === String(agent?.id) && this.d.assistantUserOf?.(held.session) === true ? undefined : '[superagent] not-granted'
    }
    if (name === ASSISTANT_DECISION_PROPOSE_TOOL) {
      if (held?.role !== 'assistant' || held.session !== String(agent?.id) || this.d.assistantCardProposeOf?.(held.session) !== true) return '[superagent] not-granted'
      const blocked = this.d.blockedOf?.(held.session) ?? []
      return blocked.includes(ASSISTANT_DECISION_PROPOSE_TOOL) ? `[superagent-role-tools] the owner has blocked ${ASSISTANT_DECISION_PROPOSE_TOOL} for this team's members` : undefined
    }
    // #909 S4w: a call through the root `a2a` is judged as the legacy tool it resolves to, by this very guard (stop-hand,
    // card notice, role list, owner blocks, schedule targets), so the two doors cannot differ. A help call grants nothing.
    if (name === ROOT_TOOL && this.d.progressive?.rootRegistered() === true) {
      const target = this.d.progressive.targetOf(args)
      return target === undefined || target === 'help' ? undefined : this.guard(target.legacy, agent, target.params)
    }
    if (held === undefined) return undefined
    // A stop is the owner's word on one ticket: until the cancelled turn ends, only the report and acknowledgement tools run.
    const halted = held.role === 'member' ? this.d.haltedOf?.(held.session) : undefined
    // The run_code transport is never refused here: every call it makes comes back through this guard on its own, and a
    // seat that reaches its tools only through run_code (code mode) could otherwise never read the card or report (#1274).
    if (halted !== undefined && !TRANSPORT.has(name) && name !== 'a2a_ticket_report' && name !== 'a2a_ticket_ack') return `[superagent] ticket ${halted} was stopped by a person; do not continue it. ${name} is refused until this turn ends`
    // #1125 S2: an unread decision card stop-hand notice (superseded/decided/withdrawn/corrected) blocks further execution
    // tools before the member's next tool call until the seat inspects the card via a2a_ticket_read kind=card or reports.
    const cardNotice = held.role === 'member' ? this.d.cardNoticeOf?.(held.session) : undefined
    if (cardNotice !== undefined && !TRANSPORT.has(name) && !CARD_NOTICE_EXEMPT_TOOLS.has(name)) {
      return `[superagent] ${cardNotice.notice} (${name} is refused until you inspect card ${cardNotice.cardId} via a2a_ticket_read kind=card or report dropped/blocked/failed via a2a_ticket_report)`
    }
    const blocked = this.d.blockedOf?.(held.session) ?? []
    // This bounded legacy call can only hand over a local note for the recorded requester.
    if (held.role === 'member' && name === 'a2a_route' && agent !== undefined && !blocked.includes(name) && this.d.isLocalReceiptNote?.(agent, args) === true) return undefined
    const allowedMcp = held.role === 'assistant' ? (this.d.assistantMcpServersOf?.(held.session) ?? []) : []
    const refusal = roleToolRefusal(held.role, name, args, this.d.grantedOf?.(held.session) ?? [], blocked, allowedMcp)
    // T6: a member's refusal is the boundary or the owner's block, which a card would only ask about again.
    if (refusal === undefined || held.role !== 'router' || !grantableTool(held.role, name)) return refusal
    const asked = this.d.onRefused?.(held.session, held.role, name)
    return asked === undefined ? refusal : `${refusal}. ${asked}`
  }

  /**
   * Bring one live agent's visible tools in line with its role now: restrict a role session to its list, and keep the
   * team's tools from a session with no role. Visibility only; the guard is the rule.
   */
  sync(agent: RoleAgent): void {
    const id = String(agent.id)
    if (isDeskSessionId(id)) return
    const role = this.d.roleOf(id)
    const granted = role === undefined ? [] : (this.d.grantedOf?.(id) ?? []).filter(name => grantableTool(role, name))
    const blocked = role === undefined || role === 'router' ? [] : this.d.blockedOf?.(id) ?? []
    const peerMessage = (role === 'member' || role === 'observer') && this.d.peerMessageOf?.(id) === true
    const userTool = role === 'observer' && this.d.assistantUserOf?.(id) === true
    const assistantCardTool = role === 'assistant' && this.d.assistantCardProposeOf?.(id) === true && !blocked.includes(ASSISTANT_DECISION_PROPOSE_TOOL)
    const assistantMcp = role === 'assistant' ? (this.d.assistantMcpServersOf?.(id) ?? []) : []
    // #909 S4w: whether the root `a2a` is shown to this session (never while the switch is off, so nothing changes then).
    const root = this.d.progressive?.rootRegistered() === true && this.d.progressive.rootVisible({ role, session: id, granted, blocked, allowedMcpServers: assistantMcp, peerMessage })
    const key = `${granted.join(',')}|${blocked.join(',')}|${peerMessage}|${userTool}|${assistantCardTool}|${assistantMcp.join(',')}|${root}`
    const current = this.applied.get(id)
    // A restriction made while some of this plugin's own tools were not yet visible in the session's scope (a session restored
    // as the host starts) would hide them for good, since nothing about the role changed (a router left without superagent_*
    // after a restart, 2026-11-11). Such a restriction is made again on the next sync, which every turn start asks for. So is
    // a router's without the team memory where this host has ygl-trees: its server starts with the session and may be late.
    const late = role === 'router' && this.d.yglInstalled?.() === true && current?.allow?.some(name => YGL_READ_TOOLS.includes(name)) !== true
    if (current !== undefined && current.role === role && current.key === key && role !== 'assistant' && !late && !this.short(role, current.allow)) return
    if (current !== undefined) { this.applied.delete(id); try { current.dispose() } catch { /* the scope is gone */ } }
    // Runs for every session now, in `agent/created`: a context that has not injected the tools service throws on the read.
    let tools: NonNullable<RoleAgent['ctx']>['tools']
    try { tools = agent.ctx?.tools } catch { return }
    if (tools === undefined) return
    const source = this.d.toolSource?.(agent.ctx) ?? tools
    if (role === undefined) { this.hideTeamTools(id, agent, tools, source, key, root); return }
    // The registry refuses names it does not know, so restrict to the role's tools this agent can see — through its own
    // scope, which includes its preset's tools (bash, read, edit…). The global view misses them, and restricting to it
    // would hide a member's work tools. Without the scope key, visibility stays as it is: the guard is the rule.
    const scope = scopeKeyOf(agent.ctx)
    if (scope === undefined) { this.d.logger.warn('superagent: no tool scope for %s; its tools are guarded, not hidden', id); return }
    const has = (name: string): boolean => { try { return source.get(name, scope) !== undefined } catch { return false } }
    if (role === 'assistant') {
      // Lift and refresh the scoped catalogue on each assistant sync, including declaration revocation
      // and MCP tools registered since the previous turn. The global guard remains authoritative.
      let names: readonly string[] = []
      try { names = toolNames(source, scope)?.filter(name => name.startsWith('mcp__') || name.startsWith('team__')) ?? [] } catch { /* guard still fails closed */ }
      const deny = [...new Set([...names, ...MEMBER_DENY, ...TEAM_TOOLS, ...YGL_WORK_TOOLS, ...MEMBER_WORK_TOOLS.filter(n => !ASSISTANT_TOOLS.includes(n)), ...blocked])]
        .filter(name => (name === ASSISTANT_DECISION_PROPOSE_TOOL ? !assistantCardTool : roleToolRefusal('assistant', name, undefined, [], blocked, assistantMcp) !== undefined) && has(name))
      if (!root && has(ROOT_TOOL) && !deny.includes(ROOT_TOOL)) deny.push(ROOT_TOOL)
      try { this.applied.set(id, { role, key, dispose: deny.length === 0 ? () => {} : tools.restrict({ deny }) }) } catch (error) { this.d.logger.warn('superagent: tools of %s not restricted: %s', id, String(error)) }
      return
    }
    if (role === 'member' || role === 'observer') {
      // T6: a member or an observer sees everything its scope has but the boundary and the owner's blocks.
      // Root-registry hosts resolve get() against model-facing entries (PTC exposes only run_code).
      // Their deny masks accept absent registration names and apply to the SDK bindings, including late tools.
      const rootRegistry = typeof (tools as unknown as { setRoot?: unknown }).setRoot === 'function'
      const restrictable = (name: string) => rootRegistry ? name !== 'run_code' : has(name)
      const deny = [...new Set([...MEMBER_DENY, ...TEAM_TOOLS, ...YGL_WORK_TOOLS, ...blocked])].filter(name => (name === PEER_CHANNEL_TOOL ? !peerMessage : name === ASSISTANT_USER_TOOL ? !userTool : memberBoundary(role, name) || (blocked.includes(name) && blockableTool(role, name))) && restrictable(name))
      if (!root && restrictable(ROOT_TOOL)) deny.push(ROOT_TOOL)
      try { this.applied.set(id, { role, key, dispose: deny.length === 0 ? () => {} : tools.restrict({ deny }) }) } catch (error) { this.d.logger.warn('superagent: tools of %s not restricted: %s', id, String(error)) }
      return
    }
    const allow = [...roleTools(role), ...granted, ...(root ? [ROOT_TOOL] : [])].filter(has)
    if (allow.length === 0) return
    if (this.short(role, allow)) { if (!this.warnedShort.has(id)) { this.warnedShort.add(id); while (this.warnedShort.size > ROLE_WARNED_SHORT_CAP) this.warnedShort.delete(this.warnedShort.keys().next().value!); this.d.logger.warn('superagent: %s (%s) does not see %s yet; its tools are made again at its next turn', id, role, roleTools(role).filter(name => TEAM_TOOLS.includes(name) && !allow.includes(name)).join(',')) } } else this.warnedShort.delete(id)
    try { this.applied.set(id, { role, key, allow, dispose: tools.restrict({ allow }) }) } catch (error) { this.d.logger.warn('superagent: tools of %s not restricted: %s', id, String(error)) }
  }

  /** Whether a role's restriction leaves out any of this plugin's own team tools, which every role session must see. */
  private short(role: Role | undefined, allow: readonly string[] | undefined): boolean {
    return role !== undefined && allow !== undefined && roleTools(role).some(name => TEAM_TOOLS.includes(name) && !allow.includes(name))
  }

  /** A session with no role: the names its scope has of the team's tools come off its list. */
  private hideTeamTools(id: string, agent: RoleAgent, tools: NonNullable<NonNullable<RoleAgent['ctx']>['tools']>, source: ToolSource, key: string, root: boolean): void {
    const scope = scopeKeyOf(agent.ctx)
    if (scope === undefined) return
    const has = (name: string): boolean => { try { return source.get(name, scope) !== undefined } catch { return false } }
    const deny = TEAM_TOOLS.filter(has)
    if (!root && has(ROOT_TOOL)) deny.push(ROOT_TOOL)
    if (deny.length === 0) return
    try { this.applied.set(id, { role: undefined, key, dispose: tools.restrict({ deny }) }) } catch (error) { this.d.logger.warn('superagent: team tools of %s not hidden: %s', id, String(error)) }
  }

  /** A disposed agent's restriction went with its scope. */
  forget(sessionId: string): void {
    this.applied.delete(sessionId)
    this.warnedShort.delete(sessionId)
  }

  /** #990: read-only sizes of per-session restriction tracking structures. */
  inMemoryCacheSizes(): { readonly applied: number; readonly warnedShort: number } {
    return { applied: this.applied.size, warnedShort: this.warnedShort.size }
  }

  /** Session ids whose visible tools are restricted now, with their role (for the state face and tests). */
  list(): Record<string, Role> { return Object.fromEntries([...this.applied].flatMap(([id, { role }]) => role === undefined ? [] : [[id, role]])) }
}
