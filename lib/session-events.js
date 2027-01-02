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
const EMPTY_EVENTS = Object.freeze([]);
function hasDirectAccess(session) {
    return session !== undefined
        && typeof session.seq === 'number'
        && Number.isSafeInteger(session.seq)
        && session.seq >= 0
        && typeof session.eventAt === 'function';
}
/** Legacy fallback: full array via `snapshotEvents()` -> `.events` -> empty. */
function sessionEventsArrayFallback(session) {
    if (session === undefined)
        return EMPTY_EVENTS;
    if (typeof session.snapshotEvents === 'function') {
        try {
            const snapshot = session.snapshotEvents();
            if (Array.isArray(snapshot))
                return snapshot;
        }
        catch { /* fall through to legacy .events */ }
    }
    return Array.isArray(session.events) ? session.events : EMPTY_EVENTS;
}
/** O(1) zero-copy event count when `session.seq` is exposed, falling back to `snapshotEvents()` / `.events`. */
export function sessionEventCount(session) {
    if (session === undefined)
        return 0;
    if (typeof session.seq === 'number' && Number.isSafeInteger(session.seq) && session.seq >= 0)
        return session.seq;
    return sessionEventsArrayFallback(session).length;
}
/** O(1) zero-copy single-event read when `session.eventAt` is exposed, falling back to `snapshotEvents()` / `.events`. */
export function sessionEventAt(session, index) {
    if (!Number.isSafeInteger(index) || index < 0)
        return undefined;
    if (typeof session?.eventAt === 'function') {
        try {
            return session.eventAt(index);
        }
        catch { /* fall through */ }
    }
    return sessionEventsArrayFallback(session)[index];
}
/**
 * Zero-copy indexed event view over a host Session.
 * Captures a fixed `length = session.seq` cut at call time and reads elements lazily through `eventAt(i)`,
 * avoiding `session.snapshotEvents()` array copies. Falls back to `snapshotEvents()` / `.events` on legacy hosts.
 */
export function sessionEventsView(session) {
    if (hasDirectAccess(session)) {
        const length = session.seq;
        const eventAt = session.eventAt.bind(session);
        const read = (index) => {
            const normalized = index < 0 ? length + index : index;
            if (!Number.isSafeInteger(normalized) || normalized < 0 || normalized >= length)
                return undefined;
            try {
                return eventAt(normalized);
            }
            catch {
                return undefined;
            }
        };
        return {
            length,
            at: read,
            *[Symbol.iterator]() {
                for (let i = 0; i < length; i += 1)
                    yield read(i);
            },
        };
    }
    return sessionEventsArrayFallback(session);
}
/** Whether somebody stopped its last turn, or no turn began since `rested`, up to when it is known to have rested: it does so until something new is said to it. */
export function stoppedByHand(session, rested = -Infinity) {
    const events = sessionEventsView(session);
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events.at(index);
        if (event?.type !== 'turn/start' && event?.type !== 'turn/end')
            continue;
        return Number(event.time) <= rested || (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted' && event.data.reason.reason?.kind === 'user');
    }
    return false;
}
/** When the turn under way began. Undefined between turns. */
export function turnBegan(session) {
    const events = sessionEventsView(session);
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events.at(index);
        if (event?.type === 'turn/start' || event?.type === 'turn/end')
            return event.type === 'turn/start' && Number.isSafeInteger(event.time) ? event.time : undefined;
    }
    return undefined;
}
/**
 * Strict readability check for callers that must fail closed when a host exposes no readable history
 * (e.g. `ReconciliationInbox.noticeState`). Returns an `IndexedEvents` view or `undefined`.
 */
export function trySessionEventsView(session) {
    if (hasDirectAccess(session))
        return sessionEventsView(session);
    if (session === undefined)
        return undefined;
    if (typeof session.snapshotEvents === 'function') {
        const snapshot = session.snapshotEvents();
        if (Array.isArray(snapshot))
            return snapshot;
    }
    return Array.isArray(session.events) ? session.events : undefined;
}
