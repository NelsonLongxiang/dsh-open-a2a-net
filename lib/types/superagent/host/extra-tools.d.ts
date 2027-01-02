/**
 * #920: validate `extraTools` entries against the tools actually registered on this host and in each
 * member's scope, surface missing registrations and closest public-name candidates at write time, in
 * team state, and in team health.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/extra-tools
 */
import type { HealthProblem } from './health-reminders.ts';
import type { TeamSettings } from './policy.ts';
export type UnresolvedExtraToolReason = 'tool-registry-unavailable' | 'mcp-server-unregistered' | 'team-mcp-server-missing' | 'tool-not-registered' | 'not-in-session-scope' | 'session-scope-unknown' | 'blocked-by-policy' | 'not-grantable';
export interface UnresolvedExtraTool {
    readonly role: 'router' | 'member';
    readonly name: string;
    readonly reason: UnresolvedExtraToolReason;
    readonly server?: string;
    readonly session?: string;
    readonly suggestions?: readonly string[];
    readonly nextStep: string;
}
export interface MemberToolsView {
    readonly session: string;
    readonly name?: string;
    readonly role: 'router' | 'member' | 'observer';
    readonly sessionLoaded: boolean;
    readonly effective: readonly string[];
    readonly unresolved: readonly UnresolvedExtraTool[];
}
export interface ParsedMcpToolName {
    readonly kind: 'mcp' | 'team';
    readonly server: string;
    readonly tool: string;
}
/** Parse `mcp__<server>__<tool>` or `team__<server>__<tool>`; undefined for plain tool names. */
export declare function parseMcpToolName(name: string): ParsedMcpToolName | undefined;
/**
 * Closest registered public tool names for a mistyped or wrong-prefix extraTools entry (#920 comment 7164527357).
 * Prioritizes exact tool suffix matches on another MCP server (e.g. `mcp__workbench-market__dataset_list`
 * -> `mcp__json-workbench-market__dataset_list`), then close names on the same server, then close full names.
 */
export declare function closestTools(target: string, registered: readonly string[], limit?: number): string[];
/** Resolve all configured extraTools entries against the host's registered tool names. */
export declare function resolveExtraTools(extraTools: TeamSettings['extraTools'], registered: readonly string[] | undefined, teamMcpServers?: readonly string[]): {
    readonly effective: {
        readonly router: readonly string[];
        readonly member: readonly string[];
    };
    readonly unresolved: readonly UnresolvedExtraTool[];
};
/** Per-member view of effective and unresolved extraTools for superagent state and `a2a-net user state`. */
export declare function buildMemberToolsView(settings: TeamSettings, registered: readonly string[] | undefined, sessionToolsOf: ((sessionId: string) => readonly string[] | undefined) | undefined, sessionLoadedOf: ((sessionId: string) => boolean) | undefined, memberNameOf: (sessionId: string) => string | undefined, isAssistant?: (sessionId: string) => boolean, toolsKnown?: (sessionId: string) => boolean): MemberToolsView[];
/**
 * Group unresolved extraTools by reason and tool/server, preserving affected sessions and name candidates.
 * Registration absence alone never proves that a host MCP server is unconfigured.
 */
export declare function unresolvedExtraToolHealth(unresolved: readonly UnresolvedExtraTool[]): HealthProblem[];
