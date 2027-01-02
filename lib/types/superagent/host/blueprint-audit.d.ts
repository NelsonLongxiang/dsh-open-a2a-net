/**
 * #903 Slice (4): B7 ruleset history attribution and P0 card terminal/reconciliation view helpers.
 *
 * Pure formatting helpers kept separate from `staffing.ts` and `blueprint-card.ts` so ruleset history lines carry
 * exact delegate request + pass-review provenance (never raw text or credentials) and `GET ?view=blueprint` exposes
 * complete P0 card terminal state (`at`, `claimedAt`, `finishedAt`, `note`, `needsReconciliation`) for `uncertain` recovery.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/blueprint-audit
 */
import type { CardRecord, CardState } from './blueprint-card.ts';
export interface BlueprintHistoryAttribution {
    readonly threadId?: string;
    readonly reviewer?: string;
}
export interface BuilderBlueprintCardState {
    readonly card: string;
    readonly state: CardState;
    readonly at?: string;
    readonly claimedAt?: string;
    readonly finishedAt?: string;
    readonly note?: string;
    readonly needsReconciliation: boolean;
}
/**
 * Format the B7 ruleset history label (`drafted`) and full commit note (`note`) for a staffing blueprint.
 * - Bound delegate request + valid `pass` review for the exact blueprint hash ->
 *   `由组队顾问蓝图 <id> 起草（需求 <threadId>，经 <reviewer> 评审），主人批准于 <at>`
 * - Bound delegate request without a matching `pass` review ->
 *   `由组队顾问蓝图 <id> 起草（需求 <threadId>），主人确认于 <at>`
 * - Local builder session or non-builder staffing change -> existing wording unchanged.
 */
export declare function formatRulesetHistoryNote(entry: {
    readonly id: string;
    readonly source: string;
    readonly by: {
        readonly session?: string;
    };
}, at: string, attribution?: BlueprintHistoryAttribution): {
    readonly drafted: string;
    readonly note: string;
};
/**
 * Project a persisted `CardRecord` onto the read-only `view=blueprint` `p0Card` payload.
 * Preserves `{ card, state }` and adds terminal/reconciliation fields so `uncertain` rows after a host crash/restart
 * can be reconciled remotely without ever triggering an automatic retry.
 */
export declare function formatBlueprintCardState(row: Pick<CardRecord, 'card' | 'state' | 'at' | 'claimedAt' | 'finishedAt' | 'note'>): BuilderBlueprintCardState;
