/**
 * superagent: a member's question goes to the team's observer first (docs/design/superagent-reliability.md R7b;
 * workbench-market 18 and #880).
 *
 * When a member reports `question` or `blocked` with a question for a person, a loaded observer is told first, with the
 * token `[提问 <ticket>]`, and the person path (the router's relay and the ticket's decision card) waits. The observer
 * handles it with a note on that ticket (`a2a_ticket_note`), a request (`a2a_ticket_request`) or a card
 * (`a2a_decision_propose`) whose text carries the token. The question goes on to the person by the existing route when
 * the team has no observer, the observer's session is not loaded, the observer does not handle it within an hour, or the
 * ticket still waits on its question an hour after the observer handled it (the backstop). After the observer leaves a
 * note on a ticket, a new question on it within the hour goes straight to the person (no loop). The person's clock
 * (workbench-market 15: a day unanswered reaches the domain lead) starts when the question reaches the person; the
 * observer's hour is not counted. All of it is kept in the team's `observer-questions.json`, so a restart neither tells
 * the observer again nor restarts an hour.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/question-gate
 */
/** The observer's hour, the backstop's hour and the no-loop window. */
export declare const QUESTION_SILENCE_MS = 3600000;
/** The token an observer's note, request or card carries for one ticket's question. */
export declare const questionToken: (ticketId: string) => string;
/** What the observer is told. */
export declare const questionNotice: (ticketId: string, title: string, question: string) => string;
interface Told {
    readonly observer: string;
    readonly since: number;
}
interface Kept {
    pending: Array<[string, Told]>;
    handled: Array<[string, Told]>;
    noted: Array<[string, number]>;
    reached: Array<[string, number]>;
}
export interface QuestionGateDeps {
    /** The team's loaded observer, other than `reporter`; undefined when there is none. */
    readonly pick: (reporter: string) => string | undefined;
    /** Whether the observer's session is still loaded. */
    readonly loaded: (observer: string) => boolean;
    readonly tell: (observer: string, text: string) => boolean;
    readonly persist?: {
        readonly load: () => unknown;
        readonly save: (kept: Kept) => void;
    };
}
/** Where a question went. */
export type QuestionRoute = 'observer' | 'person';
export declare class QuestionGate {
    private readonly d;
    private readonly pending;
    private readonly handled;
    private readonly noted;
    private readonly reached;
    private loaded;
    constructor(d: QuestionGateDeps);
    private load;
    private save;
    /**
     * A member asked a person a question on `ticketId`. Returns where it goes now: to the observer (the person path waits)
     * or to the person (the clock starts).
     */
    ask(ticketId: string, reporter: string, title: string, question: string, now: number): QuestionRoute;
    /** The observer filed a request, raised a card or left a note: each pending question whose token the text carries is handled. */
    acted(observer: string, text: string, now: number): void;
    /** The observer left a note on `ticketId` (the no-loop window starts). */
    notedOn(ticketId: string, now: number): void;
    /** Whether the person path for `ticketId`'s question waits on the observer. */
    held(ticketId: string): boolean;
    /** When `ticketId`'s question reached a person (the person's clock), if it has. */
    reachedAt(ticketId: string): number | undefined;
    /**
     * One look. `waiting` says whether a ticket still waits on its question. Returns the tickets whose question goes on to
     * the person now, with why.
     */
    tick(waiting: (ticketId: string) => boolean, now: number): Array<{
        ticketId: string;
        why: 'unloaded' | 'silent' | 'still-waiting';
    }>;
    /** What the observer holds now, for the state and tests. */
    holds(): {
        pending: string[];
        handled: string[];
    };
}
export {};
