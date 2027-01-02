/**
 * #961 S1 (R2/R4): dynamic team role & rule definitions rendered into a resident
 * system-prompt section (`a2a:team-role`, order 8900, via `{{a2a_team_role}}`).
 *
 * - Opt-in (`superagentTeamRoleInPrompt: false` by default).
 * - Always returns a string (never throws, never returns undefined) so a broken
 *   team read or non-team/builder/assistant session never breaks model requests.
 * - Router receives static team/dispatch/member role+rule definitions only (local non-observer members and remote workers, the
 *   same candidates its ticket card lists) — NEVER
 *   live ticket or free/working state (so the system prompt stays cache-friendly).
 * - Member and observer receive their own role + rules plus the team's intake rules.
 * - Cached per session keyed by team id, role, rule revisions, and rendered inputs.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/team-role-prompt
 */
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import type { IndexedEvents } from '../../session-events.ts';
export declare const TEAM_ROLE_SECTION_NAME = "a2a:team-role";
export declare const TEAM_ROLE_SECTION_ORDER = 8900;
export declare const TEAM_ROLE_VARIABLE_NAME = "a2a_team_role";
export declare const TEAM_ROLE_HEADER = "\u4EE5\u4E0B\u662F\u4F60\u6240\u5728\u56E2\u961F\u5F53\u524D\u7684\u89D2\u8272\u4E0E\u89C4\u5219\uFF0C\u7531\u5C5E\u4E3B\u5728\u56E2\u961F\u8BBE\u7F6E\u4E2D\u7EF4\u62A4\uFF1B\u4EE5\u5DE5\u5177\u4E0E\u5BBF\u4E3B\u7684\u5B9E\u9645\u9650\u5236\u4E3A\u51C6\u3002";
export interface TeamRolePromptRule {
    readonly name: string;
    readonly text: string;
    readonly enabled: boolean;
}
export interface TeamRolePromptProfile {
    readonly role?: string;
    readonly rules?: readonly TeamRolePromptRule[];
}
export interface TeamRolePromptSource {
    readonly teamKey: string;
    readonly roleOf: (sessionId: string) => string | undefined;
    readonly displayName: (sessionId: string) => string;
    readonly settings: {
        readonly canvas?: string;
        readonly members: readonly string[];
        readonly observers: readonly string[];
        readonly rules: readonly TeamRolePromptRule[];
        readonly dispatch: string;
        readonly profiles: Readonly<Record<string, TeamRolePromptProfile | undefined>>;
        readonly repos: Readonly<Record<string, string | undefined>>;
    };
    readonly revisions: Readonly<Record<string, number>>;
    /**
     * Remote workers that take tickets (the host's `workerRemotes`): refs of other hosts' members. Their profiles and repos
     * live in `settings.profiles` / `settings.repos` under the ref, and they are as much the router's candidates as local members.
     */
    readonly remoteWorkers?: readonly string[];
    readonly children?: ReadonlyArray<{
        readonly ref: string;
        readonly slots: number;
    }>;
}
/** #961 S2a: in-process fault injection modes for testing read-error and not-assembled fallback paths. */
export type TeamRolePromptFault = 'read-error' | 'not-assembled';
/**
 * #961 S2a: read-only provider cache usage rollup from live DSH session `assistant/message` events
 * (`data.usage.{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens}`). Never substitutes
 * local resolver hits for provider cache reads: when a provider omits `cacheReadTokens`, `cacheReportedSteps`
 * stays `0` so S2a marks provider cache measurement unverified rather than guessing.
 */
export interface ProviderCacheUsageSummary {
    readonly sessionsScanned: number;
    readonly assistantSteps: number;
    readonly usageReportedSteps: number;
    readonly cacheReportedSteps: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
}
export interface TeamRolePromptMetrics {
    readonly enabled: boolean;
    readonly hits: number;
    readonly misses: number;
    readonly errors: number;
    readonly notAssembled: number;
    readonly fallbacks: number;
    readonly cacheSize: number;
    readonly lastAssembledAt: number | null;
}
export interface TeamRolePromptStateView extends TeamRolePromptMetrics {
    readonly providerCache: ProviderCacheUsageSummary;
}
export interface TeamRolePromptDeps {
    readonly enabled: () => boolean;
    readonly teamOfSession: (sessionId: string) => TeamRolePromptSource | undefined;
    readonly warn?: (message: string) => void;
    /** #961 S2a: optional in-process fault hook for testing read-error and not-assembled fallback paths without mutating live team state. */
    readonly fault?: (sessionId: string) => TeamRolePromptFault | undefined;
    readonly now?: () => number;
}
/**
 * What the resident section holds for one session right now. `resident`: text to show. `empty`: the session is a team session and
 * its definitions render to nothing (nothing is dropped from a ticket card either). `unavailable`: the section is off, the session
 * has no team or no team role here, or rendering failed: the section cannot be relied on, so a ticket card must keep its own lines.
 */
export type TeamRoleSectionStatus = 'resident' | 'empty' | 'unavailable';
export interface TeamRolePromptResolver {
    readonly resolve: (sessionId: string | undefined) => string;
    /** Read-only probe for the host (#961 S2): does not touch the hit and miss counters. */
    readonly status: (sessionId: string | undefined) => TeamRoleSectionStatus;
    readonly clearCache: () => void;
    readonly stats: () => {
        readonly hits: number;
        readonly misses: number;
    };
    /** #961 S2a: read-only measurement counters for Arm A/B comparison and fallback verification. */
    readonly metrics: () => TeamRolePromptMetrics;
    /** #961 S2a: record a card-side fallback when `teamRoleInPrompt` is on but the resident section was unavailable. */
    readonly recordFallback: () => void;
}
/**
 * #961 S2a: summarize provider token & prefix-cache usage across live in-memory DSH session events.
 * Reads only numeric `assistant/message` `data.usage` counters (never prompt text, role prose, or credentials).
 */
export declare function summarizeProviderCacheUsage(sessionEventsList: Iterable<IndexedEvents>): ProviderCacheUsageSummary;
/** #990: incremental per-session watermarked tracker so `/state` polls never re-scan old session history. */
export interface ProviderCacheUsageTracker {
    summarize(sessions: Iterable<{
        readonly key: object;
        readonly events: IndexedEvents;
    }>): ProviderCacheUsageSummary;
}
/**
 * Create a WeakMap-watermarked incremental provider-cache usage summarizer (#990).
 * Each live session folds only events appended since the previous poll (O(1) when idle),
 * resets automatically if a log shrinks or its watermark anchor event changes, and releases
 * memory automatically when the session object is garbage-collected.
 */
export declare function createProviderCacheUsageTracker(): ProviderCacheUsageTracker;
/** Create a cached, never-throwing resolver for the `a2a_team_role` system-prompt variable (#961 R2). */
export declare function createTeamRolePromptResolver(deps: TeamRolePromptDeps): TeamRolePromptResolver;
/** #961 S2: the host's probe — true only while a resolver exists and its section is not `unavailable` for the session. */
export declare function teamRoleResidentProbe(resolver: () => Pick<TeamRolePromptResolver, 'status'> | undefined): (sessionId: string) => boolean;
/** Register `a2a:team-role` (order 8900) and `a2a_team_role` when enabled; returns disposers. */
export declare function registerTeamRolePrompt(systemPrompt: Pick<SystemPrompt, 'section' | 'variable'>, deps: TeamRolePromptDeps): {
    readonly resolver: TeamRolePromptResolver;
    readonly dispose: () => void;
};
