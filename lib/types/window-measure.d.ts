export type WindowCounter = 'legacy' | 'unbound' | 'boundMiss';
export interface WindowDay {
    /** UTC calendar day, YYYY-MM-DD. */
    readonly day: string;
    readonly legacy: number;
    readonly unbound: number;
    readonly boundMiss: number;
    /** The day's evidence is unknown: a damaged record, or a run that did not end with everything written. */
    readonly invalid?: true;
}
export interface WindowMeasureView {
    /** The first day this host measured (its oldest bucket). */
    readonly since: string;
    /** Whole UTC days before today, newest first, on which the host ran, the record is valid and all three counts were 0. */
    readonly zeroStreakDays: number;
    /** False while a change is not yet on disk (a write failed and has not been retried successfully). */
    readonly persisted: boolean;
    /** The newest buckets, newest first (at most WINDOW_VIEW_DAYS). */
    readonly days: readonly WindowDay[];
}
export interface OriginClaimUnboundWindowHealth {
    readonly code: 'origin-claim-unbound-window-hit' | 'origin-claim-unbound-window-ok' | 'origin-claim-unbound-window-closed';
    readonly ok: boolean;
    readonly count: number;
    readonly zeroStreakDays: number;
    readonly persisted: boolean;
    readonly detail: string;
}
/**
 * #64 step 2 pre-close reading: unified hit counter + persisted UTC zero-streak evidence + health reading
 * for `originClaimUnboundWindow` (exposed on both `/__dsh_a2a/state` and superagent state/health).
 */
export interface OriginClaimUnboundWindowReading {
    readonly open: boolean;
    /** Accepted unbound-window hits in this host process (includes boundMiss fallbacks; never double-counted). */
    readonly hits: number;
    /** Subset of in-process hits whose audience-bound form missed and fell back to unbound v1. */
    readonly boundMissHits: number;
    /** Lower-bound sum of recorded unbound hits across buckets in the visible persisted UTC window (up to WINDOW_VIEW_DAYS), including hits recorded on invalid (restart/unclean) days. */
    readonly windowHits: number;
    /** Lower-bound sum of recorded boundMiss hits across buckets in the visible persisted UTC window (up to WINDOW_VIEW_DAYS), including hits recorded on invalid (restart/unclean) days. */
    readonly windowBoundMissHits: number;
    /** Consecutive whole UTC days before today with valid persisted zero counts across legacy/unbound/boundMiss. */
    readonly zeroStreakDays: number;
    /** Whether the persisted UTC daily buckets are cleanly written to disk. */
    readonly persisted: boolean;
    /** First UTC day measured. */
    readonly since: string;
    /** ISO timestamp of the latest unbound-window hit (persisted across restarts), or null if none recorded. */
    readonly lastHitAt: string | null;
    /** Health reading aligned with #1279 decision-push style: ok when 0 hits or closed, degraded when hits > 0 while open. */
    readonly health: OriginClaimUnboundWindowHealth;
}
/**
 * Pure summary builder for `originClaimUnboundWindow`: never adds `boundMiss` on top of `unbound` (since
 * `boundMiss` is a subset of `unbound`), never hides live in-process hits behind an `invalid` boot-day bucket,
 * and never invents a zero streak when persisted evidence is missing or unpersisted.
 */
export declare function originClaimUnboundWindowReading(input: {
    readonly open: boolean;
    readonly hits: number;
    readonly boundMissHits: number;
    readonly window: WindowMeasureView;
    readonly lastHitAt?: string | null;
}): OriginClaimUnboundWindowReading;
/** Buckets kept on disk and shown on the state face. */
export declare const WINDOW_KEEP_DAYS = 30;
export declare const WINDOW_VIEW_DAYS = 14;
export declare class WindowMeasure {
    private readonly path;
    private readonly now;
    private readonly warn;
    private days;
    /** The day this run started (written to disk with clean: false until close()). */
    private readonly runSince;
    private dirty;
    private clean;
    private lastUnboundAt;
    /**
     * @param path - the JSON file (under the a2a home); a missing or unreadable file starts empty, never throws.
     * @param now - the clock (tests inject one).
     * @param warn - where a damaged record, an unclean previous run or a failed write is reported.
     */
    constructor(path: string, now?: () => number, warn?: (message: string) => void);
    /** Mark today as a measured day and record that the run is alive (boot and the hourly tick call this); retries a failed write. */
    touch(): void;
    note(counter: WindowCounter): void;
    /** ISO timestamp of the latest recorded `unbound` hit (persisted across restarts), or null when none has been recorded. */
    lastUnboundHitAt(): string | null;
    /** End of run: write anything left, then mark the run clean only if nothing is unwritten. */
    close(): void;
    view(): WindowMeasureView;
    private save;
}
