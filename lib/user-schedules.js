/**
 * Read-only owner projection of host schedules (`GET /__dsh_a2a/user/schedules`).
 * Rebuilds each row strictly from recognized metadata fields — never `prompt`, `deliveryHistory`,
 * `involvedSessionIds`, or `target.create` paths. Rows that cannot be recognized return `undefined`
 * so the route skips them and reports their count in `unread` (omitted when zero).
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-schedules
 */
/** Maximum schedules returned per read; `total` reports the full recognized count. */
export const USER_SCHEDULES_MAX = 200;
const STATUSES = new Set(['active', 'paused', 'ended']);
const KINDS = new Set(['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule']);
const TARGETS = new Set(['session', 'new_once', 'new']);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
/** Convert one host `ScheduleCatalogEntry` to an owner-safe row, or `undefined` when unrecognized. */
export function scheduleRow(raw, lookup) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const r = raw;
    if (!nonEmpty(r.id) || !nonEmpty(r.title) || typeof r.status !== 'string' || !STATUSES.has(r.status))
        return undefined;
    if (typeof r.kind !== 'string' || !KINDS.has(r.kind))
        return undefined;
    if (r.target === null || typeof r.target !== 'object' || Array.isArray(r.target))
        return undefined;
    const t = r.target;
    if (typeof t.kind !== 'string' || !TARGETS.has(t.kind))
        return undefined;
    const target = t.kind;
    const session = target !== 'new' && nonEmpty(t.sessionId) ? t.sessionId : undefined;
    if (target === 'session' && session === undefined)
        return undefined;
    const sessionName = session === undefined ? undefined : lookup.name(session);
    const last = r.lastDelivery !== null && typeof r.lastDelivery === 'object' && !Array.isArray(r.lastDelivery)
        ? r.lastDelivery : undefined;
    const status = r.status;
    return {
        id: r.id,
        title: r.title,
        status,
        ...(r.executionActive === true ? { running: true } : {}),
        kind: r.kind,
        ...(typeof r.everySeconds === 'number' && Number.isFinite(r.everySeconds) ? { everySeconds: r.everySeconds } : {}),
        ...(nonEmpty(r.time) ? { time: r.time } : {}),
        ...(nonEmpty(r.timeZone) ? { timeZone: r.timeZone } : {}),
        ...(Array.isArray(r.weekdays) && r.weekdays.every(n => typeof n === 'number' && Number.isSafeInteger(n)) ? { weekdays: [...r.weekdays] } : {}),
        ...(nonEmpty(r.expression) ? { expression: r.expression } : {}),
        ...(nonEmpty(r.rrule) ? { rrule: r.rrule } : {}),
        ...(status === 'active' && nonEmpty(r.scheduledAt) ? { nextAt: r.scheduledAt } : {}),
        ...(last !== undefined && nonEmpty(last.deliveredAt) ? { lastAt: last.deliveredAt } : {}),
        ...(last !== undefined && nonEmpty(last.scheduledAt) ? { lastDue: last.scheduledAt } : {}),
        ...(nonEmpty(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
        target,
        ...(session !== undefined ? { session } : {}),
        ...(nonEmpty(sessionName) ? { sessionName } : {}),
        ...(session !== undefined && lookup.archived(session) ? { archived: true } : {}),
    };
}
