import { JsonRepositories } from './store.ts';
import { A2aSource } from './a2a-source.ts';
import type { ReceiptSeat } from '../a2a-watch.ts';
/** How long an ended ticket's request waits for the router's own result before the host sends the ending receipt. */
export declare const END_RECEIPT_GRACE_MS: number;
export declare const COMPLETED_WITHOUT_TICKET = "completedWithoutTicket";
/**
 * Tickets that ended longer ago than this get no ending receipt (the requester's acknowledged row is gone by then). Only a
 * fallback since 2026-11-18: when the task ledger has the request's row, the row decides (owner ruling, one book).
 */
export declare const END_RECEIPT_HORIZON_MS: number;
/**
 * What this host's task ledger says of an A2A request the team identity received (owner ruling 2026-11-18: the receipts the
 * team owes are read from the one ledger, not a second book). `owed`: no receipt yet; `acknowledged`: acknowledged, the
 * outcome still owed; `settled`: its formal receipt went out; undefined: the ledger has no row for it (then the in-process
 * memory and {@link END_RECEIPT_HORIZON_MS} decide, as before).
 */
export type LedgerOwed = 'owed' | 'acknowledged' | 'settled' | undefined;
/**
 * A message the team could not judge (its Eval ended `unavailable` and nothing queued it again) waits this long before
 * its sender is told, so the owner can still ask for a fresh judgement first (once told, the sender has the outcome).
 */
export declare const UNAVAILABLE_RECEIPT_GRACE_MS: number;
/** Hard per-set cap for in-process receipt deduplication sets so long-running hosts never grow them without bound (#990). */
export declare const RECEIPT_CACHE_CAP = 4096;
export interface A2aReceiptsDeps {
    readonly store: JsonRepositories;
    readonly a2a: A2aSource;
    /** Whether the team's A2A Source is on: nothing is receipted while it is off. */
    readonly a2aOn: () => boolean;
    readonly now: () => string;
    /** market N1c: the seat an acknowledgement names as the one that took the ticket up. */
    readonly seatOf?: (ticketId: string) => ReceiptSeat | undefined;
    /** superagent-split: a part's parent (a part gets no acknowledgement and no ending receipt of its own). */
    readonly parentOf?: (ticketId: string) => string | undefined;
    /** superagent-split S4: a split parent's parts and its outcome, for its ending receipt. */
    readonly splitView?: (ticketId: string) => {
        tickets: readonly unknown[];
        outcome?: 'completed' | 'failed';
    } | undefined;
    /**
     * Design M12: a message refused only because its sender is not on the bot list may wait on the owner's `sender` card.
     * `hold` while it waits (the sender is told so once), `taken` once the owner took it (the engine judges it again),
     * `declined` when the owner said no; `listed`, `busy` or `full` when it gets no card for that reason (it is refused,
     * saying which); undefined when it is not held (it is refused as before).
     */
    readonly senderHold?: (triggerId: string) => 'hold' | 'taken' | 'declined' | 'listed' | 'busy' | 'full' | undefined;
    /** The task ledger's state of a request the team identity received; see {@link LedgerOwed}. */
    readonly ledger?: (task: string) => LedgerOwed;
    /** Optional FIFO cap for in-process deduplication sets (#990; defaults to {@link RECEIPT_CACHE_CAP}). */
    readonly cacheCap?: number;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
}
export declare class A2aReceipts {
    private readonly d;
    private readonly cacheCap;
    constructor(d: A2aReceiptsDeps);
    /** One pass of each receipt kind, as the host's pass makes it. */
    tick(): void;
    /** Requester acknowledgements in flight, and the tasks acknowledged (or never acknowledgeable) in this process. */
    private acknowledging;
    private readonly ackSettled;
    private endReceipting;
    private readonly endReceipted;
    private outcomeReceipting;
    private readonly outcomeReceipted;
    private markAckSettled;
    private markEndReceipted;
    private markOutcomeReceipted;
    /** Current sizes of the bounded in-process receipt deduplication sets (#990). */
    cacheSizes(): {
        readonly ackSettled: number;
        readonly endReceipted: number;
        readonly outcomeReceipted: number;
    };
    /** The ledger's word on a task (undefined: it has no row, the in-process rules apply). */
    private ledgerOf;
    /** Whether the ledger already holds an acknowledgement or the formal receipt for a task. */
    private acknowledgedInLedger;
    /** Zero-clone pre-check for whether an ended ticket still has any target needing an ending receipt (#990). */
    private endedTicketNeedsCheck;
    /** Zero-clone pre-check for whether a decision trigger may still require an outcome or hold acknowledgement (#990). */
    private triggerNeedsOutcomeCheck;
    /**
     * superagent v4 (requester acknowledgement): the A2A request a live ticket was accepted from gets one `acknowledged`
     * receipt, so the requester's owed row waits for the result without counting against its host's queue or expiring at
     * 24 hours. A person's request already gets the engine's acknowledgement reply; an agent's gets none upstream, and its
     * first reply is its formal receipt, so this is the transport's own acknowledgement. One at a time; a failure is tried
     * again on a later pass; a request that can never be acknowledged is not tried again in this process.
     */
    /** Zero-clone pre-check for whether an open ticket still has any target needing an acknowledgement (#1164). */
    private openTicketNeedsAck;
    acknowledgeRequests(): void;
    /**
     * Acceptance run 3: the A2A request a ticket was accepted from gets its one formal receipt even when nobody sends the
     * ticket's result to it — upstream allows no result for a stopped or closed ticket, and the router may not relay one. A
     * ticket that ended with its request still unanswered gets the host's ending receipt (the outcome as a2a-watch maps it,
     * with the latest report's summary): at once when stopped or closed, else after {@link END_RECEIPT_GRACE_MS} so the
     * router's own result goes first. Without it an acknowledged request stays owed for 7 days. One at a time; a failure is
     * tried again on a later pass.
     */
    receiptEndedRequests(): void;
    /** The agents' A2A messages that reached a ticket's member as follow-ups (delivered, and not handed back). */
    private followUpsOf;
    /**
     * Every A2A message to the team address gets a formal outcome, not only the ones that start a ticket (the ops team's
     * ledger: each dead letter was a message the team did not take, and nobody told its sender). A message delivered into
     * a ticket as a follow-up is acknowledged, and gets its outcome when the ticket ends; one the team decided not to take
     * (observe mode, a sender not on the list, a stop an agent may not give, the router's ignore) gets a `rejected` receipt
     * with the reason. A ticket's own request keeps its acknowledgement and result receipts. A split's part request is the
     * host's copy of a request, not a message to the team address: it gets no outcome and raises no sender card (#1515,
     * #1518). One at a time per pass; a failure is tried again on a later pass.
     */
    receiptOtherMessages(): void;
    private holdAcking;
    /**
     * Design M12: a message waiting on the owner's `sender` card tells its sender so, once, with an `acknowledged` receipt:
     * its row stays owed (the outcome follows the decision) but leaves the queue count. A failure is tried again later.
     */
    private acknowledgeHolds;
}
