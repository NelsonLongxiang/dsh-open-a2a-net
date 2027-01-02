import { type RecoveryProposal, type RecoveryBinding } from '../../request-recovery.ts';
import { type UnsettledReceipt } from './receipt-settlement.ts';
import type { ResultCredential } from './outbound-results.ts';
import type { Trigger } from '../upstream/dsh-superagent/src/core/index.ts';
import type { DecisionFile } from './decisions.ts';
/** Another team's address: a session handle `<zone>/<id8>` or a canvas team `<zone>/canvas/<name>`, either with `@<fp8>`. */
export declare const OUTBOUND_ADDRESS: RegExp;
/** The text that leaves, at most; and how many requests a ticket may have waiting or in flight (O2). */
export declare const OUTBOUND_TEXT_MAX = 4000, OUTBOUND_PER_TICKET = 3;
export declare const OUTBOUND_APPROVE = "\u6279\u51C6\uFF1A\u4EE5\u56E2\u961F\u540D\u4E49\u53D1\u51FA", OUTBOUND_DECLINE = "\u62D2\u7EDD";
export interface OutboundRecord {
    readonly card: string;
    readonly ticketId: string;
    readonly address: string;
    readonly text: string;
    /** #952: files staged for the card; granted to the target only when the card is approved. */
    readonly files?: readonly DecisionFile[];
    readonly by: string;
    readonly at: string;
    state: 'waiting' | 'sending' | 'unknown' | 'sent' | 'failed' | 'refused' | 'declined' | 'answered';
    /** Immutable original approval envelope and every transport attempt, never cleared by recovery. */
    approval?: {
        readonly at: string;
        readonly team: string;
        readonly message: string;
    };
    attempts?: OutboundAttempt[];
    /** Separate continuation; original legacy task/state/error remain unchanged. */
    narrowRecovery?: NarrowRecoveryRecord;
    task?: string;
    error?: string;
    /** The final answer; `key` is the receipt trigger id it came from (stable result key). */
    answer?: {
        readonly text: string;
        readonly at: string;
        readonly key?: string;
    };
    /** The ticket note for `answer` has been written (set only after the note is in the ticket). */
    noted?: true;
    /** The note could not be written because the ticket had ended: an anomaly, never reopened and never resent. */
    noteBlocked?: 'ticket-ended';
    /** #881 v2 B2: receipts the network ledger did not settle positively (refused, settled by another, pending, none): kept, never answers. */
    unsettled?: UnsettledReceipt[];
    /** #1100: the network ledger closed this request (`archived` or `dead`), remembered past the ledger's archive cap and restarts. */
    ledgerClosed?: 'archived' | 'dead';
}
/** What writing one ticket note came to. */
export type NoteResult = 'written' | 'ended' | 'failed';
/**
 * Write a note to a ticket at most once: the same text already among its notes counts as written. An ended ticket is not
 * written to; a missing ticket or a write that throws is a failure, kept for a retry.
 */
export declare function writeTicketNoteOnce(ticket: {
    readonly ended?: unknown;
    readonly inputs: ReadonlyArray<{
        readonly kind: string;
        readonly text?: string;
    }>;
} | undefined, text: string, write: (text: string) => void): NoteResult;
/** The note an answered request leaves on its ticket; the same for a first write and every retry. */
export declare const outboundAnswerNote: (record: Pick<OutboundRecord, "address" | "task" | "answer">) => string;
/** An answered request whose note is still owed, or whose ticket had ended (a health problem). */
export interface OutboundNoteProblem {
    readonly kind: 'pending' | 'ticket-ended';
    readonly ticketId: string;
    readonly card: string;
    readonly task: string;
    readonly at: string;
}
export interface NarrowRecoveryRecord {
    proposal: RecoveryProposal;
    phase: 'prepared' | 'dispatching' | 'accepted' | 'unknown' | 'answered';
    answer?: {
        text: string;
        at: string;
        triggerId: string;
    };
    noted?: true;
    digest: string;
}
export declare function narrowRecoveryDigest(r: Omit<NarrowRecoveryRecord, 'digest'>): string;
export interface OutboundAttempt {
    readonly task: string;
    readonly sender: string;
    readonly at: string;
    /** No transport is allowed before a dispatching checkpoint is persisted. */
    readonly phase?: 'preparing' | 'dispatching';
    delivery: 'unknown' | 'not-sent' | 'accepted';
    error?: string;
}
export type OutboundApproval = {
    readonly ok: true;
    readonly at: string;
    readonly team: string;
    readonly message: string;
} | {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
};
export interface OutboundRecovery {
    readonly ok: boolean;
    readonly state?: OutboundRecord['state'];
    readonly task?: string;
    readonly code?: string;
    readonly error?: string;
}
export interface OutboundAsk {
    readonly ticket_id?: unknown;
    readonly address?: unknown;
    readonly text?: unknown;
    readonly why?: unknown;
    readonly files?: unknown;
}
/** The approved message: the text, then one reference line per attached file (#952). */
export declare const withFileRefs: (message: string, files: readonly DecisionFile[] | undefined) => string;
/** The card lines naming each attached file by name, size and sha256 (#952). */
export declare const fileCardLines: (files: readonly DecisionFile[]) => string;
export interface OutboundDeps {
    readonly path: string;
    /** Send from the team's A2A identity; the task id, or undefined when the address is not reachable or not admitted. */
    readonly ask: (address: string, text: string, task?: string, sender?: string) => Promise<string | undefined>;
    /** Current source identity, obtained before persisting a transport attempt. */
    readonly sender?: (create?: boolean) => Promise<string>;
    /** Current retained original approval and open/source-enabled ticket, checked on every recovery. */
    readonly approval?: (record: Readonly<OutboundRecord>) => OutboundApproval;
    /** A local host query tied to this attempt sender, task and exact approved wire payload. Missing means unknown. */
    readonly query?: (record: Readonly<OutboundRecord>, attempt: Readonly<OutboundAttempt>) => Promise<{
        readonly delivery: OutboundAttempt['delivery'];
    }>;
    readonly narrowReceipt?: (binding: RecoveryBinding, caller: string, message: string) => boolean;
    readonly narrowNote?: (ticketId: string, text: string) => boolean;
    /** Idempotent ticket note for answers (see writeTicketNoteOnce); without it, `note` is used and a throw counts as failed. */
    /** #952: grant the held files to the address when the card is approved; a refusal means nothing is sent. */
    readonly grantFiles?: (record: Readonly<OutboundRecord>) => {
        readonly ok: true;
    } | {
        readonly ok: false;
        readonly error: string;
    };
    /** #952: revoke the held files (and, when asked, the target's grants) when the card is declined or fails. */
    readonly revokeFiles?: (record: Readonly<OutboundRecord>) => void;
    readonly noteOnce?: (ticketId: string, text: string) => NoteResult;
    readonly note: (ticketId: string, text: string) => void;
    /** #881 v2: record a verified final result (never throws; its failure never touches settlement, notes or retries). */
    readonly result?: (credential: ResultCredential) => void;
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
    readonly now: () => string;
}
/** What the host knows about the asker and the team, for O1's checks. */
export interface OutboundContext {
    readonly role: 'router' | 'member' | 'observer' | undefined;
    readonly ticket: {
        readonly open: boolean;
        readonly holder?: string | undefined;
        readonly title: string;
    } | undefined;
    readonly a2aOn: boolean;
    /** The team's own address and its sessions' handles: never a target. */
    readonly own: readonly string[];
}
/** The team's own addresses (O1): its canvas address and its sessions' handles. */
export declare function ownAddresses(handleOf: ((id: string) => string) | undefined, canvas: string | undefined, sessions: ReadonlyArray<string | undefined>): string[];
/**
 * Whether an approver may decide this card (O3): named by the owner, a member or observer now, the card an outbound one
 * it did not raise, and a reason given.
 * @returns the reason to record, or the refusal.
 */
export declare function approverCheck(input: {
    readonly approvers: readonly string[];
    readonly role: string | undefined;
    readonly card: {
        readonly source: string;
        readonly by: string;
    } | undefined;
    readonly session: string;
    readonly reason: unknown;
}): {
    ok: true;
    reason: string;
} | {
    ok: false;
    code: string;
    error: string;
};
export declare class OutboundRequests {
    private readonly d;
    private records;
    /** Approved cards being sent right now, by address: the owner's (or an approver's) decision is the scope for that send. */
    private readonly sending;
    private readonly busy;
    constructor(d: OutboundDeps);
    private save;
    /** Serialize short disk transactions across instances; an orphaned lock fails closed for maintenance. */
    private put;
    list(): readonly OutboundRecord[];
    recoveryRecords(): readonly OutboundRecord[];
    /**
     * Owner ruling 2026-11-12: an approved card authorizes the sender scope for its exact address, while that approved
     * text is being sent — and for nothing else, at no other time. The target as a scope check names it (a canvas team
     * without its `@<fp8>`, a member handle with or without it).
     */
    authorizes(target: string): boolean;
    /**
     * Check a request (O1, O2) and shape its card, or say why not.
     * @returns the card's question and reason, or a refusal.
     */
    check(session: string, ask: OutboundAsk, ctx: OutboundContext): {
        ok: true;
        ticketId: string;
        address: string;
        text: string;
        title: string;
        question: string;
        reason?: string;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** A card was raised for a checked request. */
    waiting(card: string, ticketId: string, address: string, text: string, by: string, files?: readonly DecisionFile[]): void;
    /**
     * The card was decided (O4): on approval, send the approved text under a header naming the team and the ticket.
     * @returns the task id when it went out.
     */
    decided(card: string, approved: boolean, team: string, titleOf: (ticketId: string) => string | undefined): Promise<string | undefined>;
    /** Owner-only face calls this with the task it displayed. Reconcile alone never sends. */
    recover(card: string, expectedTask: string, retry: boolean): Promise<OutboundRecovery>;
    private sendAttempt;
    /** CAS all original same-request records before continuation; legacy results stay unchanged. */
    bindNarrowRecovery(records: readonly OutboundRecord[], proposal: RecoveryProposal): void;
    narrowPhase(records: readonly OutboundRecord[], phase: 'dispatching' | 'accepted' | 'unknown'): void;
    private putRecovery;
    /** Keep an authenticated result once for the original ticket; ACK/progress do not complete business. */
    private receivedNarrow;
    /** Called by the existing team pass. A note checkpoint failure retries the same idempotent original-ticket note. */
    flushNarrowNotes(): void;
    private writeNote;
    /**
     * A mailbox row: the other team's formal receipt on a sent request's task (O5). An acknowledgement, a progress step or an
     * attention carrying a question keeps the request open (the same rule as the task ledger's holdsRow), so the final
     * result still matches. Only a final receipt answers it: the answer is stored first, then its note is written (see
     * flushOutboundNotes), so a restart or a failed note leaves the note owed, never lost.
     */
    received(trigger: Trigger): void;
    /**
     * Write every owed answer note, once each. Called on each answer and by the team pass, so a note that failed, or was
     * lost to a restart between storing the answer and writing it, is written later. `noted` is stored only after the note
     * is in the ticket; the note writer skips a note already there, so a note written before a crash is not written twice.
     * An ended ticket is marked, not reopened, and the original request is never sent again.
     */
    flushOutboundNotes(): void;
    /** #881 v2 B2: requests still waiting for an answer whose receipts so far the ledger did not settle positively. */
    unsettledProblems(): Array<{
        readonly ticketId: string;
        readonly card: string;
        readonly task: string;
        readonly last: UnsettledReceipt;
        readonly ledgerClosed?: 'archived' | 'dead';
    }>;
    /** #1100: remember (or clear) that the network ledger closed this request, so archive eviction does not bring back `receipt-unsettled`. */
    setLedgerClosed(card: string, closed: 'archived' | 'dead' | undefined): void;
    /** Answers still owed a note, and answers that arrived for an ended ticket (both health problems). */
    noteProblems(): OutboundNoteProblem[];
}
