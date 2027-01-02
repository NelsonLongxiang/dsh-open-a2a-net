import { type Answer } from './kept-answer.ts';
import { type ReceiptMailboxCommit } from './receipt-mailbox.ts';
import type { ReceiptDisposition } from './receipt.ts';
import type { AdmissionRule, AuthProof } from './task-auth.ts';
/** Owner ruling ③: the default AND maximum online window. */
export declare const CLI_DEPOSIT_TTL_MS: number;
/**
 * gh#47 tombstone bound: expired deposits stay visible as OFFLINE rows
 * (newest TOMBSTONE_CAP keep their handle/name so team refs never dangle
 * silently) — the owner manages CLI nodes like session nodes.
 */
export declare const CLI_TOMBSTONE_CAP = 16;
/** Owner ruling ①: <agent-name>/<uuid·8B>. The name is [a-z0-9-]{1,32}. */
export declare const CLI_HANDLE_RE: RegExp;
/**
 * superagent-root-team S5: whether `to` is a CLI identity deposited on another host. A team identity's receipt or follow-up
 * to one goes out from the team identity (its CLI), not in-process: the in-process send speaks for this host, and the
 * identity's home host has an operator link for the team identity only (a root team's requester link), not for this host.
 */
export declare const remoteCliTarget: (to: string, depositedHere: (handle: string) => boolean) => boolean;
/** One deposited CLI identity. */
export interface CliDeposit {
    readonly handle: string;
    /** The bare agent-name zone (card.team). */
    readonly name: string;
    /** The CLI's signed card, verbatim wire JSON (served back as-is). */
    readonly cardJson: string;
    readonly depositedAt: number;
    readonly expiresAt: number;
    /** When the identity signed its last publish, by its own clock; absent from an older client. */
    readonly signedAt?: number;
    /** The session it speaks for, by its id on the owner's list, as its last publish said. Told to this host alone: it stands in no card. */
    readonly session?: string;
    /**
     * gh#47 tombstone: set when the deposit expired — the row stays (offline)
     * so the directory/board keeps the member visible and team refs never
     * dangle silently. A re-publish (same handle, same key) un-tombstones.
     */
    expiredAt?: number;
}
/** One mailbox entry for a deposited handle. */
/**
 * #881 v2 B2: the network ledger's verdict on a receipt row. `settled`: this receipt resolved an owed row. `held`: an
 * interim receipt (acknowledgement, progress, attention with a question) marked one. `refused`: the ledger refused its
 * settler. `none`: it settled nothing it may (not owed here, another identity's row, a task another receipt settled).
 * `pending`: stored, not decided yet. Only `settled` and `held` are positive.
 */
export declare const MAIL_SETTLEMENTS: readonly ["settled", "held", "refused", "none", "pending"];
export type MailSettlement = typeof MAIL_SETTLEMENTS[number];
/** A decided verdict, with a short machine reason for the non-positive ones. */
export interface ReceiptSettlement {
    readonly settlement: Exclude<MailSettlement, 'pending'>;
    readonly reason?: string;
}
/**
 * #881 v2 B2: after an original receipt returned into a local CLI mailbox settles, its row gets the verdict (it was stored
 * pending, before the settlement could run). Other lanes have no row here; a failed settlement leaves the row pending for
 * the retry. A storage failure is reported, never thrown: the settlement itself stands. Returns whether it settled.
 */
export declare function markReturnedReceipt(store: Pick<CliDepositStore, 'settleRow'>, record: {
    readonly lane: {
        readonly kind: string;
    };
    readonly target: string;
    readonly transportId: string;
}, settled: {
    readonly ok: boolean;
    readonly settlement: ReceiptSettlement;
}, warn: (message: string) => void): boolean;
export interface CliMail {
    readonly at: number;
    readonly from: string;
    readonly text: string;
    /**
     * gh#113: the entry's place in its handle's mailbox — 1, 2, 3, … in
     * arrival order, never reused, kept across restarts. A reader that keeps
     * the last seq it read sees exactly what is new, and any gap below
     * `oldest_seq` is mail the cap pushed out before it was read.
     */
    readonly seq: number;
    /** gh#113: set when `text` was cut to its cap; `chars` is the original length. */
    readonly truncated?: true;
    readonly chars?: number;
    /**
     * #298: a receipt for a forward this host already answered synchronously — the CLI got the reply on the
     * HTTP answer, so this copy is a duplicate. Kept in full (never dropped); readers may fold it.
     */
    readonly dup?: 'sync-answered';
    /**
     * superagent p1-context-read: the delivery's task and conversation, as the host saw them —
     * `a2a thread <context_id>` reads a conversation back from these. Absent on rows mailed
     * before the field existed, and on deliveries that carried none.
     */
    readonly task_id?: string;
    readonly context_id?: string;
    /** p1-receipt-cmd: a receipt's envelope disposition (result / attention), so a reader branches on a field, never the text. */
    readonly disposition?: ReceiptDisposition;
    /**
     * p1-mail-proof (S18): how the host proved the caller when it took the delivery — the verdict the
     * wire face already writes into the text header, as a field, so a reader never parses the text.
     * The local face is in-process. Absent on rows mailed before the field existed.
     */
    readonly proof?: AuthProof;
    /** p1-mail-proof: the task id this row's receipt answers, when the row is a receipt. */
    readonly receipt_for?: string;
    /**
     * superagent p1-mail-admission: the admission rule the host matched when it took the delivery (task-auth.ts
     * AdmissionRule) — the name only, never its basis, so a reader learns how the caller was let in without the topology.
     */
    readonly admission?: AdmissionRule;
    /** #881 v2 B2: the ledger's verdict on this receipt (see MAIL_SETTLEMENTS); absent on non-receipt rows and older rows. */
    readonly settlement?: MailSettlement;
    readonly settlement_reason?: string;
    /** Kept beside the row for who reads along (`team-talk.ts`), and left out wherever a row is given out: that it came from the workbench of this host, when it was read, and what was answered to it without a receipt. */
    readonly host?: true;
    readonly read_at?: number;
    readonly answer?: Answer;
}
/**
 * p1-mail-admission: the AdmissionRule names a restored row may carry (task-auth.ts); anything else is dropped. Kept
 * literal like MAIL_PROOFS (no runtime import back into task-auth); a unit test pins it to task-auth's full set.
 */
export declare const MAIL_ADMISSIONS: readonly ["scope-off", "host-face", "local-exempt", "roster-shared", "canvas-shared", "remote-ref-samezone", "remote-ref-foreign", "remote-ref-cli", "peer-org", "node-fact", "cli-deposit", "superagent-intake", "request-recovery"];
/** p1-context-read: the task and conversation a mailbox delivery belongs to (empty strings are dropped). */
export interface CliMailThread {
    readonly taskId?: string;
    readonly contextId?: string;
    readonly disposition?: ReceiptDisposition;
    readonly proof?: AuthProof;
    readonly receiptFor?: string;
    readonly admission?: AdmissionRule;
    /** #881 v2 B2: the verdict, when it is known as the row is written (the local face settles first). */
    readonly settlement?: MailSettlement;
    readonly settlementReason?: string;
    readonly host?: true;
}
/** gh#113: one mailbox read — the rows plus what a reader needs to notice loss. */
export interface CliMailbox {
    /** Newest first, as before gh#113. */
    readonly mail: readonly CliMail[];
    /** Changes when the store starts empty (no snapshot, or a corrupt one): seq restarted at 1. */
    readonly epoch: string;
    /** The seq the next delivery will get; `next_seq - 1` is the newest ever written. */
    readonly next_seq: number;
    /** The oldest seq still held, or `next_seq` when the mailbox is empty. */
    readonly oldest_seq: number;
    /** Entries the cap pushed out for this handle, all time. */
    readonly dropped: number;
}
/**
 * superagent p1-mail-admission (M-2): the bytes a CLI identity signs to ask its home host how a caller would be admitted
 * to it. The CLI builds the same array (cli/a2a.mjs); a unit test pins the two together.
 */
export declare const admissionQueryPayload: (handle: string, caller: string, ingress: "local" | "wire", ts: number, task?: string) => string;
/** How far an admission query's timestamp may stray from this host's clock (the OriginClaim window). */
export declare const ADMISSION_QUERY_WINDOW_MS = 300000;
/**
 * Whether an admission query really comes from `handle` itself: signed with the key its LIVE deposit was published
 * with, fresh, over exactly these fields. Anything else is refused — so a holder of the control key cannot ask about
 * another identity's links (global review of the p1-mail-admission design).
 */
export declare function verifyAdmissionQuery(cardJson: string | undefined, q: {
    handle: string;
    caller: string;
    ingress: 'local' | 'wire';
    ts: number;
    sig: string;
    task?: string;
}, now: number): boolean;
/**
 * The bytes a CLI identity signs for `cli-deposit` `inbox`, `revoke` and `publish` actions.
 * The CLI builds the same JSON array (`cli/a2a.mjs`); a unit test pins the two together.
 */
export declare const cliDepositActionPayload: (action: "inbox" | "revoke" | "publish", handle: string, ts: number, afterSeq?: number) => string;
/** What an identity signs beside its publish to say which session it speaks for: a card is public, and whoever has one could say it otherwise. */
export declare const cliSessionPayload: (handle: string, ts: number, session: string) => string;
/**
 * Extract the SPKI public key (base64) for a deposited handle (live or offline tombstone),
 * also supporting partial test doubles that expose only `get()`.
 */
export declare function cliDepositPublicKey(store: Pick<CliDepositStore, 'get'> & {
    readonly heldKey?: (handle: string) => string | undefined;
}, handle: string): string | undefined;
/**
 * Whether a `cli-deposit` `inbox`, `revoke` or `publish` request is signed by `handle`'s deposited key,
 * within `ADMISSION_QUERY_WINDOW_MS`, over the exact action fields.
 */
export declare function verifyCliDepositAction(publicKeySpkiBase64: string | undefined, q: {
    action: 'inbox' | 'revoke' | 'publish';
    handle: string;
    ts: number;
    sig: string;
    afterSeq?: number;
}, now: number): boolean;
/**
 * #57 S1: the bytes a CLI identity signs to run a read-only forward preflight on its home host.
 * Domain-separated from admission/inbox/revoke; the CLI builds the identical array (`cli/a2a.mjs`).
 */
export declare const forwardCheckQueryPayload: (handle: string, team: string, ts: number, audience?: string) => string;
/**
 * Whether a `cli-deposit` `forward-check` query is signed by `handle`'s deposited key (live or offline tombstone),
 * fresh within `ADMISSION_QUERY_WINDOW_MS`, over the exact query fields.
 */
export declare function verifyForwardCheckQuery(publicKeySpkiBase64: string | undefined, q: {
    handle: string;
    team: string;
    ts: number;
    sig: string;
    audience?: string;
}, now: number): boolean;
/**
 * #1492: the bytes a CLI identity signs to read the receipt for one task it sent — one row, read-only, the inbox
 * cursor untouched. Domain-separated from the other CLI forms; the CLI builds the identical array (`cli/a2a.mjs`).
 */
export declare const receiptReadPayload: (handle: string, from: string, taskId: string, contextId: string, ts: number) => string;
/**
 * #1492: whether a receipt read is signed by `handle`'s deposited key (live or offline tombstone), fresh within
 * `ADMISSION_QUERY_WINDOW_MS`, over exactly the sender, task and conversation it names.
 */
export declare function verifyReceiptRead(publicKeySpkiBase64: string | undefined, q: {
    handle: string;
    from: string;
    taskId: string;
    contextId: string;
    ts: number;
    sig: string;
}, now: number): boolean;
export declare const MAILBOX_CAP = 64;
export declare const MAILBOX_TEXT_CAP = 4000;
/** A receipt is kept whole: its outbox and its journal take 16,000 characters, and it arrives under a header. */
export declare const MAILBOX_RECEIPT_CAP = 17000;
/** #990: cap on orphaned `nextSeq` cursors kept after their deposit and mailbox are gone. */
export declare const CLI_NEXT_SEQ_CAP = 256;
export declare class CliDepositStore {
    private readonly path;
    private deposits;
    private mailbox;
    private nextSeq;
    private dropped;
    private truncated;
    private epoch;
    /** gh#113 review: true while the last write failed — the epoch on disk no longer matches memory. */
    private unpersisted;
    private receiptCommits;
    private receiptCommitsCorrupt;
    private now;
    /** >0 while inside batch(): mutations coalesce into one synchronous commit at batch exit. */
    private batchDepth;
    private batchDirty;
    constructor(path: string, options?: {
        now?: () => number;
    });
    /**
     * Run a synchronous sequence of deposit/mail/revoke/sweep mutations with one atomic commit on exit.
     * Single calls outside batch() keep their immediate synchronous commit contract; receipt-journal writes stay immediate.
     */
    batch<T>(fn: () => T): T;
    private requestPersist;
    /**
     * Deposit (or refresh) one CLI card. TTL is clamped to the 4h ruling.
     * @param its - the session the identity speaks for now, and its signature of that; without a good one the deposit names none.
     */
    deposit(cardJson: string, signedAt?: number, its?: {
        readonly session?: unknown;
        readonly sig?: unknown;
    }): {
        ok: true;
        handle: string;
        expiresAt: number;
    } | {
        ok: false;
        error: string;
    };
    /** Whether the identity published after it signed something at `ts`: then that is an old request sent again, and counts no more. */
    publishedSince(handle: string, ts: number): boolean;
    revoke(handle: string): boolean;
    /** Active deposits (sweeping expired ones — ruling ③ auto-deregister). */
    /** LIVE deposits only (tombstones excluded — the control list is the
     *  online roster; offline rows ride directoryRows for the board). */
    list(): readonly CliDeposit[];
    get(handle: string): CliDeposit | undefined;
    /** Operator-established local household identity, including its offline tombstone; never a remote directory claim. */
    heldKey(handle: string): string | undefined;
    /** Card-serve rows: LIVE deposits only (an expired card 404s). */
    cardRows(): Array<{
        team: string;
        name: string;
        description: string;
    }>;
    /**
     * gh#47 directory rows: LIVE + TOMBSTONE (offline) — the board renders
     * offline member cards grayed but PRESENT, so a canvas ref to an expired
     * CLI never dangles silently. Re-publish un-tombstones (same handle).
     */
    directoryRows(): Array<{
        team: string;
        name: string;
        description: string;
        offline: boolean;
        harness?: string;
    }>;
    /** Who is deposited here, also those that are offline, each with the session it speaks for. Only a look: nothing is marked and nothing written. */
    seats(): Array<{
        readonly handle: string;
        readonly name: string;
        readonly harness?: string;
        readonly session?: string;
        readonly offline: boolean;
    }>;
    /**
     * superagent p1-mailbox-owes (S33): the live deposit's signed card declares it owes a receipt for what its mailbox
     * takes (`capabilities.owes === true`). Read from the verified card kept verbatim, so it survives a restart and a
     * re-publish without the flag withdraws it.
     */
    owes(handle: string): boolean;
    /** Add one row to `handle`'s mailbox; returns the rows the cap pushed out by this delivery (oldest last), for their owed books. */
    mail(handle: string, from: string, text: string, dup?: 'sync-answered', thread?: CliMailThread): readonly CliMail[];
    /** Receipt-only mailbox commit: fixed transport id deduplicates and persistence must precede success. */
    mailReceipt(handle: string, from: string, text: string, thread: CliMailThread, dup?: 'sync-answered', commit?: ReceiptMailboxCommit): readonly CliMail[];
    /**
     * #708 R2: journal a receipt already inserted into a SESSION whose local settlement commit failed, so the same
     * recovery scan finishes only that settlement later (never a second insertion). `targetKey` is `session:<id>`.
     */
    /** #708 R2: pending-journal slots held for session receipts being inserted right now (in memory; nothing is inserted across a restart). */
    private sessionReceiptSlots;
    /**
     * #708 R2 (capacity): hold one pending-journal slot for a session receipt BEFORE it is inserted, so a later settlement
     * failure can always be journaled. Undefined when the journal is full of pending records (or corrupt): the caller then
     * refuses before insertion. The returned release is idempotent.
     */
    reserveSessionReceiptSlot(): (() => void) | undefined;
    /** `slot` is the reservation this receipt holds; it is released before the slot is counted, then the record takes it. */
    journalSessionReceipt(commit: ReceiptMailboxCommit, slot?: () => void): void;
    pendingReceiptCommits(): ReceiptMailboxCommit[];
    receiptCommitFor(transportId: string): ReceiptMailboxCommit | undefined;
    /**
     * Finish a journaled receipt; with `settlement`, its mailbox row gets the ledger's verdict in the same write, so a reader
     * never sees a finished phase on a row still marked pending (#881 v2 B2). A session receipt has no row: nothing to mark.
     */
    completeReceiptCommit(transportId: string, phase: 'delivered' | 'refused', settlement?: ReceiptSettlement): void;
    /**
     * #881 v2 B2: mark one receipt row with the ledger's verdict when its settlement runs after the row was stored (the
     * original-receipt return to a local CLI settles only once delivery is confirmed). False when the row is gone.
     */
    settleRow(handle: string, transportId: string, settlement: ReceiptSettlement): boolean;
    /** `handle` has been given these rows of its mailbox. Only the first time counts. */
    markRead(handle: string, read: readonly CliMail[]): void;
    /** Takes a message back out of its mailbox, unless it was read there. */
    takeBack(handle: string, taskId: string): 'recalled' | 'read' | 'gone';
    /** What `handle` answered `to` about a task it holds from there, without a receipt the ledger waited for. The last one counts. */
    answered(handle: string, taskId: string, to: string, text: string): void;
    private mark;
    readMail(handle: string): readonly CliMail[];
    /**
     * #1492: the row in `handle`'s own mailbox that answers task `taskId` (its `receipt_for`) from `from` in conversation
     * `contextId` — the newest result among them, else the newest interim one (an acknowledgement, a progress step or a
     * question, as the ledger's holdsRow counts them), so a late interim row never hides the result. Null when none
     * matches; 'scope' when none matches but the ledger accepted (settled or held) a receipt for the task from another
     * sender or conversation — a row the ledger turned away (anyone may mail one) never makes a refusal, and with
     * `trustVerdicts` false (settlementAuth off, which stores most rows settled without judging them) no row does.
     * A question is told by its canonical transport id `attention-<task>-<qid>`; one sent on another id reads as a
     * result. Reads only: no cursor moves.
     */
    receiptRow(handle: string, taskId: string, from: string, contextId: string, trustVerdicts?: boolean): CliMail | null | 'scope';
    /** gh#113: the mailbox with its seq bounds and loss counter; `afterSeq` keeps only newer rows. */
    readMailbox(handle: string, afterSeq?: number): CliMailbox;
    /** gh#113: fleet-wide loss counters for the state face (the team verifier reads them). */
    mailStats(): {
        dropped: number;
        truncated: number;
    };
    private sweep;
    /** Mark one row expired (tombstone) and persist unless the caller batches the sweep. */
    private markExpired;
    private pruneAndPersist;
    /** #990: whether an unfinished receipt commit still references `handle`'s mailbox. */
    private hasPendingReceiptCommit;
    /** #990: reclaim mailbox and loss counters once a handle leaves `deposits` and has no pending receipt commit. */
    private dropOrphanedHandle;
    /**
     * #990: bound orphaned `nextSeq` entries for handles no longer in `deposits`, `mailbox`, or pending receipt commits.
     * Rotating `epoch` when any orphaned cursor is dropped guarantees a re-deposited handle never reuses seq=1 under the old epoch.
     */
    private pruneOrphanedNextSeq;
    /** Keep at most TOMBSTONE_CAP offline rows — oldest evictions fall off. */
    private pruneTombstones;
    private persist;
    private restore;
}
