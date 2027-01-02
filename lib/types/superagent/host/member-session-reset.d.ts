export declare const MIN_INPLACE_RESET_VERSION = "0.13.8";
export declare const INPLACE_RESET_SERVICE = "sessionReset";
export declare const INPLACE_RESET_PACKAGE = "@local/dsh-session-inplace-reset";
/** Default cache TTL (30s) so 3-second `/__dsh_a2a/state` polling does not rescan disks on every tick. */
export declare const MEMBER_SESSION_RESET_CACHE_TTL_MS = 30000;
/** Default periodic sweep cadence (5 min) when execution is explicitly opted in (#990 Slice 2). */
export declare const MEMBER_SESSION_RESET_SWEEP_INTERVAL_MS: number;
/** Minimum per-session cooldown after a successful reset when `maxAgeHours` is 0 (log-size-only mode). */
export declare const MEMBER_SESSION_RESET_MIN_COOLDOWN_MS = 3600000;
export type InplaceResetUnavailableReason = 'service-absent' | 'service-incomplete' | 'version-unknown' | 'version-too-old';
export type InplaceResetCapability = {
    readonly available: true;
    readonly service: typeof INPLACE_RESET_SERVICE;
    readonly version: string;
    readonly minVersion: string;
} | {
    readonly available: false;
    readonly service: typeof INPLACE_RESET_SERVICE;
    readonly version: string | null;
    readonly minVersion: string;
    readonly reason: InplaceResetUnavailableReason;
};
export type MemberGoalPhase = 'none' | 'active' | 'paused' | 'blocked' | 'complete' | 'unknown';
export type ResetThresholdKind = 'log-size' | 'age';
export interface MemberSessionResetWorkload {
    readonly sessionId: string;
    readonly teamId: string;
    readonly teamCanvas: string;
    readonly openTickets: number;
    readonly pendingOutbox: number;
    readonly pendingDecisions: number;
    readonly executorBackgroundJobs: boolean;
}
export interface MemberSessionResetProbe extends MemberSessionResetWorkload {
    readonly loaded: boolean;
    readonly archived: boolean;
    readonly sizeBytes: number | null;
    readonly createdAtMs: number | null;
    readonly busy: boolean | undefined;
    readonly shellJobsQuiet: boolean | undefined;
    readonly queues: {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    /** `0` when none queued or cast queue plugin absent; positive count when queued; `undefined` when mounted but unreadable. */
    readonly castQueued: number | undefined;
    readonly materializing: boolean;
    readonly goalPhase: MemberGoalPhase;
    /** Epoch ms of the most recent successful in-place reset for this session (persisted across restarts). */
    readonly lastResetAtMs?: number | null;
    /** True when this session has been latched degraded after a failed reset attempt. */
    readonly degraded?: boolean;
}
export interface MemberSessionResetCandidate {
    readonly sessionId: string;
    readonly teamId: string;
    readonly teamCanvas: string;
    readonly loaded: boolean;
    readonly archived: boolean;
    readonly sizeBytes: number | null;
    readonly ageHours: number | null;
    readonly exceededThresholds: readonly ResetThresholdKind[];
    readonly idle: boolean;
    readonly queuesEmpty: boolean;
    readonly goalPhase: MemberGoalPhase;
    readonly eligible: boolean;
    readonly blockedReasons: readonly string[];
}
export type ResetExecutionStage = 'capability' | 'preflight' | 'goal-snapshot' | 'session-reset' | 'session-rematerialize' | 'goal-recreate' | 'goal-verify' | 'done';
export interface MemberGoalSnapshot {
    readonly id?: string;
    readonly objective: string;
    readonly maxGoalRounds: number;
    readonly phase: 'active';
}
export interface MemberSessionResetRecord {
    readonly sessionId: string | null;
    readonly status: 'succeeded' | 'degraded' | 'skipped';
    readonly stage: ResetExecutionStage;
    readonly reason: string | null;
    readonly operationId: string | null;
    readonly forkId: string | null;
    /** True when an active goal snapshot was captured in memory before reset (NOT persisted to disk; on post-reset restore failure, recover manually from `forkId`). */
    readonly goalSnapshotTaken: boolean;
    readonly goalRecreated: boolean;
    readonly goalId: string | null;
    /** Present when post-reset goal restoration fails after an in-memory snapshot was taken, pointing operators to the backup `forkId`. */
    readonly recoveryHint: string | null;
    readonly at: string;
}
export interface MemberSessionResetExecutionStatus {
    readonly degraded: boolean;
    readonly degradedStage: ResetExecutionStage | null;
    readonly degradedReason: string | null;
    readonly inFlightSessionId: string | null;
    readonly attemptsTotal: number;
    readonly succeededTotal: number;
    readonly failedTotal: number;
    readonly lastAttempt: MemberSessionResetRecord | null;
    readonly degradedSessions: readonly string[];
    readonly lastResetAtBySession: Readonly<Record<string, string>>;
}
export interface MemberSessionResetReading {
    readonly mode: 'read-only' | 'execute';
    readonly enabled: boolean;
    readonly thresholds: {
        readonly logMiB: number;
        readonly maxAgeHours: number;
    };
    readonly capability: InplaceResetCapability;
    readonly evaluatedAt: string;
    /** Set only when a probe/scan threw; `/__dsh_a2a/state` stays HTTP 200 with degraded empty summary. */
    readonly error?: 'unreadable';
    /** Present only when Slice 2 execution is explicitly opted in (`superagentMemberSessionResetExecute: true`). */
    readonly execution?: MemberSessionResetExecutionStatus;
    readonly summary: {
        readonly totalMembers: number;
        readonly overThreshold: number;
        readonly idleAndEmpty: number;
        readonly eligible: number;
    };
    readonly candidates: readonly MemberSessionResetCandidate[];
}
export interface MemberSessionResetEvalInput {
    readonly enabled: boolean;
    readonly logMiB: number;
    readonly maxAgeHours: number;
    readonly capability: InplaceResetCapability;
    readonly nowMs: number;
    readonly members: readonly MemberSessionResetProbe[];
}
/** Parse strict `MAJOR.MINOR.PATCH` semver (rejecting prereleases and arbitrary strings fail-closed). */
export declare function parseStrictSemver(raw: unknown): {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
} | undefined;
/** Strict `MAJOR.MINOR.PATCH` >= comparison; unparseable versions return `false` (fail-closed). */
export declare function isVersionAtLeast(version: unknown, minVersion?: string): boolean;
/** Safely read the `version` field from the first readable `package.json` candidate path; never throws. */
export declare function readInstalledPackageVersion(candidatePaths: readonly string[]): string | undefined;
/**
 * Fail-closed capability & version probe for `@local/dsh-session-inplace-reset` (`>= 0.13.8`).
 * Requires both the live Cordis `sessionReset` service methods and a verified strict semver `>= minVersion`.
 */
export declare function probeInplaceResetCapability(input: {
    readonly service: unknown;
    readonly packageVersion?: unknown;
    readonly minVersion?: string;
}): InplaceResetCapability;
/**
 * Pure read-only candidate evaluation for periodic member session in-place reset (#990 Slice 1).
 * Never executes a reset and never emits session/goal text.
 */
export declare function evaluateMemberSessionResetCandidates(input: MemberSessionResetEvalInput): MemberSessionResetReading;
export interface CollectMemberSessionResetDeps {
    readonly enabled: boolean;
    readonly logMiB: number;
    readonly maxAgeHours: number;
    readonly nowMs?: () => number;
    readonly service: unknown;
    readonly packageVersionPaths: readonly string[];
    readonly workloads: () => readonly MemberSessionResetWorkload[];
    readonly logSizes: () => ReadonlyMap<string, number>;
    readonly sessionOf: (sessionId: string) => unknown;
    readonly archived: (sessionId: string) => boolean;
    readonly materializing: (sessionId: string) => boolean;
    readonly seatQueues: (sessionId: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    readonly jobsService: unknown;
    readonly castQueueService: unknown;
    readonly goalsService: unknown;
    /** Optional persisted last-reset epoch ms lookup per session (for cooldown & effective age). */
    readonly lastResetAt?: (sessionId: string) => number | undefined;
    /** Optional persisted degraded-session lookup (excludes failed sessions from eligibility). */
    readonly degradedSession?: (sessionId: string) => boolean;
}
/** Collect live read-only probes from host services and evaluate reset candidates (zero side effects, never throws). */
export declare function collectMemberSessionResetReading(deps: CollectMemberSessionResetDeps): MemberSessionResetReading;
/**
 * Memoizes member-session reset readings for `ttlMs` (default 30s) so frequent `/__dsh_a2a/state` polling
 * does not repeat synchronous directory/stat scans on every tick. Never throws.
 */
export declare function createCachedMemberSessionResetReader(read: () => MemberSessionResetReading, options?: {
    readonly ttlMs?: number;
    readonly nowMs?: () => number;
    readonly version?: () => number;
}): () => MemberSessionResetReading;
export interface InplaceResetServiceLike {
    readonly version?: unknown;
    readonly sessionResetDryRun: (sessionId: string) => Promise<{
        readonly ok?: unknown;
        readonly canReset?: unknown;
        readonly blockedReason?: unknown;
    }> | {
        readonly ok?: unknown;
        readonly canReset?: unknown;
        readonly blockedReason?: unknown;
    };
    readonly sessionResetRecoveryStatus: (sessionId: string) => Promise<{
        readonly operations?: unknown;
        readonly issues?: unknown;
    }> | {
        readonly operations?: unknown;
        readonly issues?: unknown;
    };
    readonly sessionResetExecute: (request: {
        readonly sessionId: string;
        readonly confirmShortId: string;
    }) => Promise<{
        readonly ok?: unknown;
        readonly phase?: unknown;
        readonly verified?: unknown;
        readonly sameId?: unknown;
        readonly sessionId?: unknown;
        readonly operationId?: unknown;
        readonly forkId?: unknown;
        readonly releaseWarning?: unknown;
    }> | {
        readonly ok?: unknown;
        readonly phase?: unknown;
        readonly verified?: unknown;
        readonly sameId?: unknown;
        readonly sessionId?: unknown;
        readonly operationId?: unknown;
        readonly forkId?: unknown;
        readonly releaseWarning?: unknown;
    };
}
export interface GoalViewLike {
    readonly id?: unknown;
    readonly revision?: unknown;
    readonly objective?: unknown;
    readonly phase?: unknown;
    readonly maxGoalRounds?: unknown;
}
export interface GoalsServiceLike {
    readonly get?: (agent: unknown) => GoalViewLike | undefined;
    readonly create?: (agent: unknown, request: {
        readonly objective: string;
        readonly maxGoalRounds: number;
    }) => unknown;
    readonly remoteExportCreate?: (agent: unknown, request: {
        readonly objective: string;
        readonly maxGoalRounds: number;
    }) => unknown;
}
export interface ExecuteMemberSessionResetDeps {
    readonly nowMs?: () => number;
    readonly service: unknown;
    readonly packageVersionPaths: readonly string[];
    readonly sessionOf: (sessionId: string) => unknown;
    readonly archived?: (sessionId: string) => boolean;
    readonly materializing?: (sessionId: string) => boolean;
    readonly seatQueues?: (sessionId: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    readonly jobsService?: unknown;
    readonly castQueueService?: unknown;
    readonly resolveAgent?: (sessionId: string) => Promise<{
        readonly agent?: unknown;
        readonly error?: {
            readonly message?: string;
        };
    }>;
    readonly goalsService: unknown;
    /** Optional explicit `goals/create` invoker; defaults to `goalsService.remoteExportCreate` then `goalsService.create`. */
    readonly createGoal?: (agent: unknown, request: {
        readonly objective: string;
        readonly maxGoalRounds: number;
    }) => Promise<unknown> | unknown;
}
/**
 * #990 Slice 2: execute ONE in-place reset for an already-eligible member session candidate.
 *
 * Strict fail-stop contract (ZERO retries):
 * 1. Probe `@local/dsh-session-inplace-reset >= 0.13.8` (`sessionReset` service + version gate).
 * 2. Preflight `sessionResetRecoveryStatus` + `sessionResetDryRun`.
 * 3. Snapshot current active goal in memory before reset (and verify `resolveAgent` + `goals/create` + `goals.get` exist).
 * 4. Re-check live session idle/queue state synchronously immediately before calling `sessionResetExecute`
 *    (aborting cleanly as `skipped` without degrading if the session became busy during async preflight).
 * 5. Call `sessionResetExecute({ sessionId, confirmShortId })` and require `{ ok: true, phase: 'DONE', verified: true, sameId: true, sessionId }`.
 * 6. If an active goal was snapshotted: cold-rematerialize the session (`resolveAgent`), recreate via `goals/create`,
 *    and read back via `goals.get` to confirm `phase === 'active'`, `objective`, `maxGoalRounds`, and `id`.
 *    Note: the goal snapshot lives only in memory; if any post-reset step fails, `recoveryHint` points operators to `forkId`.
 * Any failure at any step stops in place and returns `status: 'degraded'` (never throws, never retries).
 */
export declare function executeMemberSessionReset(sessionId: string, deps: ExecuteMemberSessionResetDeps): Promise<MemberSessionResetRecord>;
export interface MemberSessionResetPersistedState {
    readonly version: 1;
    readonly degraded: boolean;
    readonly degradedStage: ResetExecutionStage | null;
    readonly degradedReason: string | null;
    readonly attemptsTotal: number;
    readonly succeededTotal: number;
    readonly failedTotal: number;
    readonly lastAttempt: MemberSessionResetRecord | null;
    readonly degradedSessions: readonly string[];
    readonly lastResetAtBySession: Readonly<Record<string, number>>;
}
export interface MemberSessionResetRunnerDeps {
    readonly enabled: () => boolean;
    readonly execute: () => boolean;
    readonly logMiB: () => number;
    readonly maxAgeHours: () => number;
    readonly nowMs?: () => number;
    /** Optional JSON file path to persist per-session cooldown timestamps and degraded latch across restarts. */
    readonly statePath?: string;
    readonly service: () => unknown;
    readonly packageVersionPaths: () => readonly string[];
    readonly workloads: () => readonly MemberSessionResetWorkload[];
    readonly logSizes: () => ReadonlyMap<string, number>;
    readonly sessionOf: (sessionId: string) => unknown;
    readonly archived: (sessionId: string) => boolean;
    readonly materializing: (sessionId: string) => boolean;
    readonly seatQueues: (sessionId: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    readonly jobsService: () => unknown;
    readonly castQueueService: () => unknown;
    readonly goalsService: () => unknown;
    readonly resolveAgent?: (sessionId: string) => Promise<{
        readonly agent?: unknown;
        readonly error?: {
            readonly message?: string;
        };
    }>;
    readonly createGoal?: (agent: unknown, request: {
        readonly objective: string;
        readonly maxGoalRounds: number;
    }) => Promise<unknown> | unknown;
    readonly logger?: {
        readonly info?: (msg: string, ...args: unknown[]) => void;
        readonly warn?: (msg: string, ...args: unknown[]) => void;
    };
    readonly onAttempt?: (record: MemberSessionResetRecord) => void;
}
export type MemberSessionResetSweepResult = {
    readonly ran: false;
    readonly outcome: 'skipped' | 'idle' | 'degraded-stopped';
    readonly reason: string;
} | {
    readonly ran: true;
    readonly outcome: 'succeeded' | 'degraded';
    readonly record: MemberSessionResetRecord;
};
/** #990 P5: upper bound on per-session reset history entries kept in memory and persisted state. */
export declare const RESET_SESSION_HISTORY_CAP = 512;
/**
 * #990 Slice 2 runner: executes at most one eligible member-session reset per sweep with single-flight locking,
 * per-session cooldown tracking, and persistent state across process restarts.
 * On ANY failure (missing/old plugin, preflight, goal snapshot, reset, rematerialize, goal recreate, readback,
 * or corrupt/unwritable state file), latches degraded state immediately and NEVER retries automatically.
 */
export declare class MemberSessionResetRunner {
    private readonly deps;
    private inFlightSessionId;
    private degraded;
    private degradedStage;
    private degradedReason;
    private attemptsTotal;
    private succeededTotal;
    private failedTotal;
    private lastAttempt;
    private readonly degradedSessions;
    private readonly lastResetAtBySession;
    constructor(deps: MemberSessionResetRunnerDeps);
    lastResetAtOf(sessionId: string): number | undefined;
    isSessionDegraded(sessionId: string): boolean;
    /** #990 P5: read-only sizes of per-session tracking structures. */
    inMemoryCacheSizes(): {
        readonly degradedSessions: number;
        readonly lastResetAtBySession: number;
    };
    /**
     * #990 P5: keep the reset history within {@link RESET_SESSION_HISTORY_CAP} entries, dropping the oldest resets of the
     * sessions that are not among this sweep's candidates. A sweep with no candidates drops nothing: a team whose canvas is
     * briefly missing lists none. The per-session degraded latch is left alone: each entry also stopped every later sweep
     * until the state file was cleared by hand, so it holds one session per such stop.
     */
    capResetHistory(keepSessions: ReadonlySet<string>): {
        readonly lastResetRemoved: number;
    };
    private loadPersistedState;
    private persistState;
    status(): MemberSessionResetExecutionStatus;
    private latchDegraded;
    runOnce(): Promise<MemberSessionResetSweepResult>;
}
