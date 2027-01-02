import { type UnsettledReceipt } from './receipt-settlement.ts';
import type { Trigger } from '../upstream/dsh-superagent/src/core/index.ts';
export interface ReviewRecord {
    readonly thread: string;
    readonly ticketId: string;
    readonly head: string;
    readonly task: string;
    readonly reviewer: string;
    readonly at: string;
    /** `asking`: recorded before the send, the outcome not yet known; `unknown`: found still asking after a restart. */
    state?: 'asking' | 'unknown';
    /** For an `unknown` request: the ticket has been told (kept on disk, so a second restart neither loses nor repeats it). */
    told?: boolean;
    /** #877: the team identity the task id was recorded under; a retry is refused if it changed. Absent on the session path. */
    sender?: string;
    verdict?: ReviewVerdict;
    /** Verified FAIL events survive the next head replacing the latest review request. */
    deliveryFailures?: Array<{
        task: string;
        head: string;
        at: string;
    }>;
    /** #881 v2 B2: reviewer receipts the network ledger did not settle positively: kept, never a verdict. */
    unsettled?: UnsettledReceipt[];
    /** #1100: the network ledger closed this review request (`archived` or `dead`), remembered past the ledger's archive cap and restarts. */
    ledgerClosed?: 'archived' | 'dead';
}
/**
 * `verified`: one structured line names the requested head in full; `pass` is its PASS. `reference`: no structured line,
 * the text is kept as a reference only. `unverified`: structured lines that disagree, or a commit other than the full head.
 * Only a verified PASS has `pass: true`.
 */
export interface ReviewVerdict {
    readonly pass: boolean;
    readonly checked: 'verified' | 'reference' | 'unverified';
    readonly reason?: string;
    readonly text: string;
    readonly at: string;
}
/** The line a request asks for, with the head filled in. */
export declare const verdictLineFor: (head: string) => string;
/** Read a receipt's verdict about `head`. Exported for tests. */
export declare function readVerdict(text: string, head: string): {
    readonly pass: boolean;
    readonly checked: ReviewVerdict['checked'];
    readonly reason?: string;
};
export interface ReviewRequestsDeps {
    readonly path: string;
    readonly reviewer: () => string | undefined;
    /** With `task` and `sender` (#877): send under that task id from that team identity; without, the session's route. */
    readonly ask: (address: string, text: string, task?: string, sender?: string) => Promise<string | undefined>;
    /** #877: the team identity to send from. When present, each request gets its task id before the send. */
    readonly sender?: () => Promise<string>;
    /** #877: a fresh task id (tests fix it). */
    readonly taskId?: () => string;
    readonly note: (ticketId: string, text: string) => void;
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
}
/** #885 review M10: the host's wiring of the team route (#877): with a task and a sender, the team identity's --task route. */
export declare function reviewRoute(a2a: {
    askReview(address: string, text: string): Promise<string | undefined>;
    askReviewAs(address: string, text: string, task: string, sender: string): Promise<string | undefined>;
    ensureIdentity(): Promise<string>;
}): Pick<ReviewRequestsDeps, 'ask' | 'sender'>;
export declare class ReviewRequests {
    private readonly d;
    /** The latest request per pull request: a new head replaces it, so a late verdict on the old head matches nothing. */
    private records;
    private readonly asking;
    /** Notes found at start, given on the first call after it: the host builds this before the engine that takes notes. */
    private startNotes;
    constructor(d: ReviewRequestsDeps);
    private save;
    list(): readonly ReviewRecord[];
    private flushStartNotes;
    /** An open pull request was read at `head`. A failure of the ask throws, and the next read tries again. */
    opened(thread: string, head: string, url: string, ticketId: string): Promise<void>;
    /** #881 v2 B2: review requests still without a verdict whose reviewer receipts the ledger did not settle positively. */
    unsettledProblems(): Array<{
        readonly thread: string;
        readonly ticketId: string;
        readonly task: string;
        readonly last: UnsettledReceipt;
        readonly ledgerClosed?: 'archived' | 'dead';
    }>;
    /** #1100: remember (or clear) that the network ledger closed this review request, so archive eviction does not bring back `receipt-unsettled`. */
    setLedgerClosed(thread: string, closed: 'archived' | 'dead' | undefined): void;
    /** A mailbox row: the reviewer's receipt on the task of a request that is still the latest is its verdict. */
    received(trigger: Trigger): void;
}
