/**
 * superagent: the team's health reminders (docs/design/superagent-reliability.md, R7).
 *
 * The host looks at its health every 15 minutes. A problem that is new raises one decision card (P2: 去处理 or 先忽略
 * 24 小时); the same problem while it lasts raises nothing more, a problem that goes away takes its undecided card back,
 * and a decision holds the reminder off (24 h for 忽略, an hour otherwise). The boot grace period raises nothing.
 * receipt-unsettled is the exception: after one successful delivery, unchanged repeats are only recorded.
 * Each team's host keeps its own reminders. The card carries its problem's key in `reason`, so a restart rebuilds the
 * pairing from the open cards and a problem that went away while the host was down still takes its card back.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/health-reminders
 */
/** One health problem, as health() reports it. */
export interface HealthProblem {
    readonly code: string;
    readonly session?: string;
    readonly name?: string;
    readonly ticketId?: string;
    readonly task?: string;
    readonly detail?: string;
    readonly title?: string;
    readonly reason?: string;
    readonly repo?: string;
    readonly count?: number;
    readonly minutes?: number;
    readonly archiveAt?: string;
}
/** One deduplicated `receipt-unsettled` delivery record (#1022). */
export interface ReceiptUnsettledDedupRow {
    readonly key: string;
    readonly dedupKey: string;
    readonly ticketId: string;
    readonly task: string;
    readonly code: string;
    readonly firstDeliveredAt: number;
    readonly duplicates: number;
    readonly lastSeenAt: number;
}
/** Optional persistence and audit hook for deduplicated `receipt-unsettled` alerts (#1022). */
export interface HealthDedupOptions {
    readonly persist?: {
        readonly load: () => ReadonlyArray<ReceiptUnsettledDedupRow>;
        readonly save: (rows: ReadonlyArray<ReceiptUnsettledDedupRow>) => void;
    };
    readonly onDuplicate?: (row: ReceiptUnsettledDedupRow) => void;
}
/** One persisted decided/observer-acted health reminder hold-off window (#1410). */
export interface HealthHoldRow {
    readonly key: string;
    readonly until: number;
}
/** Optional persistence hook so health reminder holds (e.g. 先忽略 24 小时) survive restarts (#1410). */
export interface HealthHoldOptions {
    readonly persist?: {
        readonly load: () => ReadonlyArray<HealthHoldRow>;
        readonly save: (rows: ReadonlyArray<HealthHoldRow>) => void;
    };
}
/** How often the host looks (reliability R7: 对照上游的每小时,这里 15 分钟). */
export declare const HEALTH_TICK_MS: number;
/** How long a decided hold-off lasts: a day for 先忽略, an hour otherwise. */
export declare const HOLD_IGNORE_MS: number, HOLD_OTHER_MS = 3600000;
/**
 * How long the observer has to act on a health problem before it reaches the owner (workbench-market 18 §八: the same
 * one-hour quiet period as the health check).
 */
export declare const OBSERVER_SILENCE_MS = 3600000;
/**
 * Who sees a health problem first (workbench-market 18 §八, reliability R7a): the team's observer, when it has one whose
 * session is loaded and the problem is not about that observer. `pick` names it, `tell` delivers the notice.
 */
export interface HealthObserver {
    readonly pick: (problem: HealthProblem) => string | undefined;
    readonly tell: (observer: string, text: string) => boolean;
    /**
     * #754 review: where the observer's hour is kept across restarts. Without it a host that restarts more often than
     * once an hour would tell the observer again each time and the owner would never get the card.
     */
    readonly persist?: {
        readonly load: () => ReadonlyArray<{
            key: string;
            observer: string;
            since: number;
        }>;
        readonly save: (rows: ReadonlyArray<{
            key: string;
            observer: string;
            since: number;
        }>) => void;
    };
}
/** The token an observer's request or card carries so the host can see it acted on one problem. */
export declare const healthToken: (key: string) => string;
/** What the observer is told about a problem it sees first. */
export declare const observerNotice: (problem: HealthProblem, key: string) => string;
/** Outbound/review task id of a `receipt-unsettled` problem (#1022). */
export declare const receiptUnsettledTask: (problem: HealthProblem) => string;
/** Content digest of a `receipt-unsettled` alert for deduplication (#1022). */
export declare const receiptUnsettledDigest: (problem: HealthProblem) => string;
/** Deduplication key = (ticketId, outbound task id, alert code, content digest) (#1022). */
export declare const receiptUnsettledDedupKey: (problem: HealthProblem) => string;
/** The problems a reminder card is about, one key each. */
export declare const problemKey: (problem: HealthProblem) => string;
/** Why queued tickets wait, as a person reads it (field report 2026-11-19). */
export declare function queuedText(problem: HealthProblem, name?: (session: string) => string): string;
/** What a problem's card says, in the words the health banner already uses (no internal codes). */
/** The member a problem is about: its seat name or title when the host has one, else the session id. */
/** The longest member name a health problem shows: the banner's `detail` is cut at the same length. */
export declare const NAME_MAX = 120;
/**
 * A member's name as it is shown (follow-up of the #846 review): the name comes from the session's own metadata and was printed
 * as it is. Only the display changes, never the problem's key (that is the session id). An empty result means "no name".
 */
export declare const cleanName: (name: string | undefined) => string | undefined;
export declare const problemText: (problem: HealthProblem) => string;
/**
 * What a team raises and takes back, as its health changes.
 */
export declare class HealthReminders {
    private readonly raise;
    private readonly takeBack;
    private readonly openCards;
    private readonly at;
    private readonly observer?;
    private readonly dedup?;
    private readonly holdStore?;
    private readonly open;
    private readonly held;
    /** Problems the observer was told about and has not acted on yet; kept through `observer.persist` across restarts. */
    private readonly pending;
    /** #1022: delivered `receipt-unsettled` alerts keyed by problemKey, storing their dedupKey + duplicate count. */
    private readonly deliveredDedup;
    private loaded;
    constructor(raise: (question: string, key: string, at: string) => string | undefined, takeBack: (cardId: string) => void, openCards: () => ReadonlyArray<{
        id: string;
        reason?: string;
    }>, at: () => string, observer?: HealthObserver | undefined, dedup?: HealthDedupOptions | undefined, holdStore?: HealthHoldOptions | undefined);
    /** Eagerly load persisted observer/dedup/hold state on host start so upgrade-bootstrapped holds are persisted immediately (#1410). */
    hydrate(): void;
    /** One look: rebuild the pairing from the open cards, take back what went away, raise cards for what is new. */
    /** Read the kept observer hours, dedup rows, and hold-off windows once; a broken store starts empty rather than failing the look. */
    private load;
    /** Keep the observer hours; a failed write leaves them in memory for this run. */
    private save;
    /** Keep the deduplicated `receipt-unsettled` records; a failed write leaves them in memory for this run. */
    private saveDedup;
    /** Keep decided/observer-acted hold-off windows across restarts (#1410); a failed write leaves them in memory for this run. */
    private saveHolds;
    tick(problems: readonly HealthProblem[], now: number): void;
    /** Deduplicated `receipt-unsettled` alert records, for state inspection and tests (#1022). */
    dedupRecords(): ReadonlyArray<ReceiptUnsettledDedupRow>;
    /** Active decided/observer-acted hold-off windows, for persistence and tests (#1410). */
    activeHolds(): ReadonlyArray<HealthHoldRow>;
    /**
     * The observer filed a request or raised a card (R7a): each problem it was told about whose token the text carries is
     * handled, and held off for an hour like a decided card; if it lasts, the observer is told again.
     */
    observerActed(observer: string, text: string, at: number): void;
    /** The problems the observer holds now, for the state and tests. */
    observerHolds(): ReadonlyArray<{
        key: string;
        observer: string;
        since: number;
    }>;
    /** The owner decided a reminder: hold its problem off, a day for 忽略, an hour otherwise; persists across restarts (#1410). */
    decided(cardId: string, chosen: string, at: number, fallbackKey?: string): void;
}
