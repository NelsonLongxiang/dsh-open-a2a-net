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
import { type AssistantScopeRule } from './assistant-scope.ts';
/** Closed positive allowlist of team-scoped read-only GET routes an assistant may call via `a2a_user api`. */
export declare const ASSISTANT_API_GET_ROUTES: readonly ["/__dsh_a2a/superagent/teams", "/__dsh_a2a/superagent", "/__dsh_a2a/superagent/decisions", "/__dsh_a2a/superagent/members", "/__dsh_a2a/superagent/assistant-calls", "/__dsh_a2a/user/sessions", "/__dsh_a2a/user/session"];
export type AssistantApiGetRoute = (typeof ASSISTANT_API_GET_ROUTES)[number];
/**
 * Second line of defence on GET (in addition to exact membership in `ASSISTANT_API_GET_ROUTES`): case-insensitive prefix deny
 * list covering owner/admin/global/forbidden routes so no future edit can accidentally open them.
 */
export declare const ASSISTANT_API_NEVER_GET_ROUTES: readonly ["/__dsh_a2a/owner-delegates", "/__dsh_a2a/owner-settings", "/__dsh_a2a/node-ops", "/__dsh_a2a/admin", "/__dsh_a2a/canvas", "/__dsh_a2a/fleet-canvas-op", "/__dsh_a2a/superagent/deliverables", "/__dsh_a2a/superagent/builder", "/__dsh_a2a/superagent/consent", "/__dsh_a2a/superagent/diagnostics", "/__dsh_a2a/superagent/staffing", "/__dsh_a2a/superagent/models", "/__dsh_a2a/superagent/assistant-scope", "/__dsh_a2a/superagent/decisions/file", "/__dsh_a2a/superagent/peer-channels", "/__dsh_a2a/user/session/stop", "/__dsh_a2a/user/session/release", "/__dsh_a2a/user/session/answer", "/__dsh_a2a/user/session/state", "/__dsh_a2a/user/session/model", "/__dsh_a2a/state", "/__dsh_a2a/nodes", "/__dsh_a2a/pair", "/__dsh_a2a/blob", "/__dsh_a2a/net-doctor", "/__dsh_a2a/session-log", "/__dsh_a2a/remote-session-log", "/__dsh_a2a/tasks", "/__dsh_a2a/dispatch"];
/** Maximum `limit` for `GET /__dsh_a2a/superagent/assistant-calls` (matches `OWNER_DELEGATE_AUDIT_LIMIT_MAX`). */
export declare const ASSISTANT_API_CALLS_LIMIT_MAX = 200;
export interface AssistantApiWriteRequest {
    readonly actor: string;
    readonly team: string;
    readonly path: string;
    readonly query: Readonly<Record<string, string>>;
    readonly body: Readonly<Record<string, unknown>>;
}
export type AssistantApiWriteHandler = (req: AssistantApiWriteRequest) => Record<string, unknown>;
export interface AssistantApiDeps {
    /** The calling observer's team name (audit team). */
    readonly team: string;
    /** Canonical identifiers that name this team (`teamId`, `canvas`, audit team). Any other `team`/`teamId` is refused. */
    readonly teamIds: readonly string[];
    readonly scope: AssistantScopeRule | undefined;
    /** Whether `session read` is also allowed in the active scope (required for `GET /__dsh_a2a/user/session`). */
    readonly sessionReadAllowed: boolean;
    readonly teamView: () => Record<string, unknown>;
    /** Bounded open-only state formatter shared with `a2a_user state`. */
    readonly formatState: (args: {
        readonly only?: unknown;
        readonly summaryMax?: unknown;
    }) => Record<string, unknown>;
    /** Bounded waiting-cards formatter shared with `a2a_user decisions`. */
    readonly formatDecisions: () => Record<string, unknown>;
    readonly membersView: () => Record<string, unknown>;
    readonly assistantCalls?: (limit?: number) => Record<string, unknown>;
    readonly sessionRead: (actor: string, args: {
        session_id?: unknown;
        turns?: unknown;
    }) => Record<string, unknown>;
    /** Closed list of code-registered write paths; defaults to `ASSISTANT_API_WRITE_ROUTES` (`[]`). Only tests pass another list. */
    readonly writeRoutes?: readonly string[];
    /** Handlers for code-registered write routes; absent in production while `ASSISTANT_API_WRITE_ROUTES` is empty. */
    readonly writeHandlers?: Readonly<Record<string, AssistantApiWriteHandler>>;
}
export interface ParsedAssistantApiCall {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly query: Readonly<Record<string, string>>;
    readonly body: Readonly<Record<string, unknown>>;
}
type ParseResult = {
    readonly ok: true;
    readonly call: ParsedAssistantApiCall;
} | {
    readonly ok: false;
    readonly code: 'args' | 'api-not-allowed';
    readonly error: string;
};
/** Whether a path begins with a GET-forbidden route prefix (case-insensitive, prefix match). */
export declare function isNeverGetRoute(path: string): boolean;
/**
 * Parse and strictly validate `a2a_user { command: 'api', args }` before dispatch.
 * Rejects path traversal, percent-encoding in pathnames, forbidden methods, duplicate query keys, and body-on-GET.
 */
export declare function parseAssistantApiArgs(args: Record<string, unknown>): ParseResult;
/**
 * Safe audit target for an `a2a_user api` call: `<METHOD>:<plain-pathname>` when both are valid plain forms and fit the audit
 * target budget (`<= 120` chars), never query parameters, body content, traversal payloads or markup.
 */
export declare function assistantApiAuditTarget(args: Record<string, unknown>): string;
/**
 * Execute one validated, audited `a2a_user { command: 'api' }` call for the caller's own team.
 */
export declare function runAssistantApi(deps: AssistantApiDeps, actor: string, raw: Record<string, unknown>): Record<string, unknown>;
export {};
