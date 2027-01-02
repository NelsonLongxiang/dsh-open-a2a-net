import { type SessionElsewhere } from './machine-reports.ts';
import { type ImageGrant, type SessionImages } from './session-images.ts';
import { type OwnerPromptInput } from './user-sessions.ts';
/** How long one request waits for words with pictures before it is told how far they are. */
export declare const IMAGE_WAIT_MS = 25000;
/** How long the pictures have to get there, all requests for them together. */
export declare const IMAGE_FLIGHT_MS: number;
/** What else a machine answers: shared refusal table (status + host-owned wording) so raw machine errors never leave the machine. */
export declare const NOT_SAID: Readonly<Record<string, readonly [status: number, error: string]>>;
/** What a machine says stood in the way, in this host's own words: its own never leave it. Undefined for a code nobody here knows. */
export declare function refusedThere(code: unknown, why: unknown): {
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly why?: string;
} | undefined;
/** Hashed browser identity forwarded to a reporting machine (never the raw browser id). */
export interface BrowserMark {
    readonly mark: string;
    readonly name: string;
}
/** The browser that words come from: a number of its own that the owner's page gave it, and a name the owner knows it by. */
export declare function browserIn(value: unknown): BrowserMark | undefined;
/** `unsure`: the words may have gone in all the same. */
type Answer = {
    readonly status: number;
    readonly response: Record<string, unknown>;
    readonly unsure?: true;
};
type Went = 'steered' | 'queued';
/** `click`: that window holds them back until somebody lets them in there. */
type WaitUntil = 'step' | 'turn' | 'click';
/** Words with pictures on their way to a machine: which they are, how far they have come, and how many requests wait for them just now. */
interface Flight {
    readonly key: string;
    readonly grant: ImageGrant;
    readonly answer: Promise<Answer>;
    waits: number;
    over?: {
        readonly at: number;
        readonly answer: Answer;
        readonly went: Went | undefined;
        readonly until?: WaitUntil;
    };
}
/** Those that are on their way and, for a while, what came of them, by their request's number: whoever asks again under it goes on with the same delivery. */
export declare class SayFlights {
    private readonly items;
    get(id: string): Flight | undefined;
    set(id: string, flight: Flight): void;
    delete(id: string): void;
}
export interface WindowDeps {
    row(id: string): SessionElsewhere | undefined;
    /** Whether its machine waits to be given words. */
    hears(reporter: string): boolean;
    /** Hand words to the machine: what it says came of them, undefined when it says nothing in time. */
    ask(reporter: string, id: string, words: object, ms: number): Promise<object | undefined>;
    /** Leave a line in the audit; false when that cannot be done. */
    commit(fields: Readonly<Record<string, unknown>>): boolean;
    /** The pictures kept here, and those on their way. */
    readonly images?: SessionImages;
    readonly flights?: SayFlights;
}
/** Check the owner's words for a window, or an agent's, write them down, and have the machine type them. */
export declare function sayInWindow(d: WindowDeps, input: OwnerPromptInput & {
    readonly id: string;
    readonly browser: unknown;
    readonly requestId: string | undefined;
    readonly images?: unknown;
}): Promise<Answer>;
export {};
