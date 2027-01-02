import { type Answer } from './kept-answer.ts';
import type { EventsPage } from './session-events-page.ts';
import { type Said } from './team-talk.ts';
import type { Team } from './team-roster.ts';
/** So long, and so many of them, it is known who got what. */
export declare const SAID_KEEP_MS: number;
export declare const SAID_KEEP_MAX = 256;
/** So many can be named at once. */
export declare const SAY_TO_MAX = 32;
/** What else whoever said it is to know of one it did not reach: the letters to compare when a browser speaks there for the first time, why, and what can be done. */
export interface Hints {
    readonly confirm?: string;
    readonly why?: string;
    readonly next?: string;
}
/** `unsure`: it may have arrived, so it is not sent again. */
export type SentState = 'sent' | 'unsure' | 'failed';
export interface SentTo extends Hints {
    readonly to: string;
    readonly name: string;
    /** The number it has there: the `request_id` of the words in a session, the task of a message in a mailbox. */
    readonly task: string;
    /** The session it was said to; left out of one that has it in its mailbox. */
    readonly session?: string;
    readonly state: SentState;
    readonly code?: string;
    readonly error?: string;
    /** Of one that lives at another host: where it has to be said. */
    readonly home?: string;
    readonly went?: Went;
    /** When this book learnt last how it stands with this one. */
    readonly changed?: number;
}
/** How far it has come with one of them: read, its turn over, or nothing comes of it any more; `unsure` when it was looked for and nobody can tell. */
export interface Went {
    readonly unsure?: true;
    readonly taken_at?: number;
    readonly done_at?: number;
    readonly receipt?: Answer;
    readonly over?: {
        readonly at: number;
        readonly why: 'cancelled';
    };
}
/** What is known by now: a look that began earlier, or found nothing, takes nothing of it back. */
export declare const further: (was: Went | undefined, now: Went) => Went;
export interface SaidToSeveral {
    readonly id: string;
    readonly team: string;
    readonly at: number;
    readonly delegate: string | null;
    readonly by: string;
    readonly key: string;
    readonly text: string;
    readonly cut?: true;
    readonly members: readonly SentTo[];
}
export declare class SaidBook {
    private readonly now;
    private readonly file;
    /** @param warn - told of a file that could not be read or written. */
    constructor(path: string, warn: (message: string) => void, now?: () => number);
    get(id: string): SaidToSeveral | undefined;
    /** What somebody found out of one of them. @returns what is known with that. */
    went(id: string, to: string, found: Went): Went;
    /** What was said to some of this team, as the talk of a team tells a message: how it stood when somebody last looked. One it did not reach is told of as well: whoever reads on may have seen it on its way. */
    talk(team: string): Said[];
    /**
     * Writes down how it stands with these, and leaves the others of the sentence as they are by now. What was found out of one of them stays.
     * @returns the sentence, or undefined when it stands in no file: whoever has not been told then is not to be.
     */
    put(said: SaidToSeveral, rows: readonly SentTo[]): SaidToSeveral | undefined;
    /** As it was before: with this sentence, or without one under this number. */
    back(id: string, before: SaidToSeveral | undefined): void;
    /** Takes out what is over: called now and then, never by a look. */
    tidy(): void;
    private lasting;
}
/** How one of them stands, in the words of a team's talk. */
export declare const standsAt: ({ taken_at, done_at, receipt, over, unsure }: Went) => Pick<Said, "state" | "why" | "taken_at" | "done_at" | "receipt">;
/** What the newest page of a session, or that with those before it, says of the words with this number: nothing when it does not reach back to them. */
export declare function wentIn({ events, queued, now }: EventsPage, task: string, time: number): Went | undefined;
/**
 * How far words have come in a session: looked for from its newest page back to when they were said.
 * @returns `unsure` when they stand nowhere; nothing when the session cannot be read now.
 */
export declare function lookFor(page: (before?: number) => Promise<EventsPage | undefined>, task: string, since: number, time: number): Promise<Went | undefined>;
export interface Refused {
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly next?: string;
    readonly unknown?: readonly string[];
}
export type Outcome = Pick<SentTo, 'state' | 'code' | 'error' | 'home' | keyof Hints>;
export interface SayDeps {
    readonly book: SaidBook;
    /** Say it to a session of this host, or of a machine that reports here. */
    readonly session: (session: string, task: string) => Promise<Outcome>;
    /** Lay it into the mailbox of a CLI that is deposited here. */
    readonly mail: (handle: string, task: string) => Promise<Outcome>;
    /** Whether that CLI has its mailbox here. */
    readonly deposited: (handle: string) => boolean;
    /** Whether words can be said into the session of this member, which stands on the owner's list. */
    readonly speaks: (session: string) => boolean;
    /** The host at which a member lives that is of another one. */
    readonly homeOf: (handle: string) => Promise<string | undefined>;
    readonly now?: () => number;
}
/** What is under way, by its number: the same once more waits for it. */
export declare class SayingNow extends Map<string, Promise<SaidToSeveral | Refused>> {
}
export interface SayAsked {
    readonly by: string;
    readonly team: Team;
    readonly to: unknown;
    readonly text: string;
    readonly mode: unknown;
    readonly requestId: string;
    readonly delegate: string | null;
}
/** Say it to each of those that are named, or to nobody when one of them is none of the team. */
export declare function sayToSeveral(d: SayDeps, running: SayingNow, { by, team, to, text, mode, requestId, delegate }: SayAsked): Promise<SaidToSeveral | Refused>;
