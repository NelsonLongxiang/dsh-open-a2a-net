import { type ObserverCardBinding, type ObserverDecision } from './observer-decisions.ts';
import type { CredentialCardBinding } from './tool-dispatch.ts';
export type DecisionLevel = 'P0' | 'P1' | 'P2' | 'P3';
/** How many cards one proposer may have open at once: it acts on its own judgement, and a loop must not bury the owner. */
export declare const OPEN_CARDS_MAX = 10;
/** How long a decided card is kept, and how many at most: the record of what was decided, not an archive. */
export declare const DECIDED_KEEP_MS: number, DECIDED_KEEP_MAX = 500;
/** #929 / #951 S1b: un-routable pending audience for decision attachments staged before submission commits. */
export declare const DECISION_PENDING_BY = "decision-stage";
export declare function decisionPendingAudience(teamId: string, cardId: string, questionVersion?: string): string;
/** #1265: the option of a router or observer card about a ticket that takes the ticket off its seat, leaving it blocked. */
export declare const UNBIND_OPTION = "\u6458\u7ED1\u5B9A\u4FDD\u6301 blocked";
/** #1265: whether choosing one of this card's options acts on its ticket; only the owner may decide such a card. */
export declare const offersUnbind: (card: Pick<StoredCard, "source" | "options" | "relatedTicketId">) => boolean;
/** #888 D1: what the owner must fill in when choosing one option: words, files, or both, and what to write. */
export interface DecisionInput {
    readonly kind: 'text' | 'file' | 'text+file';
    readonly prompt: string;
}
export declare const INPUT_KINDS: readonly string[];
export declare const INPUT_PROMPT_MAX = 300;
export interface DecisionSpec {
    readonly level: DecisionLevel;
    readonly options: readonly string[];
    readonly recommended: string;
    /** #888 D1: per option, what the owner must fill in to choose it. Absent when no option needs input. */
    readonly inputs?: Readonly<Record<string, DecisionInput>>;
}
/** #888 D1: whether any option needs the owner to fill something in (derived, never stored). */
export declare const needsInput: (card: Pick<DecisionSpec, "inputs">) => boolean;
/** #888 D1: whether the recommended option needs input (derived, never stored); such a card has no one-click approval. */
export declare const recommendedNeedsInput: (card: Pick<DecisionSpec, "inputs" | "recommended">) => boolean;
/** #888 D1: what choosing `option` requires, if anything. */
export declare const inputFor: (card: Pick<DecisionSpec, "inputs">, option: string) => DecisionInput | undefined;
/**
 * #888 D1: read the `inputs` of a card against its options. A missing or empty object means none; anything malformed is a
 * reason to refuse the whole card.
 */
export declare function parseInputs(raw: unknown, options: readonly string[]): {
    ok: true;
    inputs?: Record<string, DecisionInput>;
} | {
    ok: false;
    error: string;
};
/** A file on a card (C8): staged on this host's file channel, granted to the team; `ref` is its "[A2A file] v1 …" line. */
export interface DecisionFile {
    readonly sha256: string;
    readonly size: number;
    readonly name: string;
    readonly ref: string;
}
/** How many files a card, or a decision on it, carries at most (the file channel's per-send limit). */
export declare const DECISION_FILES_MAX = 16;
/** #888 D3: an owner's words on a decision, at most (the same limit as answering a ticket's question). */
export declare const DECISION_NOTE_MAX = 20000;
/** #929 / #951 S1b: an owner's withdrawal reason on a decision card, at most. */
export declare const DECISION_WITHDRAW_REASON_MAX = 500;
export interface StoredCard extends DecisionSpec {
    readonly id: string;
    readonly question: string;
    readonly reason?: string;
    readonly source: 'router' | 'observer' | 'assistant' | 'ticket' | 'health' | 'tool' | 'outbound' | 'staffing' | 'sender' | 'peer-channel' | 'blueprint';
    readonly by: string;
    readonly ticketId?: string;
    /** #1125: optional open ticket a router/observer card relates to (kept separate from `ticketId`, which is exclusively for `source: 'ticket'` question cards). */
    readonly relatedTicketId?: string;
    /** Host-owned target of a #1330 health decision. */
    readonly orphanStop?: {
        readonly ticketId: string;
        readonly assignmentId: string;
        readonly reason: string;
    };
    /** #1125: when a newer card supersedes this card, persisted durably so seats never act on stale cards. */
    readonly supersededBy?: {
        readonly cardId: string;
        readonly at: string;
        readonly by: string;
        readonly reason?: string;
    };
    /** #1125: optional back-pointer naming the card this replacement card superseded. */
    readonly supersedes?: string;
    /** Server-owned immutable payload of an outbound approval, never supplied by the recovery caller. */
    readonly outbound?: {
        readonly ticketId: string;
        readonly address: string;
        readonly text: string;
        readonly team: string;
        readonly title: string;
        readonly files?: readonly DecisionFile[];
    };
    readonly at: string;
    /** Files the proposer put on the card (C8). */
    readonly files?: readonly DecisionFile[];
    readonly observerBinding?: ObserverCardBinding;
    /** #909 §2.3 B2: immutable host-owned canonical capability/tool binding persisted on credential-audit cards (never inside DecisionSpec). */
    readonly credentialBinding?: CredentialCardBinding;
    /** A credential card's record of accesses (see {@link withAccess}), and how many there were. */
    readonly accesses?: readonly CardAccess[];
    readonly accessCount?: number;
    readonly observerDecision?: ObserverDecision;
    readonly ownerDecisionAttempt?: {
        readonly at: string;
        readonly generation: string;
        readonly option?: number;
        readonly kind?: 'decide' | 'withdraw';
        readonly reason?: string;
    };
    /** `by` is absent only on the owner's own decision: `host` is the automatic one (#888 D5), `delegate` (#1248, with its name) one taken by an owner delegate. */
    readonly decided?: {
        readonly at: string;
        readonly text: string;
        readonly triggerId?: string;
        readonly files?: readonly DecisionFile[];
        readonly by?: 'host' | 'observer' | 'delegate';
        readonly delegate?: string;
        readonly orphanStopReason?: string; /** #935 review: the chosen option's position in `options`, recorded when an option was chosen (absent for words only, and on older records). */
        readonly option?: number;
    };
    /** #929 / #951 S1b: this waiting card was withdrawn with an explicit reason (never treated as decided). */
    readonly withdrawn?: CardWithdrawal;
    /** The host closed this card as 「知道了」 on a timeout (owner 2026-11-23): the audit record; it stays when the owner decides again. */
    readonly autoAck?: {
        readonly at: string;
        readonly by: 'host';
        readonly rule: 'credential-ack-timeout';
        readonly minutes: number;
    };
    /**
     * #888 D5: the host took the recommendation on the owner's setting (written before `decided`, which carries the same at).
     * It is not the owner's decision: the owner may decide again, and the same question may be asked again.
     */
    readonly autoApproved?: {
        readonly at: string;
        readonly by: 'host';
        readonly rule: 'auto-approve';
        readonly minutes: number;
        readonly deliveryId: string;
        readonly deliveredAt?: string;
    };
}
/** Who withdrew a card: the owner, or (#1248, with its name) an owner delegate acting for them. */
export type CardWithdrawer = {
    readonly by: 'owner';
} | {
    readonly by: 'delegate';
    readonly delegate: string;
};
export type CardWithdrawal = (CardWithdrawer | {
    readonly by: 'host';
}) & {
    readonly at: string;
    readonly reason: string; /** The ticket question generation (attention id) that was withdrawn; absent on older records and outbound cards. */
    readonly questionVersion?: string;
};
export declare const withdrawerOf: (delegate: string | undefined) => CardWithdrawer;
/** One access a summary card stands for. */
export interface CardAccess {
    readonly at: string;
    readonly tool: string;
    readonly kinds: readonly string[];
    readonly preview: string;
    /** #1474: the call id of the `run_code` program this access was made inside, when it was counted with that program's card. */
    readonly root?: string;
}
/** How long an access kept on a summary card may wait to be written, so a burst of them is one write. */
export declare const ACCESS_WRITE_MS = 1000;
/** How many of the accesses it stands for a summary card keeps, the newest. */
export declare const ACCESSES_KEPT = 50;
/** The proposer name of the card that stands for a session's accesses while its credential cards are at the limit. */
export declare const CREDENTIAL_FULL_BY = "credential-full:";
export declare const isCredentialSummary: (card: Pick<StoredCard, "source" | "by">) => boolean;
/** The decision text of a credential-access card the host closed on its timeout. */
export declare const AUTO_ACK_TEXT = "\u51B3\u5B9A\uFF1A\u77E5\u9053\u4E86\uFF08\u8D85\u65F6\u81EA\u52A8\uFF09";
/**
 * The host closed this card as「知道了」on the timeout and that is still its decision: the autoAck record stays when the
 * owner decides again, so a later owner decision, even in the same millisecond, is the owner's (#938 review B1).
 */
export declare function hostAcknowledged(card: StoredCard): boolean;
/** #888 D5: the decided text of a card the host took on the owner's setting (its first line stays 决定：<option>). */
export declare const autoApprovedText: (option: string) => string;
/** #888 D5: whether a card's decision is still the host's automatic one (not the owner's own). */
export declare const autoDecided: (card: StoredCard) => boolean;
/** Whether a level may be approved with one click. Absent a level the card is treated as P1, which may not. */
export declare const oneClick: (level: DecisionLevel) => boolean;
/**
 * Read a card's options, recommendation and level.
 * @param raw - `{ options, recommended, level? }`.
 * @returns the card's spec, or what is wrong with it.
 */
export declare function parseDecision(raw: {
    options?: unknown;
    recommended?: unknown;
    level?: unknown;
    inputs?: unknown;
}): DecisionSpec | string;
/** #923: an option's stable id on its card: its position, o1..o6 (a card's options never change once it is raised). */
export declare const optionId: (index: number) => string;
/**
 * #923: the option a decider means: the option's exact text first, then its id (`o2`), then its 1-based number (`2`).
 * @param options - the card's options.
 * @param value - what the decider sent.
 * @returns the option's text, or undefined when it names none.
 */
export declare function resolveOption(options: readonly string[], value: unknown): string | undefined;
/** #923: what a listing adds to a card so a decider can name an option by id: the ids, and the recommendation's. */
export declare function optionIds(card: {
    readonly options?: readonly string[];
    readonly recommended?: string;
}): {
    optionIds: string[];
    recommendedId?: string;
};
/** The stable id of a member's question on a ticket: a new question is a new card. */
export declare const ticketCardId: (ticketId: string, question: string) => string;
/** The owner's files on a decision (C8): `[A2A file] v1 …` reference lines, at most DECISION_FILES_MAX. */
export declare function decisionFiles(files: unknown): {
    ok: true;
    files: DecisionFile[];
} | {
    ok: false;
    code: string;
    error: string;
};
export declare class DecisionBook {
    private readonly path;
    private readonly ticketOpen;
    private readonly now;
    private cards;
    private readonly observerStorageReadable;
    /**
     * @param path - the file the cards live in.
     * @param ticketOpen - whether a ticket is still open: a member's card waits only as long as its ticket.
     * @param now - the clock, in milliseconds.
     * @param observerArmed - whether the team's saved policy already requires a decision book.
     */
    constructor(path: string, ticketOpen?: (ticketId: string) => boolean, now?: () => number, observerArmed?: boolean);
    private get observerMarker();
    get observerStorageReady(): boolean;
    /** Establish a durable empty book on first enable. Keep the marker across disable and re-enable. */
    initializeObserverHistory(): void;
    /**
     * Drop what no longer matters: a decided card past {@link DECIDED_KEEP_MS} or beyond the newest {@link DECIDED_KEEP_MAX},
     * and a member's undecided card whose ticket has ended. A card still waiting for the owner is never dropped.
     * @returns how many cards were dropped.
     */
    /** T8: told after a card is raised, decided or withdrawn (the host pushes the router's and observer's to the market). */
    onChange?: (event: 'created' | 'decided' | 'dropped', card: StoredCard) => void;
    private changed;
    prune(): number;
    /** Accesses kept on a card that are not on disk yet. Cleared only by a write that happened. */
    private unwritten;
    private writeTimer;
    private writeFailures;
    private writeFailed;
    private closed;
    /** Write what is waiting to be written, now. */
    flush(): void;
    /** The host starts again after {@link close}: what is waiting is tried again. */
    resume(): void;
    /** The host stops: write what is waiting, and try no more after it, whether or not that write happens. */
    close(): void;
    /** Try the waiting write later; after a failure, less often, down to once a minute. */
    private saveSoon;
    private save;
    get(id: string): StoredCard | undefined;
    /** Recovery reads the actual retained decision, never a stale process copy or a host note. */
    retainedForRecovery(id: string): StoredCard | undefined;
    /** A file on a card, put there by its proposer or with the owner's decision: what the owner may download (C8). */
    fileOf(id: string, sha256: string): DecisionFile | undefined;
    open(): StoredCard[];
    /** #1125 S2: read-only copy of all retained decision cards (open, decided, withdrawn, superseded) for team search. */
    list(): readonly StoredCard[];
    /** Cards the host closed on a timeout since \`sinceMs\` that the owner has not decided since (they may still decide). */
    autoAcked(sinceMs: number): StoredCard[];
    /** #888 D5: cards the host took automatically since `sinceMs` that the owner has not decided since (they may still decide). */
    autoApprovedSince(sinceMs: number): StoredCard[];
    /** #888 D5: how many cards the host took automatically since `sinceMs` (the hourly cap). */
    autoApprovedCount(sinceMs: number): number;
    /** #888 D5: cards whose automatic decision is recorded but not yet decided or not yet told to the proposer (restart). */
    autoUnfinished(): StoredCard[];
    /** #888 D5 step 1: record the automatic decision (durable) before the card is decided. */
    autoApproveRecord(id: string, at: string, minutes: number, deliveryId: string): boolean;
    /** #888 D5 step 2: decide it with the recommendation, at the recorded time. */
    autoApproveDecide(id: string): boolean;
    /** #888 D5 step 3: the proposer was told. */
    autoApproveDelivered(id: string, at: string): void;
    /** Close an undecided card as 「知道了」 on a timeout, with the audit record (who, which rule, when, after how long). */
    autoAcknowledge(id: string, at: string, minutes: number): boolean;
    /**
     * Keeps one more access on an open summary card; `reason` rewrites the card's words for the new count. The write waits
     * up to {@link ACCESS_WRITE_MS} (or goes with the next one); `failed` hears a write that did not happen.
     */
    recordAccess(id: string, access: CardAccess, reason: (count: number) => string, failed?: (error: unknown) => void): boolean;
    /**
     * #1296: fold one more access into an already-decided card (a credential card decided「知道了」keeps tallying the same
     * key). The words callback reads the old reason plus the tally, and the card carries the repeat count and the last time;
     * the new count is returned, 0 when the card is gone (the caller then raises a fresh one). With `failed`, the write waits
     * like {@link recordAccess}'s, so a burst of repeats is one write, and `failed` hears a write that did not happen (#1474).
     */
    noteRepeat(id: string, access: CardAccess, words: (old: {
        reason?: string;
        count: number;
        lastAt: string;
    }) => string, failed?: (error: unknown) => void): number;
    /**
     * #1474: keep a call a program dispatched on the program's card, decided or not: the access is kept with the others (see
     * {@link withAccess}) and `words` rewrites the card's words to show it. The card's tally of repeats is left as it is.
     * False, with nothing kept, when the card is gone or `words` has no room for the call. A call the words already show
     * (they come back unchanged) adds no access, so the card's accesses that carry a root are the calls it lists. The write waits like
     * {@link recordAccess}'s, so a program's burst of calls is one write; `failed` hears a write that did not happen.
     */
    noteInside(id: string, access: CardAccess, words: (reason: string | undefined) => string | undefined, failed?: (error: unknown) => void): boolean;
    /** The newest decided card of one proposer, if any (a declined tool request is not raised again for a while). */
    lastDecided(source: StoredCard['source'], by: string): StoredCard | undefined;
    orphanStopCards(): StoredCard[];
    /** A card of the router's or an observer's own. An identical open question returns the existing card. */
    propose(input: {
        source: 'router' | 'observer' | 'assistant' | 'health' | 'tool' | 'outbound' | 'staffing' | 'sender' | 'peer-channel' | 'blueprint';
        by: string;
        question: string;
        reason?: string;
        spec: DecisionSpec;
        at: string;
        files?: readonly DecisionFile[];
        outbound?: StoredCard['outbound'];
        observerTarget?: ObserverCardBinding['target'];
        credentialBinding?: CredentialCardBinding;
        supersedes?: string;
        relatedTicketId?: string;
        orphanStop?: StoredCard['orphanStop'];
    }): {
        ok: true;
        id: string;
        reused?: true;
        superseded?: string;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** The card of a member's question on a ticket. */
    forTicket(input: {
        ticketId: string;
        by: string;
        question: string;
        spec: DecisionSpec;
        at: string;
        files?: readonly DecisionFile[];
        questionVersion?: string;
        newQuestion?: boolean;
        archivePreviousWithdrawn?: CardWithdrawal & {
            readonly questionVersion: string;
        };
    }): void;
    private replaceCards;
    /** One append-only validation intent per delegated attempt; final effects stay in the decision book.
     * Written before commit. Refused attempts survive card pruning; no card text or reason is copied.
     */
    auditObserverAttempt(card: StoredCard | undefined, input: {
        id: string;
        session: string;
        role: string;
        at: string;
        generation: unknown;
        option: unknown;
        reason: unknown;
        verdict: string;
    }): void;
    observerHistory(): StoredCard[];
    reserveOwnerDecision(card: StoredCard, at: string, option?: number, kind?: 'decide' | 'withdraw', reason?: string): boolean;
    /** #929 / #951 S1b: release a withdraw-only owner reservation when the ticket update fails before committing. */
    releaseOwnerWithdrawReservation(id: string, generation: string): boolean;
    commitObserverDecision(card: StoredCard, decision: ObserverDecision): boolean;
    updateObserverDecision(card: StoredCard, decision: ObserverDecision): boolean;
    /** Take an undecided card back (reliability R7: a problem that went away recalls its reminder). */
    withdraw(id: string): void;
    /** #929 / #951 S1b: the owner withdraws a waiting card with an explicit reason; persists state `withdrawn` and notifies listeners as `dropped`. */
    ownerWithdraw(id: string, withdrawn: NonNullable<StoredCard['withdrawn']>, fallback?: Omit<StoredCard, 'decided' | 'withdrawn'>): void;
    /** Record what was decided; a question that had no card gets one, so it cannot be answered twice. */
    decide(id: string, decided: NonNullable<StoredCard['decided']>, fallback?: Omit<StoredCard, 'decided'>): void;
}
