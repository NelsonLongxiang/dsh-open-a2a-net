export const CONSENT_WAITING_MAX = 20;
/** Where the click is made; the page is the one this host serves (the state's `ownerHost`). */
export const CONSENT_WAITING_WHERE = "this host's DSH web page, signed in as its owner: right sidebar, 团队 (Team) tab, 待你确认执行 (Pending owner confirmations)";
export function consentWaiting(records, nowMs, recordsUnreadable) {
    // The same set the owner's page lists: pending only.
    const pending = records.filter(r => r.status === 'pending')
        .sort((a, b) => String(a.registeredAt).localeCompare(String(b.registeredAt)));
    return {
        count: pending.length,
        items: pending.slice(0, CONSENT_WAITING_MAX).map((r) => {
            const at = Date.parse(r.registeredAt);
            return {
                kind: r.kind, proposalId: r.proposalId, session: r.session, since: r.registeredAt,
                ...(Number.isFinite(at) ? { waitingMs: Math.max(0, nowMs - at) } : {}),
            };
        }),
        where: CONSENT_WAITING_WHERE,
        ...(recordsUnreadable ? { recordsUnreadable: true } : {}),
    };
}
