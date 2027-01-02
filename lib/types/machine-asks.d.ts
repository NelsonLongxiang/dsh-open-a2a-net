import { type HarnessDid, type HarnessDoes } from './harness-sessions.ts';
import type { BrowserMark } from './machine-say.ts';
/** How long a machine waits here before it asks anew. */
export declare const MACHINE_WAIT_MS = 25000;
/** How long whoever asks waits for a machine. */
export declare const MACHINE_ANSWER_MS = 10000;
/** How long whoever asks for something to be done waits: a harness may have to start first. */
export declare const MACHINE_DOES_MS = 30000;
/** Questions slower than this (or unanswered / late) write one diagnostic line to `a2a/plugin.log` (id, kind, timestamps only). */
export declare const MACHINE_SLOW_MS = 5000;
/** A page is at most a megabyte of characters. */
export declare const ANSWER_BODY_MAX_BYTES: number;
/** What is asked for. Each has a line of its own: files and pages that are long on their way do not hold up the owner's words or session actions. */
export type AskedFor = 'page' | 'say' | 'does' | 'file';
/** What a machine says it comes for. */
export declare const askedFor: (value: string | null) => AskedFor;
/** A question for a machine: about one session (page/say/file), or an action on a held ACP session (`does`). */
export type MachineAsk = {
    readonly id: string;
} & ({
    readonly session: string;
    readonly does?: undefined;
} | {
    readonly does: HarnessDoes;
    readonly request?: string;
    readonly browser?: BrowserMark;
});
export declare class MachineAsks {
    private readonly now;
    private readonly warn?;
    private readonly lines;
    private readonly open;
    private readonly picked;
    private readonly late;
    constructor(now?: () => number, warn?: ((line: string) => void) | undefined);
    /** The next question for a reporter (`reporterOf`); undefined when none came in `ms`, or when whoever waits has gone. */
    next(reporter: string, gone: AbortSignal, what?: AskedFor, ms?: number, alive?: () => boolean): Promise<MachineAsk | undefined>;
    /** Whether a reporter can be asked for this now. */
    hears(reporter: string, what?: AskedFor): boolean;
    /** Put a question to a reporter: what it brings back, as it brings it. Undefined when that did not come in time. */
    ask(reporter: string, session: string, asked: object, what?: AskedFor, ms?: number): Promise<object | undefined>;
    /** Ask a reporter to do something with a session it holds open. Undefined when no answer came in time. */
    does(reporter: string, what: HarnessDoes, request?: string, browser?: BrowserMark, ms?: number): Promise<HarnessDid | undefined>;
    /** The answer a machine brings. False when nobody waits for it any more. */
    answer(id: string, answer: object): boolean;
    /** This host goes away: nobody is kept waiting. */
    end(): void;
    private rememberLate;
    private enqueue;
}
