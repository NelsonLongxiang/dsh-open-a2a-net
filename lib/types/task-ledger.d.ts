/**
 * Persisted async-task ledger (`<dsh-home>/a2a/tasks.json`). The receipt
 * contract makes the target answer a fire-and-forget route with a message
 * starting `[A2A receipt] task <task_id> <outcome summary>`, but the caller
 * had no book to reconcile against — pending tasks were unqueryable and a
 * restart forgot them all. The ledger keeps one record per routed task that
 * is still owed a reply, correlates the receipt by its task id, and persists
 * so a node restart does not orphan the reconciliation.
 *
 * Three-tier book (v0.5.29): the owed book holds only unsettled rows —
 * `pending`, or `dead` once a row sits past {@link TASK_STALE_TTL_MS} (swept
 * lazily on every entry point, never timer-driven — this host restarts too
 * often for in-memory timers). Dead rows exit the owed view and disarm the
 * async nudge via {@link TaskLedger.isPending}, yet still settle on a late
 * receipt. Every settled row leaves the owed book for the bounded archive,
 * so resolution history stops being silently evicted by the {@link TASK_CAP}
 * slice (the evidence-loss defect behind the "the ledger keeps growing"
 * illusion: settlements vanished while debts piled up).
 * @module @nelsonlongxiang/dsh-open-a2a-net/task-ledger
 */
import type { TaskAuthorization } from './task-auth.ts';
import { type CrossHostDelegationInput, type DelegationResult, type LocalDelegationInput, type TaskDelegation } from './task-delegation.ts';
import { type TaskDelivery } from './task-delivery.ts';
import { type DeliveryCapacitySnapshot } from './task-delivery-capacity.ts';
import { type ReminderState } from './reconciliation-state.ts';
import { type ReceiptOutboxRecord } from './receipt-outbox.ts';
import { type ConservationVerdict } from './ledger-conservation.ts';
import type { TaskRecord, ArchivedRecord, Sender, OutboundBirth, TaskLedgerOptions, ReceiptResolvedInfo, SettlementRefusalRecord, SettlementJudge, AbandonResult, CancelledResult, DeliveryVoid, VoidActor, ReceiptReturnRow } from './task-ledger-rows.ts';
export * from './task-ledger-rows.ts';
/**
 * Bounded outbound-task ledger with whole-file persistence. Pure of any
 * routing knowledge: callers {@link track} a task when a route leaves it
 * owed a receipt and feed every inbound/relayed message through
 * {@link resolveFromMessage} for correlation.
 */
export declare class TaskLedger {
    private readonly path;
    /** Owed-book rows, most recently tracked first; settled rows leave here. */
    private tasks;
    /** Settled rows, most recently resolved first; bounded by the archive cap. */
    private archived;
    /** #114 S4: refused / would-be-refused settlements, newest first. */
    private refusals;
    /** #114 S4: every refusal ever noted (monotonic; survives the ring's bound). */
    private refusalsTotal;
    /** #57 probe: lifetime counts of forwarded (CLI direct-forward) rows, persisted; never cut by the archive cap. */
    private forwardCounts;
    /** gh#154: lifetime conservation counters (persisted; never reset by cap trims or restarts) and the durable damage marker — the machinery lives in src/ledger-conservation.ts (R-mod); the ledger's seams delegate. */
    private readonly counters;
    private readonly staleTtlMs;
    private readonly acknowledgedTtlMs;
    private receiptReturns;
    private readonly archiveCap;
    /** Injectable clock (option `now`). */
    private readonly now;
    private readonly warn;
    /** Last successful commit, for rollback when a mutation cannot persist. */
    private committed;
    private deliveries;
    private deliveryRestoreError;
    private dispatchReservations;
    /** #eb6d20df: the owner's voids of orphan deliveries, the audit record (bounded). */
    private deliveryVoids;
    /** Reserve the caller's eventual owed slot before an asynchronous local or remote effect. Never replays a request. */
    reserveDispatch(taskId: string, fingerprint: string): void;
    releaseDispatch(taskId: string): void;
    markConsumed(taskId: string, consumed: boolean): void;
    deliveryFor(taskId: string): TaskDelivery | undefined;
    deliveryByMessage(sessionId: string, messageId: string): TaskDelivery | undefined;
    reserveDelivery(record: TaskDelivery): TaskDelivery;
    /**
     * #713: how full the retained task-delivery correspondence window is, as a detached numeric view. Read-only: no sweep, no
     * prune, no persist. Damaged or unpersisted state reads `unavailable`, never a healthy empty window.
     */
    deliveryCapacityState(): DeliveryCapacitySnapshot;
    private capacityAt;
    updateDelivery(taskId: string, state: TaskDelivery['state']): void;
    private receiptRecords;
    private receiptRestoreError;
    /** Full receipt bytes stay private: model/control row projections expose only the delivery observation. */
    receiptFor(taskId: string): ReceiptOutboxRecord | undefined;
    receipts(): ReceiptOutboxRecord[];
    receiptObservation(taskId: string): {
        receiptRecovery?: {
            state: 'retained' | 'blocked' | 'legacy-unknown' | 'corrupt';
            attempts?: number;
            nextAt?: number;
            code?: string;
        };
    };
    /** The exact answering session reserves the terminal receipt and answer marker in one atomic ledger commit. */
    prepareReceipt(input: ReceiptOutboxRecord): ReceiptOutboxRecord;
    updateReceipt(taskId: string, transportId: string, patch: Pick<ReceiptOutboxRecord, 'phase' | 'attempts' | 'nextAt' | 'code' | 'notifiedAt'> | Partial<Pick<ReceiptOutboxRecord, 'phase' | 'attempts' | 'nextAt' | 'code' | 'notifiedAt'>>): ReceiptOutboxRecord;
    bindReceiptLane(taskId: string, transportId: string, lane: ReceiptOutboxRecord['lane']): void;
    private reminderRecoveryPending;
    private reminders;
    private reminderSessions;
    reminderSessionAt(id: string): number | undefined;
    reminderState(taskId: string): ReminderState | undefined;
    /** Atomic observation update; no task status, answer, or conservation mutation. */
    saveReminders(updates: readonly {
        taskId: string;
        state: ReminderState | undefined;
    }[], session?: {
        id: string;
        at: number | undefined;
    }): void;
    private admittedFailure;
    private admittedFailures;
    noteAdmittedBookkeepingFailure(error: unknown): void;
    orphanDelivery(taskId: string): boolean;
    deliveryBookkeepingState(): {
        orphaned: number;
        failures: number;
        lastError?: {
            at: number;
            code: string;
        };
    };
    private writeFailure;
    /** Diagnostic-only; never implies that a failed mutation committed. No paths or payloads exposed. */
    persistenceState(): {
        ok: boolean;
        lastError?: {
            at: number;
            code: string;
        };
    };
    /**
     * @param path - persistence file (`<dsh-home>/a2a/tasks.json`); empty = no persistence.
     * @param options - TTL/capacity overrides; defaults come from the exported constants.
     */
    constructor(path: string, options?: TaskLedgerOptions);
    /**
     * Every unsettled task (pending + dead-lettered), most recently tracked first.
     * Sweeping runs first, so an overdue pending row reports as dead here.
     * @returns the owed-book records.
     */
    list(): readonly TaskRecord[];
    /**
     * Pure read-only view of unsettled tasks (pending + dead-lettered), most recently tracked first.
     * Unlike {@link list}, never mutates in-memory rows or writes to disk: overdue pending rows are
     * projected as dead in the returned copies using the exact same TTL rules as {@link sweep}.
     * @returns read-only copies of the owed-book records.
     */
    peek(): readonly TaskRecord[];
    /** #275: old forwarded canvas debts cannot be safely upgraded by inventing receiver authority. */
    settlementEnforceBlockers(): string[];
    /**
     * The settled archive, most recently resolved first. Rows land here the
     * moment their receipt correlates and stay until the archive cap evicts
     * the oldest — receipts keep correlating against them, so a repeat or a
     * delayed duplicate refreshes instead of resolving nothing.
     * @returns the archived records.
     */
    archive(): readonly ArchivedRecord[];
    /** An undelivered full result cannot be discarded to admit unrelated work. */
    private pendingDeliveryBirths;
    receiptCapacityAvailable(taskId?: string): boolean;
    /**
     * #eb6d20df: the receipt-protected gate on its own, apart from deliveryCapacity (512): owed receipts plus retained
     * deliveries and reservations must stay under TASK_CAP. What holds each slot is listed (ids, target session, state,
     * times; never content), oldest first, at most `limit` rows; a delivery with no ledger row is marked orphaned.
     */
    receiptCapacityState(limit?: number): {
        cap: number;
        owed: number;
        retained: number;
        available: boolean;
        holders: Array<{
            taskId: string;
            kind: 'owed' | 'delivery' | 'dispatch';
            sessionId?: string;
            state?: string;
            createdAt: number;
            releasesAt?: number;
            orphaned?: true;
        }>;
        truncated: number;
        voids: DeliveryVoid[];
    };
    /**
     * #eb6d20df root cause: the archive keeps ARCHIVE_CAP settled rows while a task delivery is kept 24 h. A settled task
     * pushed out of the archive is not an undelivered result, so its delivery stops counting as a task birth (the mapping
     * itself stays, for de-duplication and withdrawal). Before this, 128 settled tasks in a day refused all new work.
     */
    private releaseSettledDeliveries;
    /**
     * #eb6d20df: the owner voids orphan task deliveries (a mapping claimed or enqueued with no ledger or
     * archive row). Only ids that are orphans now are voided (state failed, so they stop holding the receipt-protected
     * gate); anything else is refused and left as it is. Each void is kept as an audit record.
     */
    voidOrphanDeliveries(taskIds: readonly string[], reason: string, actor: VoidActor): {
        voided: string[];
        refused: Array<{
            taskId: string;
            why: string;
        }>;
    };
    /** #eb6d20df: a refusal that names this gate and its numbers, so nobody reads deliveryCapacity for it. */
    receiptCapacityRefusal(tail: string): string;
    private protectReceiptCapacity;
    /**
     * Remember one outbound task owed a receipt, most-recent first, bounded by
     * {@link TASK_CAP} over the owed book only (settled rows live in the
     * archive, never silently evicted). A task id is caller-born and
     * single-use: a known id in either tier keeps its first record verbatim.
     * @param taskId - the correlation key the receipt echoes.
     * @param team - the team the route addressed.
     * @param peer - the candidate that accepted the delivery ('local' or URL).
     * @param contextId - the delivery's conversation id, kept for follow-up routes (empty omits it).
     */
    /**
     * Fix ② (ghost-debt stop): register one delivered async dispatch whose
     * callback address could not be resolved — the row stays VISIBLE (the
     * ledger is honest) but carries receiptExpected:false, so neither the
     * owed book nor the settleable bucket ever counts it. Reconciliation is
     * via context_id follow-ups (the dispatch reply already says so).
     * Idempotent by task id like {@link track}.
     */
    trackReceiptless(taskId: string, team: string, peer: string, contextId?: string, brief?: string, sender?: Sender, birth?: OutboundBirth): void;
    private noteForwardBirth;
    track(taskId: string, team: string, peer: string, contextId?: string, brief?: string, sender?: Sender, birth?: OutboundBirth): void;
    /**
     * F2' (receipt-settlement): remember one INBOUND delivery owed a receipt —
     * this node is the settlement debtor here: the caller waits for a receipt
     * only this target can produce. Before this row type existed, inbound
     * deliveries were born ledger-less, so the async nudge's isPending gate
     * no-op'd for exactly the deliveries that stall (08-30 evidence: zero
     * ledger records for latched activations). Idempotent by task id like
     * {@link track}.
     * @param taskId - the correlation key the caller's task was born with.
     * @param team - the team the delivery addressed (this node's).
     * @param from - the caller's receipt target (label or callback address).
     * @param contextId - the delivery's conversation id, kept for follow-up routes (empty omits it).
     */
    trackInbound(taskId: string, team: string, from: string, contextId?: string, receiptExpected?: boolean, brief?: string, auth?: TaskAuthorization, deliveredTo?: string, receiverSessionId?: string, consumed?: boolean, delegations?: readonly TaskDelegation[], relayGrantId?: string): void;
    /**
     * superagent p1-mailbox-owes (S33, D-5): the mailbox cap pushed out a row its deposit owed a receipt for. The pending
     * row the per-target cap counts for that deposit (its inbound row from a remote caller, or a same-host caller's local
     * row) goes to the archive as evicted (summary `mailbox-evicted`): the slot is freed and it counts with the other
     * evictions. A remote caller's own debt stays on its host for its idle reminders to chase.
     * @returns whether a pending inbound row of `team` was archived.
     */
    evictInbound(taskId: string, team: string): boolean;
    /** Record an answer only from the current local holder of this row; never settle or change counters. */
    markAnswered(taskId: string, target: string): boolean;
    /**
     * #125 P2a: Explicitly hand off a pending local/inbound canvas task from its current active holder
     * to a current member of the same canvas team. Appends one immutable hop to `row.delegations` and
     * persists atomically; refuses with an explicit code without mutating on any violation.
     */
    delegateTask(taskId: string, input: LocalDelegationInput, canvasMembers: readonly string[]): DelegationResult;
    /**
     * #125 P2b: Explicitly hand off a pending local/inbound canvas task from its current active holder
     * on this host to a current remote member of the same canvas team, pinning the verified receiving
     * host's public key (`toPeerKey`) and process label (`toPeerHost`).
     */
    delegateTaskCrossHost(taskId: string, input: CrossHostDelegationInput, canvasMembers: readonly string[]): DelegationResult;
    /**
     * Revert the most recent delegation hop when the subsequent local or cross-host delivery fails
     * synchronously (never called when delivery acceptance is unknown).
     */
    rollbackDelegation(taskId: string, expectedLength: number): boolean;
    /**
     * v0.5.23 (async-stall): whether a tracked task still owes its receipt.
     * The async nudge consults this — a resolved or dead-lettered task
     * disarms its retry (re-steering a session that could not start a turn
     * past its own stale window is noise, not recovery).
     * @param taskId - the correlation key the receipt echoes.
     * @returns true when the task is tracked pending inside its TTL.
     */
    isPending(taskId: string): boolean;
    /**
     * Caller-side give-up (work-order P1a): clears one owed row into the
     * archive under a `caller-abandoned` outcome so waiters stop occupying the
     * remote budget and the three-tier book stays honest about who ended it.
     * NOT cooperative cancellation — the remote may still be working. A late
     * receipt against an abandoned row lands as orphan metadata
     * ({@link ArchivedRecord.lateReceiptAt}) without rewriting the decision.
     * Idempotent and total per the consumer contract: repeat calls and unknown
     * ids return stable structured outcomes, never throw.
     * @param taskId - the correlation key to abandon.
     * @param reason - optional short cause, folded into the archived summary.
     * @returns `{outcome:'cleared'}` when a pending/dead row was settled now,
     * `'already-terminal'` when the archive already held the task's end,
     * `'unknown'` when neither tier ever saw the id.
     */
    abandon(taskId: string, reason?: string): AbandonResult;
    /**
     * Cooperative cancellation (work-order P1b): ends one owed row like
     * {@link abandon} but marks it `caller-cancelled` so downstream tooling
     * tells "stopped waiting" from "ordered a stop". Implemented standalone
     * (not via a shared endTask core) deliberately: abandon() is already
     * reviewed semantics on this stack — touching it would ripple re-review;
     * the ~20 duplicated lines buy a frozen reviewed surface.
     * Cross-node targets degrade honestly: no reachable lane ⇒ no notify —
     * the route layer reads team/contextId from here for its best-effort
     * steer, which is the documented boundary until origin-auth lands.
     */
    recordWithdrawalResult(taskId: string, result: import('./task-ledger-rows.ts').WithdrawalResult): void;
    cancel(taskId: string, reason?: string): CancelledResult;
    /**
     * Correlate one message against the ledger: a receipt (message starting
     * `[A2A receipt] task <id> …`) settles its task into the archive, keeping
     * the outcome summary; a repeat or late receipt refreshes that archived
     * record with the latest outcome. A dead-lettered row revives through this
     * same path when a revived target finally answers.
     * @param message - the inbound or relayed message text.
     * @param only - gh#141: settle the named row only when it passes this test;
     *   with a test, a row that fails it or is already archived correlates nothing.
     * @returns what the receipt settled, or `undefined` when the message
     *   correlated nothing.
     */
    resolveFromMessage(message: string, judge?: SettlementJudge, only?: (record: TaskRecord) => boolean): ReceiptResolvedInfo | undefined;
    /**
     * F5 (settlement integrity): settle pending rows by CONTENT ECHO — an
     * inbound message that references `task <id>` of a pending row counts as
     * the peer demonstrably responding to that task, even when the formal
     * `[A2A receipt]` envelope never rode the reply (the 08-30 shape: content
     * answered, formality lost). The receipt envelope keeps precedence: this
     * runs only when {@link resolveFromMessage} correlated nothing. Echo-
     * settled rows archive with a marker summary so the audit trail shows
     * they were echoes, not envelopes.
     * @param message - the inbound message text.
     * @returns the task ids this message settled (usually none or one).
     */
    resolveEcho(message: string, judge?: SettlementJudge): string[];
    /**
     * Where a request this host sent stands in the book, read-only: `pending` while it is still owed, `dead` once it was
     * dead-lettered (an overdue pending row counts as dead, as {@link peek} shows it), `archived` once it ended (a receipt,
     * a refusal answer, an echo, an abandon or a cancel). undefined when the book has no outbound row for it.
     */
    outboundStanding(taskId: string): 'pending' | 'dead' | 'archived' | undefined;
    /** #114 S4: the owed row for a task id, if any (read-only; for the settlement gate). */
    find(taskId: string): TaskRecord | undefined;
    /**
     * What this ledger says of a request this host received (owner ruling 2026-11-18: the superagent team reads the receipts
     * it owes from this one book). `owed` / `acknowledged` while the inbound row is open; `settled` only when a receipt (or an
     * echoed answer) ended it; undefined when there is no row, or it ended without the result going out (mailbox eviction,
     * abandon, cancel: #741 review R1), so the caller's own rules decide.
     */
    inboundReceiptState(taskId: string): 'owed' | 'acknowledged' | 'settled' | undefined;
    /** #114 S4: refused / would-be-refused settlements, newest first. */
    settlementRefusals(): readonly SettlementRefusalRecord[];
    /** #57 probe: how many forwarded rows were booked, settled (on/off the settlement chain) or were cancelled/abandoned, ever. */
    forwardTotals(): ForwardCounts;
    /** #114 S4: every refusal ever noted, including those folded or pushed out of the ring. */
    settlementRefusalsTotal(): number;
    /**
     * Record one refused / would-be-refused settlement in the bounded ring
     * (persisted by the caller). A repeat of the same (task, settler, reason)
     * folds into its entry and moves it to the head, so one row's flood cannot
     * push other evidence out.
     */
    private noteRefusal;
    /**
     * Move one settled record to the archive (its head, unless told where), trimming at the cap.
     * gh#154: every arrival and every cap-trimmed row is counted — the trim
     * itself stays exactly as it was, only visible now.
     */
    private recordTerminalDelivery;
    /** Retain return routing facts beyond the audit archive's count limit. */
    private keepReceiptReturns;
    receiptReturn(taskId: string): ReceiptReturnRow | undefined;
    private archiveSettled;
    /**
     * gh#154 conservation verdict — duplicates first, then the count identity
     * (a duplicated row can still make the counts balance; the Harness²
     * assert_identity lesson). The counters module answers the count half.
     */
    conservation(): ConservationVerdict;
    /**
     * gh#86 (chief order direct-4f596524): when the owed book exceeds
     * TASK_CAP, the overflow rows go to the ARCHIVE as evicted - visible
     * for audit, never silently dropped. The review seat's recommendation,
     * chief-endorsed: the silent cap slice lost the oldest pending rows
     * with no trace. L8 criterion: zero silently-dropped.
     */
    private trimOwed;
    /** One row leaves the owed book without an answer, for the archive. */
    private evict;
    /**
     * A row dead for {@link TASK_DEAD_KEEP_MS} leaves the book, so that nobody has to clear it away; one whose kept answer still has to
     * go out stays. Each takes its place by the time it died: whatever ended after that stands before it, and is not pushed out for it.
     */
    private clearLongDead;
    /** How long it is waited for. A row its target acknowledged stays owed for the acknowledged TTL counted from the acknowledgement. */
    private overdueAt;
    private isOverdue;
    /** Lazy dead-letter sweep: overdue pending rows flip status, at most once. */
    private sweep;
    /** Load a persisted snapshot on construction, if present. */
    private restore;
    /** Persist the ledger (no-op when no path was configured). */
    private persist;
    private snapshot;
}
/** #57 probe: lifetime counts of forwarded rows (see TaskLedger.forwardTotals). */
export interface ForwardCounts {
    dispatched: number;
    settled: number;
    settledOnChain: number;
    settledOffChain: number;
    refused: number;
}
export declare const EMPTY_FORWARD_COUNTS: Readonly<ForwardCounts>;
/**
 * Count one archived row: only a forwarded row counts. A receipt settles it, on the chain unless its settler was
 * off-chain (a row with no settledBy predates settlement judgement and counts off-chain); a cancel or abandon is
 * "refused". Echo and eviction are neither.
 */
export declare function countForwarded(counts: ForwardCounts, record: Pick<ArchivedRecord, 'forwarded' | 'endedBy' | 'settledBy'>): ForwardCounts;
/** A persisted block, or zeros when it is absent or malformed (an older tasks.json has none). */
export declare function parseForwardCounts(raw: unknown): ForwardCounts;
