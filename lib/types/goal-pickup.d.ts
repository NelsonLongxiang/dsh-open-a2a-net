/** Minutes from one break to the next try (~7 h total, enough to ride out an overnight outage). */
export declare const AFTER: number[];
/** Two sessions of one host are not taken up at the same moment: the line has only just come back. */
export declare const APART_MS = 30000;
/** Re-check delay when the session is busy at pickup time; does not count as an attempt. */
export declare const BUSY_MS = 60000;
/** Short pause before picking up after an unrelated turn finishes cleanly. */
export declare const AFTER_TURN_MS = 1000;
/** For how many minutes a goal may rest at a time. */
export declare const REST_MIN = 5;
export declare const REST_MAX = 60;
/** So many rounds of a goal in a row that end in one and the same tool error, and it rests: something is missing that another round does not bring. For how long, and for how long after each further round of that kind. */
export declare const SAME_ERROR = 3;
export declare const SAME_ERROR_REST: number[];
/** So many rounds of a goal in a row that only record `waiting` without acting or receiving input, and it rests. */
export declare const IDLE_WAIT = 2;
export declare const IDLE_REST: number[];
/** So many rounds of a goal in a row that report one and the same checkpoint, and it rests regardless of tool activity. */
export declare const SAME_MARK = 3;
export declare const SAME_MARK_REST: number[];
/** Restart limits: skip goals older than 6 h, and stop on the 3rd restart within 30 min. */
export declare const RESTART_MAX_AGE_MS: number;
/** How often a goal that is still going on is written down again: a round may last longer than those 6 h. */
export declare const STILL_MS: number;
export declare const RESTART_COOLDOWN_MS: number;
export declare const RESTART_MAX_IN_WINDOW = 2;
/** What a model's failure is called when it may be over in some minutes. Not in it: a quota that is used up, and whatever the same request would run into again. */
export declare const PASSES: ReadonlySet<string>;
/** `rest`: nothing broke off, its model has nothing to do for it until `next`. `same-error`: its last rounds all ended in the same tool error. `same-mark`: its last rounds kept reporting the same checkpoint. */
export type PickupWhy = 'restart' | 'restart-old' | 'restart-twice' | 'rest' | 'same-error' | 'same-mark';
/** Internal reason a goal rested, used once to tell the model why it rested when the next round starts. */
export type RestCause = 'rest' | 'idle' | 'same-error' | 'same-mark';
/** One-shot notice data remembered when a resting goal wakes up for its next round. */
export interface WokeFromRest {
    readonly goal: string;
    readonly minutes: number;
    readonly cause: RestCause;
}
/** Whether a goal only rests: it goes on at `next`, or once somebody's words have been dealt with. */
export declare const rests: (why: PickupWhy | undefined) => boolean;
export interface Pickup {
    readonly times: number;
    readonly at?: number;
    readonly next?: number;
    readonly over?: true;
    readonly why?: PickupWhy;
}
export interface GoalState {
    readonly id: string;
    readonly revision: number;
    readonly phase: string;
    readonly activation?: string;
    readonly roundsStarted?: number;
    readonly maxGoalRounds?: number;
}
export interface GoalPickupRecord {
    readonly goal: string;
    readonly at: number;
    readonly resumes?: readonly number[];
}
export interface GoalPickupDeps {
    readonly read: (id: string) => {
        readonly idle: boolean;
        readonly goal?: GoalState;
    } | undefined;
    readonly resume: (id: string, ref: {
        readonly id: string;
        readonly revision: number;
    }) => void;
    /** Holds the next round of its goal; the goal itself is as it was. */
    readonly disarm: (id: string) => void;
    readonly audit: (row: {
        readonly action: 'goal-resume';
        readonly by: 'a2a-net';
        readonly session: string;
        readonly goal: string;
        readonly attempt: number;
        readonly ok: boolean;
        readonly why?: PickupWhy;
        readonly error?: string;
    }) => void;
    readonly wake?: (id: string) => Promise<string | undefined>;
    readonly store?: Pick<Map<string, GoalPickupRecord>, 'get' | 'set' | 'delete' | 'entries'>;
    readonly run?: (what: string, work: () => void | Promise<void>) => void;
    readonly now?: () => number;
}
export declare function isOwnerSpoke(source: unknown): boolean;
/** Plugin- and harness-injected prompts, reminders, or context messages that are neither human speech nor inbound mail. */
export declare const AUTO_INJECTED_SOURCES: ReadonlySet<string>;
/** Whether a `user/message` carries human speech or inbound mail rather than an autonomous goal round, neutral host context, or plugin auto-injection. */
export declare function isTurnInput(source: unknown): boolean;
/** Extract the last normalized checkpoint token (`r175`, `rev263`, `revision12`) appearing within 24 characters after 「断点」 or `checkpoint`. Compared only in memory; never persisted or logged. */
export declare function checkpointOf(text: string): string | undefined;
/** Extract the last checkpoint token from an `assistant/message` content block list (text blocks only). */
export declare function assistantCheckpoint(content: unknown): string | undefined;
/** Extract the last checkpoint token from string values inside tool arguments (e.g. `selfcheck_conclude`). */
export declare function argsCheckpoint(args: unknown): string | undefined;
/** Whether one tool invocation writes files, sends messages, or changes external state. */
export declare function acts(name: string, args?: unknown): boolean;
/** What a tool call failed with, only to be compared: a hash of all of it but its numbers, as times and counts are others each time. */
export declare function toolError({ isError, content }: {
    readonly isError?: boolean;
    readonly content: readonly {
        readonly type: string;
        readonly text?: string;
    }[];
}): string | undefined;
export declare class GoalPickup {
    private readonly deps;
    private readonly rows;
    /** The repeated end condition of a session's goal rounds (a tool error hash or `idle`), and how many in a row matched. */
    private readonly same;
    /** The repeated checkpoint reported by a session's goal rounds, tracked separately from `same` and kept only in memory. */
    private readonly marks;
    /** One-shot wake-up hint waiting for the first resumed goal round after a rest. */
    private readonly woke;
    private closed;
    private still?;
    constructor(deps: GoalPickupDeps);
    private now;
    private persist;
    private arm;
    boot(): void;
    began(id: string): void;
    /** Its model gave a whole answer. */
    answered(id: string): void;
    /** Record the latest checkpoint mentioned by the model in this round (last one wins). */
    marked(id: string, mark: string | undefined): void;
    /** What the last tool call of a round came to: which error it failed with (`toolError`), none when it went well. */
    result(id: string, error: string | undefined): void;
    /** This round recorded `selfcheck_conclude({ conclusion: 'waiting' })` without error. */
    waited(id: string): void;
    /** This round changed workspace files or invoked an acting tool. */
    acted(id: string): void;
    /** This round received human speech or inbound mail. */
    input(id: string): void;
    /** Inspect the pending one-shot wake-up hint after a rest, without consuming it. */
    peekWoke(id: string): WokeFromRest | undefined;
    /** Consume the one-shot wake-up hint once it has been appended to the resumed goal round. */
    consumeWoke(id: string): void;
    /** After a break the owner's own words hold the goal. One that only rests goes on once they are answered. */
    spoke(id: string): void;
    /**
     * There is nothing to do for its goal for so long: when this turn is over, the next round waits. In a turn that somebody's words began while it rested, it rests on.
     * @returns false when no further round of a goal would follow anyway.
     */
    rest(id: string, ms: number): boolean;
    /** For how long a goal rests after repeated identical tool errors or idle waiting rounds; undefined when not yet due. */
    private stuck;
    /** For how long a goal rests after repeated identical checkpoints; a round with no checkpoint neither increments nor clears the streak. */
    private stuckMark;
    changed(id: string): void;
    ended(id: string, reason: unknown): void;
    told(id: string): Pickup | undefined;
    forget(id: string, dropStore?: boolean): void;
    end(): void;
    private drop;
    private clear;
    private nextOrOver;
    private schedule;
    private fire;
}
