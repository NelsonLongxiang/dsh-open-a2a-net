/** #351 reminder observations only: never a task lifecycle or acknowledgement. */
export const REMINDER_SCAN_MS = 60_000;
export const REMINDER_MIN_MS = 120_000;
export const REMINDER_LONG_MS = 2 * 60 * 60_000;
export const REMINDER_WARNING_MS = 30 * 60_000;
const integer = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export function parseReminder(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const r = raw;
    if (r.version !== 1 || typeof r.targetId !== 'string' || r.targetId.length < 1 || r.targetId.length > 256 || !integer(r.attempts) || !integer(r.deliveredCount) || r.deliveredCount > r.attempts || !integer(r.lastAttemptAt) || !integer(r.nextAt) || typeof r.requestId !== 'string' || r.requestId.length > 256 || !['reserved', 'delivered', 'failed', 'unknown'].includes(String(r.lastResult)))
        return undefined;
    if (r.diagnostic !== undefined && r.diagnostic !== 'metadata-reset')
        return undefined;
    for (const key of ['lastDeliveredAt', 'noticeAttemptedAt', 'notifiedAt', 'escalationAt', 'deliveryNoticeAt'])
        if (r[key] !== undefined && !integer(r[key]))
            return undefined;
    return { version: 1, targetId: r.targetId, attempts: r.attempts, deliveredCount: r.deliveredCount, lastAttemptAt: r.lastAttemptAt, nextAt: r.nextAt, requestId: r.requestId, lastResult: r.lastResult, ...(r.lastDeliveredAt !== undefined ? { lastDeliveredAt: r.lastDeliveredAt } : {}), ...(r.noticeAttemptedAt !== undefined ? { noticeAttemptedAt: r.noticeAttemptedAt } : {}), ...(r.notifiedAt !== undefined ? { notifiedAt: r.notifiedAt } : {}), ...(r.escalationAt !== undefined ? { escalationAt: r.escalationAt } : {}), ...(r.deliveryNoticeAt !== undefined ? { deliveryNoticeAt: r.deliveryNoticeAt } : {}), ...(typeof r.deliveryNoticeId === 'string' && r.deliveryNoticeId.length > 0 && r.deliveryNoticeId.length <= 256 ? { deliveryNoticeId: r.deliveryNoticeId } : {}), ...(r.diagnostic === 'metadata-reset' ? { diagnostic: 'metadata-reset' } : {}) };
}
export function nextReminderDelay(attempts) {
    return attempts === 1 ? REMINDER_MIN_MS : attempts === 2 ? 10 * 60_000 : REMINDER_LONG_MS;
}
export function reminderView(state, now = Date.now()) {
    if (!state)
        return {};
    return { reminderAttempts: state.attempts, reminderDelivered: state.deliveredCount, reminderLastAt: state.lastAttemptAt, reminderNextAt: state.nextAt, reminderResult: state.lastResult, ...(state.diagnostic ? { reminderDiagnostic: state.diagnostic } : {}), repeatedlyUnreconciled: state.attempts >= 3 && now >= (state.escalationAt ?? state.lastAttemptAt + REMINDER_WARNING_MS) };
}
