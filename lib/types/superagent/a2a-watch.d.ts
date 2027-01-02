import type { Commands, Health, OutboundMessage, SchemaLike, SourceContext, SourceHost, SourceKind, TicketView, Trigger } from './source-types.ts';
export declare const KIND = "a2a";
/** The program superagent's Commands runs; the deployment puts the a2a-net CLI on PATH with this identity's home. */
export declare const PROGRAM = "a2a-net";
/**
 * D4 as revised by S36: a host-verified origin, this host's own process, or a CLI identity deposited on this host makes an
 * actor — and only together with a link (LINK_RULES below).
 */
export declare const TRUSTED_PROOFS: ReadonlySet<string>;
/**
 * The host admission rules that are an operator's link (S36; p3 design Q1): a canvas both share, a pinned remote ref, or a
 * CLI identity deposited through this host's control route, or a session of a host the operator linked asking a superagent
 * team (superagent-intake, owner ruling 2026-11-14). roster-shared (records from before roster teams were removed) is not one — members joined a roster themselves.
 */
export declare const LINK_RULES: ReadonlySet<string>;
/** S27 L1: task ids this Source sends start with this; a row carrying one is never taken in (filtered as loop). */
export declare const LOOP_PREFIX = "a2a-";
export declare const HEALTH: {
    readonly read: "a2a";
    readonly deposit: "a2a-deposit";
    readonly reply: "a2a-reply";
};
/** Source-scoped KV records (superagent keys are plain strings). */
export declare const KV: {
    readonly cursor: "a2a-cursor";
    readonly renewedAt: "a2a-renewed-at";
    readonly rows: "a2a-rows";
    readonly pages: "a2a-pages";
    readonly healthLog: "a2a-health-log";
    readonly heartbeat: "a2a-heartbeat";
    readonly answered: "a2a-answered";
    readonly sendFailed: "a2a-send-failed";
};
/**
 * Records kept for the shadow acceptance (D1, D2): the newest ROW_RECORD_CAP row outcomes, PAGE_RECORD_CAP page headers
 * (one per read) and HEALTH_RECORD_CAP health errors. Older ones roll off; none ever holds message text.
 */
export declare const ROW_RECORD_CAP = 1000;
export declare const PAGE_RECORD_CAP = 1000;
export declare const HEALTH_RECORD_CAP = 200;
/** Plan P (v5.1 A15): one heartbeat page per hour at most, carrying the rounds and the row records since the previous one. */
export declare const HEARTBEAT_MS = 3600000;
/** P3-8: the reply bookkeeping is bounded; both maps drop entries older than KV_TTL_DAYS and keep the newest CAP. */
export declare const ANSWERED_RECORD_CAP = 2000;
export declare const SEND_FAILED_RECORD_CAP = 1000;
export declare const KV_TTL_DAYS = 7;
/** S25 O5: a message still unsent this long after its first failure is gone. */
export declare const GONE_AFTER_MS: number;
/** The host's admission vocabulary (src/cli-deposit.ts MAIL_ADMISSIONS): a row record keeps an admission only from this set. */
export declare const ADMISSION_VALUES: ReadonlySet<string>;
/** #881 v2 B2: the ledger verdicts a receipt row may carry (cli-deposit MAIL_SETTLEMENTS; a test pins the two together). */
export declare const SETTLEMENT_VALUES: ReadonlySet<string>;
/**
 * #881 v2 B2: how long a read waits at a receipt row whose verdict is still pending (its settlement runs just after it is
 * stored, or on the 1-second recovery scan) before taking it as it is: pending, which no reader accepts as an answer.
 */
export declare const RECEIPT_VERDICT_HOLD_MS: number;
/** Where one mailbox row went, as the shadow acceptance reads it (A5). */
export type RowOutcome = 'stored' | 'duplicate' | 'filtered:unverified' | 'filtered:unlinked' | 'filtered:loop' | 'filtered:receipt' | 'duplicateCopy' | 'unreadable';
/**
 * One row's record: the row's identifying metadata and its outcome, never the text. proof, receipt_for and dup are the
 * mailbox's own fields, so the acceptance can take the rows as the whole set and reconcile the Triggers against them.
 */
export interface RowRecord {
    epoch: string;
    seq: number | null;
    task_id: string | null;
    from: string | null;
    outcome: RowOutcome;
    at: string;
    proof: string | null;
    receipt_for: string | null;
    dup: string | null;
    admission: string | null;
}
/**
 * One read's page header as the host printed it (A7 checks the Source against it). Plan P: a read is recorded when it
 * brought rows or its header reports a loss, and once an hour as a heartbeat that counts the rounds and the row records
 * since the previous heartbeat (v5.1 A15), so an idle Source no longer fills the record with empty reads.
 */
export interface PageRecord {
    at: string;
    after: string;
    next: string;
    epoch: string;
    lost: number | null;
    epochChanged: boolean;
    cursorAhead: boolean;
    heartbeat?: true;
    rounds?: number;
    rows?: number;
}
/** One health error's record: the entry and its state/code/values, never the free-text detail. */
export interface HealthRecord {
    at: string;
    entry: string;
    state: Health['state'];
    code?: string;
    values?: Record<string, string>;
}
/**
 * Append rows by their stable key epoch:seq (a replay records nothing twice), keeping the newest ROW_RECORD_CAP. Every
 * appended record also counts toward the next heartbeat, in the same write, so an interrupted round leaves the counts true.
 */
export declare function recordRows(ctx: SourceContext, rows: readonly RowRecord[]): number;
/**
 * Count one finished round and write the heartbeat page when one is due: `force` (the first round after a start), no
 * heartbeat yet, or HEARTBEAT_MS since the last one. The page carries the counts since the previous heartbeat, this round included.
 */
export declare function noteRound(ctx: SourceContext, page: Omit<PageRecord, 'heartbeat' | 'rounds' | 'rows'>, force: boolean): boolean;
/** Keep one read's page header, newest PAGE_RECORD_CAP. */
export declare function recordPage(ctx: SourceContext, page: PageRecord): void;
/** Report a health error and keep its record (A7: every loss round leaves a record, whatever the current value says). */
export declare function reportError(ctx: SourceContext, entry: string, h: Health, now?: () => Date): void;
export interface A2aConfig extends Record<string, unknown> {
    /** observe records and never replies (the shadow run); reply answers callers (p3). Anything else is refused. */
    mode: 'observe' | 'reply';
    pollSeconds: number;
    renewMinutes: number;
}
export declare const configSchema: SchemaLike<A2aConfig>;
type Allowed = {
    id: string;
    name?: string;
}[];
/**
 * The a2a Policy part. A2A callers are agents (D7), so superagent admits them only through the Source's bot list
 * (policy.ts machineGate): `bots` is the owner's list of callers whose requests may become inferred candidates — on top of
 * the host link the scope already requires (p3 design v1.2). `allowed` stays for the form; a2a never sends human Triggers.
 */
export declare const policySchema: SchemaLike<Record<string, unknown> & {
    allowed: Allowed;
    bots: Allowed;
}>;
/** Where one mailbox row went: a Trigger (whose scope then decides), a duplicate copy, or unreadable. */
export type Translation = {
    kind: 'trigger';
    trigger: Trigger;
} | {
    kind: 'duplicateCopy';
} | {
    kind: 'unreadable';
};
/**
 * Translate one mailbox row. The id is key('a2a', from, task_id): a task id is unique only inside the host's idempotency
 * window, so the caller is part of it. Rows without a task id (an older host) are unreadable, never guessed; a
 * `dup: 'sync-answered'` row is a copy of a reply the caller already got and makes no second Trigger.
 */
export declare function translate(row: unknown, epoch: string): Translation;
/**
 * Receiving scope from the stored meta alone (p3 design P3-3), first failure wins and everything fails closed: an untrusted
 * proof (unverified), no operator link (unlinked — a row from a host before p1-mail-admission has no admission and lands
 * here), one of this Source's own task ids (loop, S27 L1), a receipt. Only then the mailbox row.
 */
export declare function scope(input: {
    meta: Record<string, unknown>;
}): {
    listened: true;
    observed: boolean;
    row?: string;
} | {
    listened: false;
    reason: string;
};
/** The page `a2a-net inbox --after` prints. */
interface MailPage {
    epoch: string;
    next: string;
    mail: unknown[];
    lost: number | null;
    epochChanged: boolean;
    cursorAhead?: true;
}
/** A loss the read must surface (S2): never hidden, always with its numbers. */
export declare function lossHealth(page: Pick<MailPage, 'lost' | 'epochChanged' | 'cursorAhead'>, after: string, at: string): Health | undefined;
/** One read. `loss` is the health error this round reported, so the loop does not cover it with a ready in the same round. */
export interface RoundSummary {
    read: number;
    triggers: number;
    duplicateCopies: number;
    unreadable: number;
    next: string;
    loss?: Health;
}
/**
 * Read the mailbox after the stored cursor, take in each row, then move the cursor. An interrupted round leaves the cursor
 * where it was; the stable Trigger ids make the replay a duplicate, never a second Trigger.
 */
export declare function pollMailbox(ctx: SourceContext, signal: AbortSignal, now?: () => Date, firstRound?: boolean): Promise<RoundSummary>;
/** #881 v2 B2: the seq of a receipt row to wait at — its verdict still pending and younger than the hold — else undefined. */
export declare function pendingReceiptSeq(row: unknown, nowMs: number): number | undefined;
/** Re-publish the deposit when `renewMinutes` passed since the last success; returns whether it published. */
export declare function renewDeposit(ctx: SourceContext, config: A2aConfig, signal: AbortSignal, now?: () => number): Promise<boolean>;
/** The receipt outcome a sender may claim (a2a-net SENDER_OUTCOMES). */
export type ReceiptOutcome = 'completed' | 'failed' | 'rejected' | 'abandoned';
/**
 * P3-6 (S26; Q2: closed is abandoned): how the ticket behind a message ended, as the receipt says it. A ticket that has not
 * ended yet (a result sent on a ready report) is completed — the delivery is what the caller's receipt answers.
 */
export declare function receiptOutcome(ticket: TicketView | undefined): ReceiptOutcome;
/** --exit-class codes (P3-7): 4 the class is gone, 5 the task already carries a different receipt. */
export declare const EXIT_GONE = 4;
export declare const EXIT_RECEIPT_CONFLICT = 5;
/** The reply channel accepts an address that names a real caller and its task (not the in-process "unknown"). */
export declare function replyAllowed(address: Record<string, string>, config: Pick<A2aConfig, 'mode'>): boolean;
/** How the host wants one message sent. */
export interface SendOptions {
    /** Never take the task's formal receipt with this message: send it as a follow-up, and leave the receipt for later. */
    readonly holdReceipt?: boolean;
    /** The outcome the receipt states, when the host knows it better than a ticket can (a request the team did not take). */
    readonly outcome?: ReceiptOutcome;
    /** market N1c: the seat that took the work up, carried on the formal receipt as `--by`. */
    readonly by?: ReceiptSeat;
    /** superagent-split S4: a split request's parts, carried on its formal receipt as `--tickets`. */
    readonly tickets?: readonly unknown[];
    readonly artifacts?: readonly {
        kind: string;
        id: string;
        title?: string;
    }[];
    /** Resolve only immediately before a new formal result receipt, never for attention/held/follow-up messages. */
    readonly resultArtifacts?: () => readonly {
        kind: string;
        id: string;
        title?: string;
    }[];
    /** market N1d: the answers a ticket's question offers and the recommended one, carried as `--options` / `--default`. */
    readonly choices?: {
        readonly options: readonly string[];
        readonly recommended?: string;
    };
}
/** The receipt switches that carry a question's answers (an answer with `|` cannot ride the switch and is left out). */
export declare const choiceArgs: (choices: SendOptions["choices"]) => string[];
/** market N1c: who took the work up (a seat id, its name), as a receipt's `by`. */
export interface ReceiptSeat {
    readonly seat: string;
    readonly seatId?: string;
    readonly name?: string;
    readonly role?: 'router' | 'member' | 'observer';
}
/** The receipt switches that carry a seat. */
export declare const seatArgs: (by: ReceiptSeat | undefined) => string[];
/**
 * market N2c: the question id an attention receipt rides (`attention-<task>-<id>`), cut from the ticket's attention id;
 * undefined when the task id leaves no room under the 80-character task id, and then the question goes the older way.
 */
export declare function questionIdFor(task: string, attentionId: string): string | undefined;
export declare function sendReply(ctx: SourceContext, commands: Commands, message: OutboundMessage, now?: () => Date, options?: SendOptions): Promise<'sent' | 'gone'>;
/**
 * The kind. Its Channel needs the kind's own SourceContext (KV records, tickets), which superagent hands out only for a
 * registered kind, so the plugin entry builds it with a getter it fills right after registering (P3-6).
 */
export declare function createA2aKind(context: () => SourceContext | undefined, now?: () => Date): SourceKind<A2aConfig>;
/** The kind without a running context (its Channel can only make the Outbox retry); the plugin entry builds its own. */
export declare const a2aKind: SourceKind<A2aConfig>;
/** The polling loop: waits for setup (observe mode reads while setup is pending), follows the switch, renews the deposit, reads, and reports health. */
export declare function watch(ctx: SourceContext, signal: AbortSignal, now?: () => Date): Promise<void>;
/** The cordis surface the plugin entry uses (superagent injects its host as `orchestrator`). */
export interface PluginContext {
    effect(run: () => (() => void) | (() => Promise<void>), label?: string): void;
    readonly orchestrator: SourceHost;
}
export declare const name = "dsh-superagent-a2a";
export declare const inject: string[];
export declare function apply(ctx: PluginContext): void;
export {};
