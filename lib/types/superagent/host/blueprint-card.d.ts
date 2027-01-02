import { type BlueprintReviewRecord, type BlueprintValidity, type BuilderRequestThread } from './builder-requests.ts';
import type { StaffingEntry, StaffingExecutor } from './staffing.ts';
export declare const BLUEPRINT_APPROVE = "\u6279\u51C6\u6267\u884C";
export declare const BLUEPRINT_DECLINE = "\u4E0D\u6267\u884C";
/** The ledger keeps this many rows; the oldest finished ones go first. */
export declare const BLUEPRINT_LEDGER_MAX = 400;
export interface CardRefusal {
    readonly ok: false;
    readonly code: string;
    readonly error: string;
}
export interface EligibilityInput {
    readonly entry: StaffingEntry | undefined;
    readonly review: BlueprintReviewRecord | undefined;
    readonly thread: BuilderRequestThread | undefined;
    readonly validity: BlueprintValidity;
}
/**
 * Whether a blueprint may have a P0 card (and whether a card that already exists may still be approved): it is awaiting; a
 * delegate's request is bound to it (a request the browser owner made themselves, or a blueprint drafted in the session, takes
 * the typed-consent way, so there is nobody to tell the requester from the approver); it holds a `pass` review at its current
 * content hash; and it is neither expired nor behind on rule revisions.
 */
export declare function cardEligibility(input: EligibilityInput): {
    readonly ok: true;
    readonly requester: {
        readonly id: string;
        readonly name: string;
    };
} | CardRefusal;
/** The existing teams a change touches: each has a confirmation card of its own, which an approval of the P0 card stands in for. */
export declare const coveredTeams: (entry: Pick<StaffingEntry, "cards">) => string[];
/** The card's question and reason: what the owner is asked, the difference and its reach, the review it rests on, and what voids it. */
export declare function cardText(entry: StaffingEntry, review: BlueprintReviewRecord, requester: {
    readonly id: string;
    readonly name: string;
}, diff: readonly string[], ttlHours: number): {
    readonly question: string;
    readonly reason: string;
};
export type CardState = 'open' | 'claimed' | 'done' | 'failed' | 'uncertain' | 'declined' | 'superseded';
export interface CardRecord {
    readonly blueprint: string;
    readonly card: string;
    /** The blueprint's content hash and the review's time this card was raised for: the card is void for any other. */
    readonly sha256: string;
    readonly reviewAt: string;
    readonly requester: string;
    /** #903 (3): the existing teams whose confirmation this card's text says it stands in for. Absent: none, or a card raised before that. */
    readonly covers?: readonly string[];
    state: CardState;
    readonly at: string;
    claimedAt?: string;
    finishedAt?: string;
    note?: string;
}
/**
 * The claim ledger: one row per blueprint. A claim is written to disk before anything runs and succeeds once, so an approval
 * (or a replay of it) cannot start a second execution. A row left `claimed` by a restart is `uncertain`: it is never retried.
 */
export declare class BlueprintCardLedger {
    private readonly path;
    private readonly now;
    private rows;
    constructor(path: string, now?: () => Date);
    get(blueprint: string): CardRecord | undefined;
    byCard(card: string): CardRecord | undefined;
    /** What raising a card for this blueprint at this hash and review means: a new card, the one already open, or a refusal. */
    plan(blueprint: string, sha256: string, reviewAt: string): {
        readonly action: 'create';
    } | {
        readonly action: 'reuse';
        readonly card: string;
    } | ({
        readonly action: 'refuse';
    } & CardRefusal);
    /** Record a new open card; an older open card of the same blueprint is marked superseded and returned. */
    add(record: Omit<CardRecord, 'state' | 'at'>): {
        readonly ok: true;
        readonly superseded?: string;
    } | CardRefusal;
    /** Take the one execution of a card: only an open card of the current row, and the claim is on disk before this returns. */
    claim(blueprint: string, card: string): {
        readonly ok: true;
        readonly row: CardRecord;
    } | CardRefusal;
    /** Give a claim back: only before anything ran (the decision could not be saved), so the once is not spent. */
    release(blueprint: string, card: string): void;
    /** A card is void (its blueprint changed or its review no longer stands): it is never approved. */
    void(blueprint: string, card: string, note: string): void;
    decline(blueprint: string, card: string): void;
    finish(blueprint: string, card: string, state: 'done' | 'failed' | 'uncertain', note?: string): void;
    private save;
}
/** What the cards need from the node. */
export interface BlueprintCardDeps {
    readonly staffing: () => StaffingExecutor | undefined;
    readonly reviewOf: (blueprint: string) => BlueprintReviewRecord | undefined;
    readonly threadOf: (entry: StaffingEntry) => BuilderRequestThread | undefined;
    readonly ruleRevision: (teamId: string, scope: string) => number | undefined;
    readonly diff: (entry: StaffingEntry) => readonly string[];
    readonly now: () => number;
    readonly ttlHours: number;
    /** Raise the card on the node's primary team; its id, or undefined when this node has no team to hold it. */
    readonly propose: (blueprint: string, question: string, reason: string) => string | undefined;
    /** Take one undecided card off the owner's desk (the card an older review raised, when a newer review raises its own). */
    readonly withdraw: (card: string) => void;
    readonly log: (message: string) => void;
}
export type RaiseResult = {
    readonly ok: true;
    readonly card: string;
    readonly reused?: true;
    readonly superseded?: string;
} | CardRefusal;
export declare class BlueprintCards {
    private readonly d;
    readonly ledger: BlueprintCardLedger;
    constructor(d: BlueprintCardDeps, ledger: BlueprintCardLedger);
    private inputs;
    /** Take one card off the owner's desk; a failure is logged, never thrown (the ledger already decides what may run). */
    private takeOffDesk;
    /** Raise (or find) the card of a reviewed blueprint. Nothing runs. */
    raise(blueprint: string): RaiseResult;
    /**
     * The owner approved a card: look at everything again as it is now, and take the one execution. Any change since the card was
     * raised (hash, review, rule revisions, expiry, state) voids the card and nothing runs.
     */
    claim(blueprint: string, card: string): {
        readonly ok: true;
        readonly entry: StaffingEntry;
    } | CardRefusal;
    /** Run a claimed blueprint through the executor, once. A failure is recorded and never retried. */
    run(blueprint: string, card: string, via: string): Promise<void>;
    declined(blueprint: string, card: string): void;
    release(blueprint: string, card: string): void;
    /**
     * #903 P1: the blueprint was withdrawn, so what the owner is being asked to approve no longer exists. The card is void
     * from this moment, not from the moment the owner tries to approve it. Returns the card that was void, if one was open.
     */
    withdrawn(blueprint: string, reason?: string): string | undefined;
    /** The blueprint is over by some other way than this card: an open card is void. Returns that card, if one was open. */
    ended(blueprint: string, note: string): string | undefined;
}
