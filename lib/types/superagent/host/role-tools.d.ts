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
export type Role = 'router' | 'member' | 'observer' | 'builder' | 'assistant';
/** The router's tools: upstream orchestrator_route / _read / _reply / _ticket_request_status. */
/**
 * The agent presets a team's sessions run under (shipped in this package's bundle layer, cordis.patch.yml): the router's
 * composition is read-only routing, a member's is the work tools; the persona carries the role. The host refuses a router
 * or member on any other preset, so the role's boundary is the composition, not instructions in cards.
 */
export declare const ROUTER_PRESET = "superagent-router";
export declare const MEMBER_PRESET = "superagent-member";
export declare const MEMBER_WORK_PRESET = "superagent-member-work";
export declare const MEMBER_PRESETS: ReadonlySet<string>;
/** A member who may also open tickets (design D15): the preset is what makes a session one. */
export declare const OBSERVER_PRESET = "superagent-observer";
/** The team builder (组队顾问, docs/design/superagent-builder.md TB1): no team role; it reads and proposes, the owner decides. */
export declare const BUILDER_PRESET = "superagent-builder";
/** Personal assistant (#971, workbench-market#1107): assigned seat excluded from team dispatch flow; acts via market MCP tools. */
export declare const ASSISTANT_PRESET = "personal-assistant";
/**
 * DSH's schedule tools, for each role's own session (owner 2026-11-10): reminders and follow-ups it keeps for itself. A target
 * other than `this_session` would open new sessions outside the team, so the guard refuses it. Two generations of the tool are
 * in use: DSH 0.2.2 has create/edit/list/view and a required `target`; DSH 0.2.1 has create/list/update/delete, no `target`
 * at all, and binds every task to the calling session (a 0.2.1 host, 2026-11-11). Both sets are listed; a session sees the
 * ones its DSH registers.
 */
export declare const SCHEDULE_TOOLS: readonly string[];
/** Read-only and about the session itself: which identity and team it is (owner 2026-11-10). */
export declare const SELF_TOOLS: readonly string[];
/**
 * The session's own lessons and wrap-up self-check (dsh-prompt-templates, its LESSON_SELF_TOOLS): each takes its session from
 * the calling agent (exec.agent.session.header.id), never from a parameter, and reads or writes only that session's own rows
 * and session-scoped templates; no other session, file, shell or credential, and a proposed lesson type stays pending until
 * the owner approves it. The allowlisted roles (router, builder) need them to close a workshop card round; members and
 * observers have them already (they are not on MEMBER_DENY). Not team tools: a session outside a team keeps them too.
 */
export declare const SELF_REFLECT_TOOLS: readonly string[];
/**
 * ygl-trees, the team's memory, through its MCP server (the presets mount it as `ygl`; the server runs outside the session's
 * sandbox, which keeps the CLI from opening the shared workspace). Its MCP face has no delete or admin action. The router
 * only reads; members and observers read, write, verify and check health (owner 2026-11-10). `trees` (ygl-trees/1) is the
 * same server's single entry point: the router gets it narrowed to the old read routes; the old four names stay for one release.
 */
/** ygl-trees' single progressive-disclosure tool (ygl-trees PR #311, contract ygl-trees/1): {domain, action, params}. */
export declare const YGL_TREES = "mcp__ygl__trees";
/**
 * The routes the old read-only `mcp__ygl__read` tool offered (ygl-trees master 546976ac, packages/ops/tools/src/mcp.ts
 * READ_ROUTES). Through `trees` the router keeps exactly these, plus `help`: its reading does not shrink and nothing else is
 * added. Read and write action names never overlap there, so a write route never matches.
 */
export declare const YGL_TREES_READ_ROUTES: Readonly<Record<string, readonly string[]>>;
/**
 * Why a router's `trees` call is refused (owner's option A), or undefined for help and the old read routes. #897 review B2:
 * the outer shape is checked as ygl-trees' dispatcher checks it before dispatch (546976ac mcp-trees.ts): an object with only
 * domain, action and params; params, when present, a plain object; help takes at most params.action. The parameters of a
 * read route are then the dispatcher's to validate against that route's schema: none of them can turn a read into a write.
 */
export declare function yglTreesReadRefusal(args: unknown): string | undefined;
export declare const YGL_READ_TOOLS: readonly string[];
export declare const YGL_WORK_TOOLS: readonly string[];
/** The router's reads (owner 2026-11-18): files, search and skills, to see which member and repository a request fits. */
export declare const ROUTER_READ_TOOLS: readonly string[];
export declare const ROUTER_TOOLS: readonly string[];
/** Upstream `WORK_TOOLS` (src/app/sessions.ts) without the tools that start, list, message or interrupt other sessions. */
export declare const MEMBER_WORK_TOOLS: readonly string[];
/** A member's tools: its work tools, its report, the file channel for inputs it was handed, and proposing new work (#717). */
export declare const MEMBER_TOOLS: readonly string[];
/** An observer's tools: a member's, and its own decision cards (design D15; since #717 every member may file a request). */
export declare const OBSERVER_TOOLS: readonly string[];
/** #791: the network as this host sees it, read-only — peers, routes in flight, the task ledger, reachable teams. Nothing sends. */
export declare const BUILDER_CHECK_TOOLS: readonly string[];
/** #791: an issue drafted by the builder, filed by the host only after the owner's own typed message (D10). */
export declare const BUILDER_ISSUE_TOOLS: readonly string[];
/**
 * The team builder's tools (TB2): its own inventory and the rule templates, read-only files and skills, and its own schedules
 * and identity. Everything else is refused at the call, whatever its preset carries: no shell, no writes, no other session, no
 * A2A sending, no canvas or team route. A loaded skill is text to read: it grants no tool, and what a skill's text asks for
 * does not widen this list (#83). Blueprints (BS2) go to the host's staffing executor, never straight to a route.
 * #791: it also reads the network to check itself, and drafts issues the host files after the owner agrees.
 */
export declare const BUILDER_TOOLS: readonly string[];
/**
 * #971: the personal assistant's built-in tools (read-only checks, its own schedules, follow-up checklist, presenting
 * summaries, and self-reflection). On top of this list, only host MCP tools from explicitly declared non-ygl market
 * MCP server names (default: none, fail-closed) are allowed; arbitrary host MCP servers, member extraTools grants,
 * shell, file writes, team execution/routing tools, ygl-trees, and cross-session tools are refused.
 */
export declare const ASSISTANT_TOOLS: readonly string[];
/** Whether `name` is `mcp__<server>__<tool>` for an explicitly declared non-ygl MCP server (#971). */
export declare function isAllowedAssistantMcpTool(name: string, allowedMcpServers: readonly string[]): boolean;
/** #931 R2b: the observer's way to the owner's commands, offered only while the owner's assistant scope is on. */
export declare const ASSISTANT_USER_TOOL = "a2a_user";
/** #971: personal-assistant confirmation-card proposal door, offered only while `assistantCardPropose` is on. */
export declare const ASSISTANT_DECISION_PROPOSE_TOOL = "a2a_assistant_decision_propose";
export declare const TEAM_TOOLS: readonly string[];
/**
 * Design tool-requests T6 (owner 2026-11-11: granting tools one by one was too much to operate). A member or an observer may
 * use every tool its host offers, the owner's MCP servers and plugins included, except these, which leave the team: other
 * sessions and subagents, the host's plugins, a question that waits on a person in the UI (a team asks on a decision card),
 * and the A2A network's own sending, joining and settings. The router keeps its list.
 */
export declare const MEMBER_DENY: readonly string[];
/** Names that start or reach other sessions, whatever plugin brings them: refused at the call even when not hidden. */
export declare const BOUNDARY_NAME: RegExp;
/** Whether a tool leaves the team for a member or an observer (T6): the boundary list, another role's team tools, or ygl-trees beyond its own. */
export declare function memberBoundary(role: Role, name: string): boolean;
export declare function roleTools(role: Role): readonly string[];
/** Why a schedule call would reach beyond the calling session, or undefined when it stays in it. */
export declare function scheduleTargetRefusal(name: string, args: unknown): string | undefined;
/** Why a role session may not call a tool, or undefined when it may. */
/**
 * Whether a tool outside a role's list may be asked for (design tool-requests T2): never the team's own protocol tools, a
 * route out of the team, team membership, subagents or other sessions, nor the ygl-trees tools each role is narrowed to.
 */
export declare function grantableTool(role: Role, name: string): boolean;
/** The role class a granted tool is kept under: an observer shares the members' grants (design tool-requests T1); assistant and builder take no team extraTools. */
export declare function grantClass(role: 'router' | 'member' | 'observer'): 'router' | 'member';
export declare function grantClass(role: Role): 'router' | 'member' | undefined;
/**
 * #825 review: what the owner's blockedTools can take from a member or an observer: a tool beyond its role's list, or one of
 * its work tools (bash, edit, read…). Never its team tools (reporting, tickets, schedules, its own ygl), which it needs to
 * report and be stopped, and never the run_code transport.
 */
export declare function blockableTool(role: Role, name: string): boolean;
export declare function roleToolRefusal(role: Role, name: string, args?: unknown, granted?: readonly string[], blocked?: readonly string[], allowedMcpServers?: readonly string[]): string | undefined;
/** The parts of an Agent the host reads: its id, its parent session (a subagent's), and its scoped tool registry. */
export interface RoleAgent {
    readonly id: unknown;
    readonly session?: {
        readonly header?: {
            readonly parentSession?: unknown;
        };
    };
    readonly ctx?: {
        readonly tools?: ToolSource & {
            restrict(filter: {
                allow?: readonly string[];
                deny?: readonly string[];
            }): () => void;
        };
    };
}
/** The tools a scope has, by either interface the host has had: `schemas` up to DSH 0.2.2, `getAll` since DSH 0.3.0. */
export interface ToolSource {
    get(name: string, scope?: object): unknown;
    schemas?(scope?: object): readonly {
        readonly name: string;
    }[];
    getAll?(scope?: object): readonly {
        readonly name: string;
    }[];
}
/** The names a source lists for a scope; undefined when it has neither interface. */
export declare const toolNames: (source: ToolSource | undefined, scope?: object) => string[] | undefined;
/**
 * The agent's scope key (what `scopeOf(agent.ctx)` returns in DSH): the tool registry's view for that scope includes the
 * tools its preset contributes from an ancestor scope, which the global view does not. The key sits on the context under
 * dsh-scope's `Symbol("dsh.scope")`, possibly up the context's prototype chain (cordis `extend`). It is read by its
 * description because the plugin's own copy of dsh-scope would hold another symbol and another parent map.
 */
export declare function scopeKeyOf(ctx: unknown): object | undefined;
export declare function toolSourceOf(ctx: {
    extend(meta: object): unknown;
}, logger: {
    warn(format: string, ...args: unknown[]): void;
}): (session?: unknown) => ToolSource | undefined;
/** The root `a2a` entry's name, as the guard and the visibility rules see it (#909 S4w). */
export declare const ROOT_TOOL = "a2a";
/** What the S4w wiring tells the role rules about the root `a2a` tool; absent while progressive disclosure is off. */
export interface RoleToolsProgressive {
    /** Whether the root tool is registered on this host (true only once the wiring has finished enrolling). */
    readonly rootRegistered: () => boolean;
    /** The legacy tool a root call resolves to, with its params; 'help' for a help call; undefined when it resolves to nothing. */
    readonly targetOf: (args: unknown) => {
        readonly legacy: string;
        readonly params: unknown;
    } | 'help' | undefined;
    /** Whether this caller sees enough enrolled actions for the root tool to be worth showing it. */
    readonly rootVisible: (caller: {
        readonly role: Role | undefined;
        readonly session: string;
        readonly granted: readonly string[];
        readonly blocked: readonly string[];
        readonly allowedMcpServers: readonly string[];
        readonly peerMessage?: boolean;
    }) => boolean;
}
export interface RoleToolsDeps {
    /** #909 S4w: present only when `superagentProgressiveDisclosure` is on. */
    readonly progressive?: RoleToolsProgressive;
    /** Whether this host has ygl-trees, so that a router without the team memory's tools gets them later on. */
    readonly yglInstalled?: () => boolean;
    /** A local session's role in the team (or the team this host serves). */
    readonly roleOf: (sessionId: string) => Role | undefined;
    readonly peerMessageOf?: (sessionId: string) => boolean;
    /** #931 R2b: whether the owner's assistant scope is on for this observer, so that `a2a_user` is offered. */
    readonly assistantUserOf?: (sessionId: string) => boolean;
    /** #971: whether the owner turned on `assistantCardPropose` for this personal-assistant seat. */
    readonly assistantCardProposeOf?: (sessionId: string) => boolean;
    /** Tools the owner granted this session's team for its role (design tool-requests T1). */
    readonly grantedOf?: (sessionId: string) => readonly string[];
    /** The tools the owner blocked for this team's members and observers (T6). */
    readonly blockedOf?: (sessionId: string) => readonly string[];
    /** Recognized non-ygl market MCP server names declared for a personal-assistant session (#971; empty = fail-closed). */
    readonly assistantMcpServersOf?: (sessionId: string) => readonly string[];
    /** The ticket the owner stopped under this member's running turn, while that turn has not ended. */
    readonly haltedOf?: (sessionId: string) => string | undefined;
    readonly isLocalReceiptNote?: (agent: RoleAgent, args: unknown) => boolean;
    /** #1125 S2: unacknowledged decision card stop-hand notice on an open ticket held by this member. */
    readonly cardNoticeOf?: (sessionId: string) => {
        readonly ticketId: string;
        readonly cardId: string;
        readonly notice: string;
    } | undefined;
    /** A grantable tool was refused: the host may raise a request and say so in the refusal (T3). */
    readonly onRefused?: (sessionId: string, role: Role, name: string) => string | undefined;
    /** A loaded agent by session id (for a subagent's parents). */
    readonly agentOf: (sessionId: string) => RoleAgent | undefined;
    /** {@link toolSourceOf}; absent, the session's own registry is asked. */
    readonly toolSource?: (session: unknown) => ToolSource | undefined;
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
}
/** #990: upper bound on one-shot short-catalogue warning markers across session churn. */
export declare const ROLE_WARNED_SHORT_CAP = 512;
/** #1125 S2: read/report/yield tools that remain callable while a member has an unread decision card stop-hand notice. */
export declare const CARD_NOTICE_EXEMPT_TOOLS: ReadonlySet<string>;
export declare class RoleTools {
    private readonly d;
    /** Restrictions in force, by session id: the role they were made for and their disposer. */
    private readonly applied;
    private readonly warnedShort;
    constructor(d: RoleToolsDeps);
    /** The role an agent acts in: its own, or the nearest parent session's (a subagent inherits it). */
    roleOfAgent(agent: RoleAgent | undefined): Role | undefined;
    /** The team session an agent belongs to (itself, or the session a subagent descends from), with its role. */
    heldBy(agent: RoleAgent | undefined): {
        role: Role;
        session: string;
    } | undefined;
    /** The role an agent acts in and the session that holds it (its own, or the nearest parent's). */
    private roleSessionOf;
    /** What a root `a2a` call is dispatched under: the role the agent acts in, the session that holds it, its grants and blocks (as the guard reads them). */
    dispatchContextOf(agent: RoleAgent | undefined): {
        readonly role?: Role;
        readonly authoritySession?: string;
        readonly granted: readonly string[];
        readonly blocked: readonly string[];
        readonly allowedMcpServers: readonly string[];
        readonly peerMessage: boolean;
    };
    /** The global guard: a role session (or its subagent) calls only its role's tools. */
    guard(name: string, agent: RoleAgent | undefined, args?: unknown): string | undefined;
    /**
     * Bring one live agent's visible tools in line with its role now: restrict a role session to its list, and keep the
     * team's tools from a session with no role. Visibility only; the guard is the rule.
     */
    sync(agent: RoleAgent): void;
    /** Whether a role's restriction leaves out any of this plugin's own team tools, which every role session must see. */
    private short;
    /** A session with no role: the names its scope has of the team's tools come off its list. */
    private hideTeamTools;
    /** A disposed agent's restriction went with its scope. */
    forget(sessionId: string): void;
    /** #990: read-only sizes of per-session restriction tracking structures. */
    inMemoryCacheSizes(): {
        readonly applied: number;
        readonly warnedShort: number;
    };
    /** Session ids whose visible tools are restricted now, with their role (for the state face and tests). */
    list(): Record<string, Role>;
}
