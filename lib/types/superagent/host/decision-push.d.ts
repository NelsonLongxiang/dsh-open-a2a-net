/**
 * superagent T8 step 1: the router's and the observer's decision cards go to the market as they are raised, decided and
 * dropped, for its 「等你拍板」 view. Display only: deciding stays on this host, by the owner logged in in the browser
 * (decision cards C5 unchanged). The route is the roster's: a signed direct message from the host's process face to the
 * canvas remote members that declare `teamRoster`, first line exactly `[A2A decision-card] v1`, then one JSON object.
 * Metadata only — file names, sizes and digests, never their content. Each card carries a revision that only grows;
 * the market keeps the highest and never revives a card after `decided` or `dropped`. Envelope v1 is settled with the
 * market (workbench-market #898, t8-decision-cards-proposal「信封 v1 定稿」).
 *
 * #1147: a card raised by a personal-assistant seat goes too, so the market can put it in front of the person the seat is
 * assigned to. Its envelope carries `card.seat_id` (the host's stable seat id, `seat-<8 hex>`, the id the market already
 * keys seats by) and `proposer_kind: 'assistant'`. The field is optional and only on those cards: the router's and the
 * observer's envelopes are byte for byte what they were, and a market that ignores an unknown key reads them as before.
 * A market that does not yet know `assistant` refuses such a card as it would any value it does not know (a final
 * refusal, shown as a health problem); it needs the market's own change to take them.
 * The seat id is recorded when the card is raised, and the card's later events use the recorded one: a seat that changes
 * preset in between still gets its `decided` and `dropped` sent, under the same id.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/decision-push
 */
import type { StoredCard } from './decisions.ts';
export declare const DECISION_CARD_HEADER = "[A2A decision-card] v1";
/** The market's limits (v1 final; workbench-market #898 parseDecisionCardDoc): checked here so nothing it would refuse is sent. */
export declare const PUSH_BODY_MAX: number, PUSH_ID: RegExp, PUSH_QUESTION_MAX = 2000, PUSH_FILES_MAX = 16, PUSH_DECIDE_AT_MAX = 300;
export declare const PUSH_REASON_MAX = 2000, PUSH_OPTION_MAX = 300, PUSH_FILE_NAME_MAX = 200, PUSH_LEVELS: readonly ["P0", "P1", "P2", "P3"];
/** How often the outbox is looked at, and how many events it keeps at most. */
export declare const PUSH_TICK_MS = 10000, PUSH_PENDING_MAX = 200;
/** How long a refusal that can clear waits before its card is sent again. */
export declare const PUSH_RETRY_MS: number;
export type PushEvent = 'created' | 'decided' | 'dropped';
/** Which cards go by their source: the router's and the observer's own. A member's question on a ticket does not. */
export declare const pushedSource: (source: StoredCard["source"]) => boolean;
/** The seat id shape the host mints (`seat-<8 hex>`, named-dispatch N2); anything else is not sent as a seat. */
export declare const PUSH_SEAT_ID: RegExp;
/** Who raised the card, as the market reads it: the router, the observer, or a personal-assistant seat (#1147). */
export type PushProposer = 'router' | 'observer' | 'assistant';
/** The path the market links to for deciding: the workbench, team tab, decisions view, this card. */
export declare const decideAt: (cardId: string) => string;
/**
 * What the market compares, as its receiver cleans a string before checking it (workbench-market #898 `clean`): control
 * characters become a space, direction controls go, the ends are trimmed. Checks run on this so two options that differ
 * only by a direction control are refused here, not by the market (#766 review).
 */
export declare const marketClean: (text: string) => string;
/**
 * One envelope's text, or why the card cannot go (then it is a health problem, never sent half-formed). A reason or a
 * file name over the market's limit is cut and sent; anything else the market would refuse stops the card here.
 */
export declare function decisionCardText(event: PushEvent, rev: number, team: string, card: StoredCard, assistantSeatId?: string): {
    ok: true;
    text: string;
} | {
    ok: false;
    why: string;
};
/**
 * The option an older decision chose, read from its stored text, for records made before the host recorded the option's
 * position (`decided.option`). Only a text that begins with `决定：` names an option — words only begin with `说明：` and
 * may mention anything. An option may hold line breaks, so whole options are matched, each ending at the end of the text
 * or at a line break; when more than one fits (a note can read like a longer option), the answer is empty rather than a
 * guess (#935 review B1/B2).
 * @returns the option, or empty.
 */
export declare function decidedOption(text: string, options: readonly string[]): string;
/**
 * A refusal that is about how the market saw the sender or how full it was (401, 403, 429), not about this body: it can
 * clear (a roster arrives, the host's own address is set), so the card is sent again later. Read from the recorded reason.
 */
export declare const refusalMayClear: (why: string) => boolean;
/**
 * A refusal the market will repeat if asked again at once: take the event out of the outbox (v1: 400, 401, 403, 429). Read from the
 * status code when the error carries one, else from the HTTP status or the market's error code in its text — never from
 * a bare number, which could be a length or a count.
 */
export declare function finalRefusal(error: unknown): boolean;
interface Pending {
    readonly cardId: string;
    readonly event: PushEvent;
    readonly rev: number;
    readonly text: string;
}
interface Refused {
    readonly event: PushEvent;
    readonly why: string;
    readonly at: string;
}
/** `seats`: the assistant seat id each such card was raised under (#1147), kept as long as its revision. */
interface Kept {
    revs: Record<string, number>;
    seats: Record<string, string>;
    pending: Pending[];
    refused: Record<string, Refused>;
}
export interface DecisionPushDeps {
    /** Whether the owner has turned the push on (team setting `decisionPush`); off, nothing is queued, kept or sent. */
    readonly on: () => boolean;
    /** The team's canvas, and the canvas address the roster reports (`<zone>/canvas/<name>`); undefined when unbound. */
    readonly team: () => {
        canvas: string;
        address: string;
    } | undefined;
    readonly remotes: (canvas: string) => readonly string[];
    readonly declares: (ref: string, capability: string) => boolean;
    readonly send: (ref: string, text: string, taskId: string) => Promise<void>;
    readonly hostFingerprint: () => string | undefined;
    /** #1147: the seat id of the personal-assistant seat `by` names, or undefined when `by` is not one (every non-session `by` is not). */
    readonly assistantSeatId?: (by: string) => string | undefined;
    /** Whether the host still holds the card (a refusal about a card the host no longer has is no longer a problem). */
    readonly holds: (cardId: string) => boolean;
    /** The card the host holds, to build its event again after a refusal that can clear. */
    readonly cardOf: (cardId: string) => StoredCard | undefined;
    readonly load: () => unknown;
    readonly save: (kept: Kept) => void;
    readonly nowMs: () => number;
    readonly logger: {
        warn: (format: string, ...args: unknown[]) => void;
        info?: (format: string, ...args: unknown[]) => void;
    };
}
/** The outbox of card events, kept across restarts; sent with the roster's transport. */
export declare class DecisionPush {
    private readonly d;
    private kept;
    private sending;
    constructor(d: DecisionPushDeps);
    private state;
    /** The seat id of an assistant seat that raised a card; a lookup that throws is no seat (the card then stays unpushed). */
    private assistantSeat;
    private persist;
    private refuse;
    /**
     * A card was raised, decided or dropped: queue its event (the router's, the observer's and a personal-assistant seat's
     * cards, and only while the push is on). The revision is never below the clock in milliseconds, so a lost or broken state file never sends it backwards.
     */
    noted(event: PushEvent, card: StoredCard): void;
    /**
     * Queue again each card whose refusal can clear and is old enough, as the card stands now and with a newer revision.
     * The problem stays until the market takes it; another refusal starts the wait over.
     */
    private requeueRefused;
    /** Send what waits, oldest first. A market refusal takes the event out as a problem; a transport failure keeps it. */
    tick(): Promise<void>;
    /**
     * The cards whose push was refused (by this host's checks or by the market) and that the host still holds: one health
     * problem each (R7a: the observer first). A later push of the same card that goes through clears it, a new event of the
     * card or the retry of a refusal that can clear.
     */
    problems(): Array<{
        cardId: string;
        event: PushEvent;
        why: string;
    }>;
    /**
     * The owner turned the push off: what waits and what was refused are dropped, so turning it on again never floods the
     * market with old events and the health check never nags about a push that is off. Revisions stay, so the next event
     * of a card is still newer than anything the market holds.
     */
    private dropAll;
    /** For the state and tests. */
    pending(): ReadonlyArray<{
        cardId: string;
        event: PushEvent;
        rev: number;
    }>;
}
export {};
