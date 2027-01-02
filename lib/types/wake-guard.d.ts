/**
 * #990: what the load of a session must pass. A session is loaded only for something that came for it; that is refused when
 * the session is in the exclude list or memory is short, and one is loaded at a time (`wakeMaxConcurrent`).
 *
 * Plugin defaults live in config.ts. Zero disables the corresponding numeric guard.
 * @module @nelsonlongxiang/dsh-open-a2a-net/wake-guard
 */
/** Linux process swap is outside RSS. Unknown or unsupported readings stay undefined. */
export declare function readProcessSwapBytes(platform?: NodeJS.Platform, readStatus?: () => string): number | undefined;
/** A periodic diagnostic independent of whether any cold wake is requested. */
export declare function heapPressureWarning(sample: {
    rss: number;
    heapUsed: number;
    heapSizeLimit: number;
    swapBytes?: number;
}): string | undefined;
/** #990 P1: default wake memory budget never exceeds 75% of V8's heap_size_limit. */
export declare const WAKE_HEAP_BUDGET_RATIO = 0.75;
/** #990 P1: hard V8 heap headroom ceiling (heapUsed + estimated wake expansion) before OOM. */
export declare const WAKE_HEAP_HEADROOM_RATIO = 0.85;
/**
 * How many times its size on disk a log takes in V8's heap once its session is loaded. The log is compressed: talk takes about
 * 5 times its size, browser pages took 19 times on a host in use (178 MiB on disk, 3.3 GiB loaded). The guard counts with the most,
 * and, before it refuses a session for that, with what was counted over the log itself (`countLogHeapBytes`).
 */
export declare const WAKE_LOG_EXPANSION_FACTOR = 20;
/**
 * #990 P1: default wake memory budget in MiB, clamped to both 40% of host RAM and 75% of V8 `heap_size_limit`.
 * Prevents 16–32 GiB hosts from defaulting to 6.5–13 GiB budgets far above V8's ~4.2 GiB heap limit.
 */
export declare function computeDefaultWakeMemoryBudgetMiB(totalMemBytes: number, heapSizeLimitBytes: number): number;
/** #990 P1: estimate V8 heap expansion bytes for waking a session whose on-disk log is `logSizeBytes`. */
export declare function estimateWakeHeapExpansionBytes(logSizeBytes: number | undefined): number;
/** Outcome of a forced V8 garbage collection pass. */
export type GarbageCollectionResult = {
    readonly ok: true;
    readonly beforeBytes: number;
    readonly afterBytes: number;
    readonly durationMs: number;
} | {
    readonly ok: false;
    readonly beforeBytes: number;
    readonly durationMs: number;
    readonly error: string;
};
/**
 * Has V8 give back at once what nobody holds any more: a host with little to do would keep it until it needs much. Everything
 * stands still while V8 goes over what stays, up to half a second for each GiB of it. (The inspector's own request for this is
 * no way: it collects later, not at all once its session is closed, and closing that from its answer hangs the process.)
 */
export declare function collectGarbage(): GarbageCollectionResult;
export type WakeBlockReason = 'excluded' | 'memory-budget' | 'heap-budget' | 'heap-expansion';
export interface WakeGuardConfig {
    readonly excludeSessions?: readonly string[];
    readonly maxConcurrent?: number;
    readonly memoryBudgetMiB?: number;
}
export interface WakeSkippedRecord {
    readonly id: string;
    readonly reason: WakeBlockReason;
    readonly detail: string;
    readonly at: number;
    readonly logSizeBytes?: number;
    readonly rssBytes?: number;
    readonly swapBytes?: number;
    readonly heapUsedBytes?: number;
    readonly heapSizeLimitBytes?: number;
    readonly estimatedExpansionBytes?: number;
}
export type WakeAdmission = {
    readonly allow: true;
} | {
    readonly allow: false;
    readonly reason: WakeBlockReason;
    readonly detail: string;
    readonly logSizeBytes?: number;
    readonly rssBytes?: number;
    readonly swapBytes?: number;
    readonly heapUsedBytes?: number;
    readonly heapSizeLimitBytes?: number;
    readonly estimatedExpansionBytes?: number;
};
export interface WakeHeapStats {
    readonly heapUsed: number;
    readonly heapSizeLimit: number;
}
export interface WakeGuardSnapshot {
    readonly maxConcurrent: number;
    readonly active: number;
    readonly queued: number;
    readonly activeIds: readonly string[];
    readonly queuedIds: readonly string[];
    readonly memoryBudgetMiB: number;
    readonly excludedCount: number;
    readonly rssMiB: number;
    readonly swapMiB?: number;
    readonly heapUsedMiB?: number;
    readonly heapSizeLimitMiB?: number;
    readonly recentBlocked: readonly WakeSkippedRecord[];
}
/** Why a session was not loaded: what `checkWakeAdmission` said. */
export declare class WakeBlockedError extends Error {
    readonly reason: WakeBlockReason;
    constructor(reason: WakeBlockReason, message: string);
}
/**
 * Why a session that sleeps could not be loaded for what was to be said to it: there is too little memory for it now, this host
 * is set never to, it is not there yet, its last reset left it so that nothing is said to it, or loading it failed.
 */
export interface NotWoken {
    readonly why: 'memory' | 'excluded' | 'loading' | 'reset' | 'failed';
    readonly error: string;
}
/** That of a wake the guard refused. */
export declare const refusedWake: (reason: WakeBlockReason, detail: string) => NotWoken;
/** Recovery guidance shared by all route entrypoints. */
export declare function wakeRefusalText(reason: WakeBlockReason, detail: string): string;
/**
 * Whether `sessionId` matches the configured per-session wake exclude list: the exact full session ID, an 8-hex short ID
 * or `import-<8hex>`. The wake guard and the team's health (`isWakeExcludedSession` in config.ts) both answer from here,
 * so a member the health counts as excluded is not woken either (#1540).
 */
export declare function isSessionWakeExcluded(sessionId: string, excludeSessions: readonly string[] | undefined): boolean;
/** Whether `sessionId` may be loaded, given the exclude list and the headroom of RSS and V8's heap (with its log's estimated expansion). */
export declare function checkWakeAdmission(input: {
    readonly sessionId: string;
    readonly config: WakeGuardConfig;
    readonly logSizeBytes?: number;
    readonly rssBytes: number;
    readonly swapBytes?: number;
    readonly heapUsedBytes?: number;
    readonly heapSizeLimitBytes?: number;
    /** What was counted over the log; without it, the most a log of its size may take. */
    readonly expansionBytes?: number;
}): WakeAdmission;
/**
 * Loads sessions: one flight per session, at most `maxConcurrent` at a time (`0` = unlimited), the others in the order they
 * came. Each is checked again when its turn comes.
 */
export declare class WakeCoordinator<T> {
    private readonly deps;
    private readonly inFlight;
    private readonly held;
    private readonly active;
    private readonly queue;
    private readonly recentBlocked;
    /** Its plugin was unloaded or started anew. */
    disposed: boolean;
    constructor(deps: {
        readonly config: () => WakeGuardConfig;
        readonly readRssBytes: () => number;
        readonly readSwapBytes?: () => number | undefined;
        readonly readHeapStats?: () => WakeHeapStats;
        readonly readLogSizeBytes: (id: string) => number | undefined;
        /** What was counted over its log, when it has been. */
        readonly readLogHeapBytes?: (id: string) => number | undefined;
        readonly startMaterialize: (id: string) => Promise<T> | undefined;
        readonly canStartQueued?: (id: string) => boolean;
        /** Gives back the memory of sessions that are not loaded when it is likely to be this share of the heap, and says how much that was. */
        readonly giveBack?: (share: number) => number;
        readonly now?: () => number;
    });
    private now;
    private configuredMaxConcurrent;
    private concurrencyLimit;
    hasInFlight(id: string): boolean;
    /** The host loads it by itself while its wake waits in line: whoever asked has it now, and it takes no more memory. Returns that wake. */
    arrived(id: string, runtime: T): Promise<T> | undefined;
    /**
     * #1488: run `release` while every wake for `id` waits on it. The host keeps answering
     * `agents.get(id)` with the disposing agent until teardown ends and drops its inbox, so a wake
     * that resolved meanwhile would take the turn down with it. Same-id wakes share this flight
     * instead of starting their own `startMaterialize`.
     *
     * `after` — the resume — runs **only when at least one wake actually waited** on this hold: a
     * waiter needs a live runtime, so it is resumed for its sake. With nobody waiting the runtime stays
     * released. Resuming unconditionally would reload the whole history right after the unload, give
     * the memory back, and append a session event that restarts the idle clock — the unload would
     * achieve nothing. Returns whether anyone waited. Same-id work already in flight is refused: the
     * caller must have checked `hasInFlight(id)` first.
     */
    holdDuring(id: string, release: () => Promise<boolean>, after: (released: boolean) => Promise<T>): Promise<boolean>;
    recordBlocked(id: string, admission: Extract<WakeAdmission, {
        allow: false;
    }>): WakeSkippedRecord;
    /**
     * #1488: the refusal the session meets whatever the host's memory does: it is in `wakeExcludeSessions`, or its log alone
     * would fill the wake budget. Memory and heap refusals pass as memory frees up, so no memory reading goes in: the exclusion
     * and the log's own replay estimate on an empty heap (#1525) decide.
     */
    lastingRefusal(id: string): Extract<WakeAdmission, {
        allow: false;
    }> | undefined;
    /** The size of a log says the most it may take. When that does not fit, what was counted over it decides. */
    private admit;
    private budgeted;
    /** What the process will shrink to: for some seconds it still holds what V8 gave back, and that is used again before it grows. */
    private shrinking;
    private readRss;
    /** Has what is not in use given back when it is likely to be this share of the heap. */
    giveBack(share: number): void;
    /** Whether the session may be loaded now. Before one is refused for want of memory, what is not in use is given back. */
    check(id: string): WakeAdmission;
    private judge;
    /** Load a session; whoever asks for the same one shares the flight. `undefined` only when the host has no way to load one. */
    enqueue(id: string): Promise<T> | undefined;
    private pump;
    dispose(): void;
    snapshot(): WakeGuardSnapshot;
}
