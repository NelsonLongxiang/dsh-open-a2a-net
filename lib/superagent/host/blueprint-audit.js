const cleanInline = (raw, max) => (raw ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
/**
 * Format the B7 ruleset history label (`drafted`) and full commit note (`note`) for a staffing blueprint.
 * - Bound delegate request + valid `pass` review for the exact blueprint hash ->
 *   `由组队顾问蓝图 <id> 起草（需求 <threadId>，经 <reviewer> 评审），主人批准于 <at>`
 * - Bound delegate request without a matching `pass` review ->
 *   `由组队顾问蓝图 <id> 起草（需求 <threadId>），主人确认于 <at>`
 * - Local builder session or non-builder staffing change -> existing wording unchanged.
 */
export function formatRulesetHistoryNote(entry, at, attribution) {
    if (entry.by.session === undefined) {
        const drafted = `编制变更 ${entry.id}（${entry.source}）`;
        return { drafted, note: `${drafted}，主人确认于 ${at}` };
    }
    const threadId = cleanInline(attribution?.threadId, 64);
    const reviewer = cleanInline(attribution?.reviewer, 48);
    if (threadId !== '' && reviewer !== '') {
        const drafted = `由组队顾问蓝图 ${entry.id} 起草（需求 ${threadId}，经 ${reviewer} 评审）`;
        return { drafted, note: `${drafted}，主人批准于 ${at}` };
    }
    if (threadId !== '') {
        const drafted = `由组队顾问蓝图 ${entry.id} 起草（需求 ${threadId}）`;
        return { drafted, note: `${drafted}，主人确认于 ${at}` };
    }
    const drafted = `由组队顾问蓝图 ${entry.id} 起草`;
    return { drafted, note: `${drafted}，主人确认于 ${at}` };
}
/**
 * Project a persisted `CardRecord` onto the read-only `view=blueprint` `p0Card` payload.
 * Preserves `{ card, state }` and adds terminal/reconciliation fields so `uncertain` rows after a host crash/restart
 * can be reconciled remotely without ever triggering an automatic retry.
 */
export function formatBlueprintCardState(row) {
    const note = cleanInline(row.note, 300);
    return {
        card: row.card,
        state: row.state,
        ...(typeof row.at === 'string' && row.at !== '' ? { at: row.at } : {}),
        ...(typeof row.claimedAt === 'string' && row.claimedAt !== '' ? { claimedAt: row.claimedAt } : {}),
        ...(typeof row.finishedAt === 'string' && row.finishedAt !== '' ? { finishedAt: row.finishedAt } : {}),
        ...(note !== '' ? { note } : {}),
        needsReconciliation: row.state === 'uncertain',
    };
}
