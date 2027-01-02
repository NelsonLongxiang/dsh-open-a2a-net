/**
 * #967: what an operator who does not have this host's web page in front of them can read about confirmations waiting for
 * the owner's click (`ownerConsentWaiting` on `GET /__dsh_a2a/state`, printed by `a2a-net status`): which proposal, since
 * when, and where it is clicked. Read-only. It carries no proposal text and no content hash, and deciding stays with the
 * browser owner on the consent face.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/consent-waiting
 */
import type { ConsentKind, ConsentRecord } from './consent-gate.ts';
export declare const CONSENT_WAITING_MAX = 20;
/** Where the click is made; the page is the one this host serves (the state's `ownerHost`). */
export declare const CONSENT_WAITING_WHERE = "this host's DSH web page, signed in as its owner: right sidebar, \u56E2\u961F (Team) tab, \u5F85\u4F60\u786E\u8BA4\u6267\u884C (Pending owner confirmations)";
export interface ConsentWaitingItem {
    readonly kind: ConsentKind;
    readonly proposalId: string;
    readonly session: string;
    readonly since: string;
    readonly waitingMs?: number;
}
export interface ConsentWaitingReport {
    /** Every record waiting for a click, also those past the listed ones. */
    readonly count: number;
    /** Oldest first, at most {@link CONSENT_WAITING_MAX}. */
    readonly items: readonly ConsentWaitingItem[];
    readonly where: string;
    /** The saved records could not be read at start, so the list holds only what was proposed since. */
    readonly recordsUnreadable?: true;
}
export declare function consentWaiting(records: readonly ConsentRecord[], nowMs: number, recordsUnreadable: boolean): ConsentWaitingReport;
