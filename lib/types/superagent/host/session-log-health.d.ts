/**
 * #990 plugin-side OOM mitigation: read-only session log size health snapshot & oversized alerts.
 *
 * Strictly read-only (`statSync` metadata only, never reads or decompresses session log bodies):
 * - Summarizes on-disk compressed session log footprint (`totalSessions`, `totalLogMiB`, `loadedLogMiB`,
 *   `oversizedCount`, `totalOversized`, top-N largest sessions,
 *   plus host `rssMiB` and `heapUsedMiB`) for `/__dsh_a2a/state`, `SuperagentHost.state()`,
 *   `NodeOps.status()`, and `a2a-net user node status`.
 * - Raises `session-log-oversized` when an active/loaded/unarchived team router or member session exceeds
 *   `sessionLogWarnMiB`, and `session-log-total-oversized` when combined loaded session logs reach `sessionLogTotalWarnMiB` (catching
 *   multi-session accumulation like .88 where 4×33–42 MiB sessions sum to ~147 MiB without any single session
 *   crossing 50 MiB).
 * - Suppresses `member-not-loaded` / `router-not-loaded` alerts for sessions that are archived.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/session-log-health
 */
import type { HealthProblem } from './health-reminders.ts';
/** Default per-session compressed log warning threshold in MiB (matches #990 incident profile: >50 MiB sessions). */
export declare const DEFAULT_SESSION_LOG_WARN_MIB = 50;
/** Default combined loaded-session compressed log warning threshold in MiB (catches multi-session accumulation, e.g. .88 4×35 MiB = 147 MiB). */
export declare const DEFAULT_SESSION_LOG_TOTAL_WARN_MIB = 100;
/** Default cache TTL so frequent `/__dsh_a2a/state` polling does not re-stat session directories on every tick. */
export declare const SESSION_LOG_HEALTH_CACHE_TTL_MS = 30000;
/** Maximum number of largest sessions included in `top`. */
export declare const SESSION_LOG_TOP_CAP = 5;
/** Maximum number of oversized sessions included in `oversized`. */
export declare const SESSION_LOG_OVERSIZED_CAP = 32;
/** How many times its size on disk a log takes in V8's heap, from talk to browser pages; the most is what the wake guard counts with. */
export declare const ESTIMATED_HEAP_MULTIPLIER_MIN = 5;
export declare const ESTIMATED_HEAP_MULTIPLIER_MAX = 20;
/** Cold (unloaded) logs untouched for at least 7 days are treated as dormant and do not emit `cold` alerts. */
export declare const STALE_COLD_SESSION_MS: number;
export type SessionLogOversizedReason = 'loaded' | 'cold';
export interface SessionLogDiskEntry {
    readonly id: string;
    readonly sizeBytes: number;
    readonly mtimeMs?: number;
}
export interface SessionLogEntry {
    readonly id: string;
    readonly sizeBytes: number;
    readonly sizeMiB: number;
    readonly estimatedHeapMinMiB: number;
    readonly estimatedHeapMaxMiB: number;
    /** Conservative upper-bound estimated V8 heap footprint in MiB: the log's size times `ESTIMATED_HEAP_MULTIPLIER_MAX`. */
    readonly estimatedHeapMiB: number;
    readonly mtimeMs?: number;
    readonly loaded: boolean;
    readonly archived: boolean;
    readonly staleCold: boolean;
    readonly oversized: boolean;
}
export interface SessionLogHealthReading {
    readonly checkedAt: string;
    readonly warnMiB: number;
    readonly totalWarnMiB: number;
    readonly totalSessions: number;
    readonly loadedSessions: number;
    readonly totalLogBytes: number;
    readonly totalLogMiB: number;
    readonly loadedLogBytes: number;
    readonly loadedLogMiB: number;
    readonly loadedEstimatedHeapMinMiB: number;
    readonly loadedEstimatedHeapMaxMiB: number;
    readonly totalOversized: boolean;
    readonly oversizedCount: number;
    readonly rssMiB: number;
    readonly heapUsedMiB: number;
    readonly top: readonly SessionLogEntry[];
    readonly topLoaded: readonly SessionLogEntry[];
    readonly oversized: readonly SessionLogEntry[];
}
export interface SessionLogHealthSnapshot {
    readonly reading: SessionLogHealthReading;
    readonly sizeOf: (id: string) => SessionLogEntry | undefined;
}
export interface SessionLogHealthInput {
    readonly entries: readonly SessionLogDiskEntry[];
    readonly isLoaded: (id: string) => boolean;
    readonly isArchived?: (id: string) => boolean;
    readonly warnMiB: number;
    readonly totalWarnMiB?: number;
    readonly staleColdMs?: number;
    readonly memoryUsage?: {
        readonly rss: number;
        readonly heapUsed: number;
    };
    readonly topCap?: number;
    readonly oversizedCap?: number;
    readonly nowMs?: number;
}
/** Evaluate a bounded, read-only session log size health snapshot from `statSync` disk entries. */
export declare function evaluateSessionLogHealth(input: SessionLogHealthInput): SessionLogHealthSnapshot;
/** Human-readable detail for one `session-log-oversized` health problem (no internal paths or secrets). */
export declare function sessionLogOversizedDetail(entry: SessionLogEntry, reading: Pick<SessionLogHealthReading, 'warnMiB'>, reason: SessionLogOversizedReason): string;
/** Human-readable detail for host-wide `session-log-total-oversized` health problem. */
export declare function sessionLogTotalOversizedDetail(reading: SessionLogHealthReading): string;
/**
 * Derive `session-log-oversized` and `session-log-total-oversized` health problems for a team's router and members,
 * plus the set of unloaded sessions whose `member-not-loaded` / `router-not-loaded` alert should be suppressed
 * because they are archived.
 */
export declare function sessionLogHealthProblems(input: {
    readonly router?: string;
    readonly members: readonly string[];
    readonly loaded: (id: string) => boolean;
    readonly excluded: (id: string) => boolean;
    readonly archived?: (id: string) => boolean;
    readonly snapshot: SessionLogHealthSnapshot | undefined;
}): {
    readonly problems: readonly HealthProblem[];
    readonly suppressNotLoaded: ReadonlySet<string>;
};
/** TTL-cached wrapper around `evaluateSessionLogHealth` so frequent state/health polls never rescan disks. */
export declare function createCachedSessionLogHealthReader(read: () => SessionLogHealthSnapshot, options?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
}): () => SessionLogHealthSnapshot;
