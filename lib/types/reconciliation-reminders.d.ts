import type { TaskLedger, TaskRecord } from './task-ledger.ts';
import { type ReconciliationScope } from './reconciliation-inbox.ts';
export interface ReminderAgent {
    id: unknown;
    status: string;
}
export interface ReminderDeps {
    ledger: TaskLedger;
    agents: () => readonly ReminderAgent[];
    resolve: (row: TaskRecord) => ReminderAgent | undefined;
    sender: (row: TaskRecord) => ReminderAgent | undefined;
    /** Whether it rests because somebody stopped it: neither a reminder nor a nudge sets it going again. */
    rests?: (id: string) => boolean;
    /** Read/invalidate the host-owned pending summary; false means the shared slot is occupied. */
    available: (agent: ReminderAgent) => boolean;
    followup: (agent: ReminderAgent, text: string, scope: ReconciliationScope) => boolean | void;
    /**
     * #709 review R2: a blocked summary's message id, and where it stands in the host (queued, taken, or gone untaken).
     * Without them a spent notice stays spent (the earlier behaviour).
     */
    noticeId?: (agent: ReminderAgent, scope: ReconciliationScope) => string;
    noticeState?: (agent: ReminderAgent, messageId: string) => 'queued' | 'taken' | 'gone';
    /**
     * Redeliver an unconsumed task's original text to its idle receiver, once (src/task-bodies.ts; market request
     * 2026-11-14). True when it went out; the host sends it as the original sender's content, never as this host's.
     */
    redeliver?: (agent: ReminderAgent, row: TaskRecord) => boolean;
    now?: () => number;
    warn: (code: string) => void;
}
/** #990: upper bound on per-session reminder cooldown maps after expired entries are swept. */
export declare const REMINDER_TRACK_CAP = 512;
export declare class ReconciliationReminders {
    private readonly d;
    private stopped;
    private active;
    private failedUntil;
    private nudgeAt;
    private trackOverflowWarned;
    readonly diagnostics: {
        lastCheckedAt: number;
        unresolved: number;
        blockedSessions: number;
        inboxUnavailable: number;
        answeredReceiptDebt: number;
        lastError?: {
            at: number;
            code: string;
        };
    };
    constructor(d: ReminderDeps);
    stop(): void;
    /** Shared session gate with the existing unread nudge; no budget/consumption changes. */
    nudgeAllowed(id: string): boolean;
    noteNudge(id: string): void;
    /** #990: read-only sizes of per-session throttle maps (diagnostics and memory-bound regressions). */
    inMemoryCacheSizes(): {
        readonly failedUntil: number;
        readonly nudgeAt: number;
    };
    private pruneTrackers;
    private now;
    private idle;
    private throttled;
    scan(): void;
    private report;
    private remind;
    /** A receipt on its first way out is not blocked. One whose attempt failed carries a code, and so does one gone or damaged. */
    private onItsWay;
    /** Once per answered debt, not an order to redo work, invent a receipt, rejoin, or retry a broken route. */
    private deliveryNotice;
    /**
     * #709 review R2: a spent blocked notice is offered again only when the host shows its summary gone without ever being
     * taken into the session (removed as stale while unread). Queued, taken, unknown id or an unreadable host: stays spent.
     */
    private untaken;
    private notify;
}
