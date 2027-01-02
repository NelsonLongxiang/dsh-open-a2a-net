/** How many unsettled receipts one record keeps (newest last): enough to show, bounded so the file never grows with them. */
export const UNSETTLED_KEEP = 3;
/** The receipt's standing: positive for its kind, or the anomaly to keep. */
export function receiptStanding(trigger, interim) {
    const settlement = trigger.meta.settlement, reason = trigger.meta.settlementReason;
    if (settlement === (interim ? 'held' : 'settled'))
        return { ok: true };
    return { ok: false, unsettled: { key: trigger.id, at: trigger.at, settlement: typeof settlement === 'string' ? settlement : 'absent', ...(typeof reason === 'string' && reason !== '' ? { reason } : {}) } };
}
/** The kept list with one more anomaly: a replay of the same Trigger adds nothing; the oldest falls off past the bound. */
export function keepUnsettled(list, entry) {
    const kept = (list ?? []).filter(e => e.key !== entry.key);
    return [...kept, entry].slice(-UNSETTLED_KEEP);
}
/** One line for the owner: the verdict and its reason. */
export const unsettledText = (u) => u.reason !== undefined ? `${u.settlement}（${u.reason}）` : u.settlement;
