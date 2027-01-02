/**
 * #990: zero-copy indexed session event accessors.
 *
 * Host `Session` instances expose O(1) `seq` + `eventAt(i)` alongside the
 * deprecated full-array `snapshotEvents()` (which allocates and caches
 * `Object.freeze([...this.log])` on every append). Preferring `seq` + `eventAt`
 * keeps plugin reads free of full-history snapshot copies while preserving
 * exact fallback compatibility for legacy hosts and minimal test mocks that
 * only expose `snapshotEvents()` or `.events`.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/session-events
 */
/** Minimal indexed sequence contract satisfied natively by `readonly T[]` and zero-copy host views. */
export interface IndexedEvents<T = unknown> extends Iterable<T> {
    readonly length: number;
    at(index: number): T | undefined;
}
/** Dual-API host Session surface: O(1) `seq` + `eventAt`, or legacy `snapshotEvents()` / `.events`. */
export interface SessionEventSource {
    readonly seq?: unknown;
    readonly eventAt?: (seq: number) => unknown;
    readonly snapshotEvents?: () => readonly unknown[];
    readonly events?: readonly unknown[];
}
/** O(1) zero-copy event count when `session.seq` is exposed, falling back to `snapshotEvents()` / `.events`. */
export declare function sessionEventCount(session: SessionEventSource | undefined): number;
/** O(1) zero-copy single-event read when `session.eventAt` is exposed, falling back to `snapshotEvents()` / `.events`. */
export declare function sessionEventAt<T = unknown>(session: SessionEventSource | undefined, index: number): T | undefined;
/**
 * Zero-copy indexed event view over a host Session.
 * Captures a fixed `length = session.seq` cut at call time and reads elements lazily through `eventAt(i)`,
 * avoiding `session.snapshotEvents()` array copies. Falls back to `snapshotEvents()` / `.events` on legacy hosts.
 */
export declare function sessionEventsView<T = unknown>(session: SessionEventSource | undefined): IndexedEvents<T>;
/** Whether somebody stopped its last turn, or no turn began since `rested`, up to when it is known to have rested: it does so until something new is said to it. */
export declare function stoppedByHand(session: SessionEventSource | undefined, rested?: number): boolean;
/** When the turn under way began. Undefined between turns. */
export declare function turnBegan(session: SessionEventSource | undefined): number | undefined;
/**
 * Strict readability check for callers that must fail closed when a host exposes no readable history
 * (e.g. `ReconciliationInbox.noticeState`). Returns an `IndexedEvents` view or `undefined`.
 */
export declare function trySessionEventsView<T = unknown>(session: SessionEventSource | undefined): IndexedEvents<T> | undefined;
