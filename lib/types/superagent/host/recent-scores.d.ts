/**
 * dsh-prompt-templates#140: the scores a member's own deliveries got flow back to it on its next assignment card.
 * Only the member's own, already-scored deliveries; the newest ${RECENT_SCORE_COUNT}; no team score, no weights.
 */
import type { DeliverableRow } from './deliverables.ts';
export declare const RECENT_SCORE_COUNT = 3;
export declare const RECENT_SCORE_REASON_CAP = 120;
export declare const RECENT_SCORE_SECTION_CAP = 600;
/** The owner's settled reading of the scale, shown with every score so that an honest "not met" report never loses. */
export declare const RECENT_SCORE_POLICY = "\u53E3\u5F84\uFF1A\u4EA4\u4ED8\u6B63\u786E\u3001\u5982\u5B9E\u62A5\u672A\u8FBE\u6807\u7684\u4EF6\u6309 4 \u5206\uFF1B3 \u5206\u53EA\u7ED9\u4EA4\u4ED8\u672C\u8EAB\u6709\u7F3A\u9677\u7684\u4EF6\u3002";
/** Who scored, as far as the ledger can tell. A browser score is not proof that the owner scored it themselves. */
export declare function scorerKind(scoredBy: string | undefined): 'delegate' | 'browser' | 'other';
/** The first `cap` characters of a reason on one line; its opening (e.g. a 「总调度代评…非属主亲评」 prefix) is kept. */
export declare function clipReason(reason: string, cap?: number): string;
/**
 * The note lines for one member: empty when it has no scored delivery, so the card stays byte for byte as before.
 * @param rows - delivery ledger rows (any session; only `session`'s are used).
 * @param session - the member the card goes to.
 * @param idOf - how a delivery is named to the member (the id the owner sees).
 */
export declare function recentScoreNotes(rows: readonly DeliverableRow[], session: string, idOf?: (row: DeliverableRow) => string): string[];
