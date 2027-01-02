import type { Admission, TaskAuthorization } from './task-auth.ts';
/** Ring size of both the version history and the affected-task entries. */
export declare const AUTH_HISTORY_CAP = 32;
/** Longest refusal text kept on an affected task (the faces' texts fit; a longer one is cut, flagged by `…`). */
export declare const AFFECTED_REASON_CAP = 400;
/** One recorded allowlist version and what it hashed. */
export interface AuthVersionEntry {
    readonly version: string;
    readonly at: number;
    /** Why it was observed: `boot`, `joined`, `canvas`, or `lazy` (a read noticed a change no hook reported — CLI expiry, config). */
    readonly cause: string;
    /** The canonical inputs (task-auth.ts canonicalAllowlist), parsed. */
    readonly inputs: unknown;
}
/**
 * One task's re-judgement. `basis-changed`: still admitted, but on teams that
 * no longer overlap the record's; `would-revoke`: today's records refuse the
 * caller — `reason` is that refusal text.
 */
export interface AffectedTask {
    readonly taskId: string;
    readonly direction: 'inbound' | 'outbound';
    readonly caller: string;
    readonly target: string;
    readonly verdict: 'basis-changed' | 'would-revoke';
    readonly reason: string;
}
/** One observation that found affected tasks. */
export interface AffectedEntry {
    readonly at: number;
    /** The previously recorded version; null when there was no history yet. */
    readonly from_version: string | null;
    readonly to_version: string;
    readonly cause: string;
    readonly tasks: readonly AffectedTask[];
}
/** The minimum of a ledger row the judgement reads. */
export interface JudgedRow {
    readonly taskId: string;
    readonly direction?: 'inbound' | 'outbound';
    readonly auth?: TaskAuthorization;
}
/**
 * Re-judge rows against today's records — pure: `judge` must be a read-only
 * admission decision (task-auth.ts callerAdmission over the live records).
 * A row is judged when it carries a record and either was born under another
 * version than `version` or `cacheResting(row)` says its admission rests on
 * the peer-card cache (`peer-org`, which the version does not hash; by
 * default: the birth record's `via`).
 * @returns the affected rows, in ledger order; unaffected rows are omitted.
 */
export declare function judgeAffected(rows: readonly JudgedRow[], version: string, judge: (caller: string, target: string, ingress: 'wire' | 'local', auth: TaskAuthorization, taskId?: string) => Admission, cacheResting?: (row: JudgedRow) => boolean): AffectedTask[];
/** What one {@link AuthObserver.observe} call needs from the host. */
export interface ObserveInput {
    readonly version: string;
    /** The canonical inputs the version hashed (recorded with a new version). */
    readonly inputs: () => unknown;
    readonly cause: string;
    readonly rows: () => readonly JudgedRow[];
    readonly judge: (caller: string, target: string, ingress: 'wire' | 'local', auth: TaskAuthorization, taskId?: string) => Admission;
}
/**
 * The persisted observer. One instance per host; every entry point is
 * total and never throws (an unwritable home degrades to memory-only).
 */
export declare class AuthObserver {
    private readonly path;
    private readonly now;
    private versions;
    private affected;
    /**
     * The last report per task ({@link reportKey}), so a task still affected
     * the same way is not listed again — on a peer-org recheck poll, nor on a
     * later unrelated version move. A task judged unaffected is forgotten, so
     * a relapse reports again; a task gone from the rows is pruned.
     * Boot-local by design: after a restart the next version change reports
     * afresh.
     */
    private readonly reported;
    /**
     * The rule of each task's latest passing judgement. Whether a row rests on
     * the peer-card cache is read from here first, the birth record second: a
     * row born remote-ref-samezone that today passes only through `peer-org`
     * is rechecked like one born there (and stops being once a firm rule
     * admits it again).
     */
    private readonly lastRule;
    constructor(path: string, now?: () => number);
    /** The version history, newest first. */
    history(): readonly AuthVersionEntry[];
    /** The affected-task entries, newest first. */
    entries(): readonly AffectedEntry[];
    /**
     * Record the current version when it moved, and re-judge.
     * - Version moved: append it to the history; judge every row born under
     *   another version and every cache-resting row.
     * - Version unchanged: only cache-resting rows are re-judged.
     * - Cause `boot`: cache-resting rows are not judged at all — the peer-card
     *   cache is empty at boot, so every one of them would read as refused.
     *   The first read after boot (`lazy`) rechecks them.
     * Either way a task is reported only when its report differs from the
     * last one for it ({@link reportKey}).
     * @returns the new affected entry, or undefined when nothing was affected.
     */
    observe(input: ObserveInput): AffectedEntry | undefined;
    /** Forget the per-task memory of tasks no longer among the unsettled rows. */
    private prune;
    private restore;
    private persist;
}
