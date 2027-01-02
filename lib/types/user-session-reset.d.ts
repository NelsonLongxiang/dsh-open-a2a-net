import type { KeptWord, KeptWords } from './kept-words.ts';
import { type QueuedWords } from './user-session-queue.ts';
import type { NotWoken } from './wake-guard.ts';
export interface ModelChoice {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
interface Goal {
    readonly objective: string;
    readonly phase: string;
    readonly maxGoalRounds: number;
    readonly blockedReason?: unknown;
}
type Message = {
    readonly id: string;
} & Record<string, unknown>;
/** What is lost with a session's log. */
export interface Hanging {
    readonly model?: ModelChoice | undefined;
    /** What it may do, by the host's name for it. */
    readonly permission?: string | undefined;
    /** It only plans, until its plan is approved. */
    readonly plans: boolean;
    readonly goal?: Goal | undefined;
    /** The goal goes on by itself. Only a loaded session knows. */
    readonly armed: boolean;
    /** Somebody stopped it: nobody but whoever has something new to say sets it going. */
    readonly stopped: boolean;
    /** The words that wait, by the host: for a turn of their own, and for the next step. */
    readonly nextTurn: readonly Message[];
    readonly nextStep: readonly Message[];
}
/** One reset, for the owner: how far it is, and how it came out. What the one before left on record (`backup`, `missing`) stays until this one has emptied the log. */
export interface SessionReset {
    readonly operation: string;
    readonly at: number;
    readonly endedAt?: number | undefined;
    /** Taking the waiting words back, emptying the log, putting back what hung on it; then over, or broken off. */
    readonly step: 'words' | 'log' | 'back' | 'done' | 'failed';
    /** The session that got the log as it was: another one than before says that the log was emptied. */
    readonly backup?: string;
    /** The host's plugin has deleted that session again (it does from 0.13.11 on): the log as it was is in the plugin's own folder alone. */
    readonly backupDeleted?: true | undefined;
    /** The log was too large for that: the backup has only its beginning, and the host's plugin keeps the whole in its own folder. */
    readonly backupCut?: true | undefined;
    /** Somebody had stopped it: it rests since then, until something new is said to it. */
    readonly restsSince?: number | undefined;
    /** What is not back, with what it was. What is seen there later is left out. */
    readonly missing?: readonly Missing[];
    /** Nothing is said to the session as this left it: what comes for it is kept. */
    readonly shut?: true | undefined;
    readonly error?: string | undefined;
}
/** `cut`: there was more of it. `key`: of words, the one they have where they wait. */
export interface Missing {
    readonly what: 'model' | 'permission' | 'plan' | 'goal' | 'words';
    readonly was: string;
    readonly cut?: true;
    readonly key?: string;
    readonly why?: string;
}
export interface ResetPlugin {
    sessionResetDryRun(id: string): Promise<{
        readonly canReset?: unknown;
        readonly blockedReason?: unknown;
        readonly totalTurns?: unknown;
        readonly messages?: unknown;
        readonly k?: unknown;
    }>;
    sessionResetExecute(asked: {
        readonly sessionId: string;
        readonly confirmShortId: string;
    }): Promise<{
        readonly forkId?: unknown;
        readonly backupTrimmedToSeq?: unknown;
        readonly backupDeleted?: unknown;
        readonly releaseWarning?: unknown;
    }>;
    /** The resets of a session that it did not end, and putting the log back as it was before one of them. */
    sessionResetRecoveryStatus(id: string): Unfinished | Promise<Unfinished>;
    sessionResetResume(asked: {
        readonly sessionId: string;
        readonly confirmShortId: string;
        readonly operationId: string;
    }): Promise<unknown>;
}
/** The host's schedules, as far as a reset has to do with them. */
export interface HostSchedules {
    catalog(...asked: readonly unknown[]): Promise<ReadonlyArray<{
        readonly id?: unknown;
        readonly title?: unknown;
        readonly status?: unknown;
        readonly scheduledAt?: unknown;
        readonly updatedAt?: unknown;
        readonly target?: {
            readonly sessionId?: unknown;
        };
    }>>;
    edit(change: object, by: string): Promise<unknown>;
}
interface Unfinished {
    readonly operations?: ReadonlyArray<{
        readonly operationId: string;
    }>;
    readonly issues?: readonly unknown[];
}
/** The slice of a loaded session this needs. */
export interface ResetAgent {
    readonly status: string;
    readonly session: unknown;
    readonly inbox: {
        readonly nextTurn: readonly {
            readonly id: unknown;
        }[];
        readonly nextStep: readonly {
            readonly id: unknown;
        }[];
    };
    readonly model: {
        current(): ModelChoice;
        select(choice: ModelChoice): unknown;
    };
    followup(message: Message): unknown;
    inject(message: Message): unknown;
}
interface GoalRef {
    readonly id: unknown;
    readonly revision: unknown;
}
export interface ResetGoals {
    get(agent: ResetAgent): (GoalRef & {
        readonly phase: string;
        readonly activation?: string;
    }) | undefined;
    create(agent: ResetAgent, goal: {
        readonly objective: string;
        readonly maxGoalRounds: number;
    }): GoalRef;
    pause(agent: ResetAgent, goal: GoalRef): unknown;
    block(agent: ResetAgent, goal: GoalRef, reason: unknown): unknown;
    disarm(agent: ResetAgent): unknown;
    resume(agent: ResetAgent, goal: GoalRef): unknown;
}
export interface SessionResetDeps {
    /** The host's plugin for resets, or why it cannot be used. */
    plugin(): ResetPlugin | string;
    agent(id: string): ResetAgent | undefined;
    /** Whether it is being loaded or unloaded. */
    moving(id: string): boolean;
    /** Why one that is not loaded may not be now: to say what hangs on it takes its whole log, as loading it does. */
    mayNotLoad(id: string): NotWoken | undefined;
    /** What the host says goes on in a session, the schedules that will wake it among it. */
    activity(id: string): Promise<ReadonlyArray<{
        readonly kind: string;
        readonly items: ReadonlyArray<{
            readonly label?: string;
        }>;
    }>>;
    /** The host's service of schedules, if it has one: the object itself, not what the host hands out for it. */
    schedules(): HostSchedules | undefined;
    /** What the host derives from a session's log, loaded or not, and whether somebody stopped it (`stopped`). */
    projections(id: string, opts?: {
        readonly allowCache?: boolean;
    }): Promise<Readonly<Record<string, unknown>>>;
    /** Called after `look` finishes so cold-read caches populated by the host or reset plugin are dropped right away. */
    afterLook?(id: string): void;
    goals(): ResetGoals | undefined;
    /** Throws when the host has no such model any more. */
    hasModel(choice: ModelChoice): Promise<unknown>;
    /** Whether the host has a permission of this name to give. */
    may(permission: string): boolean;
    /** Have a session work under this permission, and in plan mode. Both throw when it does not. */
    permit(agent: ResetAgent, permission: string): void;
    plan(agent: ResetAgent): Promise<void>;
    /** Do this while nothing is handed to the session: what comes for it is kept, and said when this is over. */
    alone(id: string, work: () => Promise<void>): Promise<void>;
    load(id: string): Promise<ResetAgent>;
    /** Have it leave memory. @returns whether it has, however that went; the host may have loaded it anew since. */
    letGo(id: string): Promise<boolean>;
    /** Its log began anew: a place in the old one means nothing there. */
    emptied(id: string): void;
    /** How many words wait for it. */
    waiting(id: string): number;
    /** Take these out of where they wait, while it is alone: nothing sets the session going on the way. */
    takeBack(id: string, words: QueuedWords): Promise<unknown>;
    /** What was said to it while it slept, and saying one of these to it. */
    readonly kept: Pick<KeptWords, 'of' | 'drop'>;
    say(agent: ResetAgent, word: KeptWord): unknown;
    /** The last reset of each session, kept over a restart of the host. */
    readonly last: Map<string, SessionReset>;
    readonly warn: (message: string) => void;
}
export interface ResetLook {
    readonly can: boolean;
    /** Why not. */
    readonly code?: string;
    readonly error?: string;
    readonly why?: NotWoken['why'];
    /** The turns in its log; null when it is too large to count them. This and what follows is said when there can be one. */
    readonly turns?: number | null;
    /** What the account will have: so many messages, of so many of the last turns at most. */
    readonly messages?: number;
    readonly keeps?: number;
    readonly queued?: number;
    readonly schedules?: readonly string[];
    readonly goal?: {
        readonly objective: string;
        readonly phase: string;
    };
    readonly model?: ModelChoice;
    readonly permission?: string;
    readonly plan?: true;
    readonly stopped?: true;
    readonly last?: SessionReset;
}
export type ResetRefusal = {
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly why?: NotWoken['why'];
};
export declare class SessionResets {
    private readonly d;
    /** The session the plugin works on at our word, for whatever is asked in the course of it. What it began there and left behind goes on with this: `over` says that it no longer counts. */
    private readonly emptying;
    /** The lists of schedules that resets pass over just now: how many do, and how each is made what it was. */
    private readonly passed;
    private readonly running;
    constructor(d: SessionResetDeps);
    /** The reset of a session that is under way: what is to wake it waits for this. */
    over(id: string): Promise<void> | undefined;
    /** Since when a session rests that had been stopped before it was emptied: its new log does not say so. */
    restsSince(id: string): number | undefined;
    /** Whether the plugin is asking what goes on in this session, for a reset of ours: its schedules stay, so they are no obstacle. */
    asks(id: string): boolean;
    /** Whether a reset left the session so that nothing is to be said to it. */
    shut(id: string): boolean;
    /** Why the session that is loaded is not the one to speak to. */
    private left;
    /** Have a session that is `shut` take words again. Throws while it may not. */
    whole(id: string): Promise<void>;
    /** What a reset would do to a session, and whether there can be one now. Changes nothing. */
    look(id: string): Promise<ResetLook>;
    /** What hangs on it. What is seen there is not missing: a reset that a stop of the host broke off cannot say how far it came, and something may have been put back since. */
    private looked;
    /** Throws when the session may do what no named permission says: that could not be put back, and it would go on under other rules. */
    private known;
    /** An earlier reset of it that is not over, which may have its log elsewhere: that one is ended first, in the plugin's own page. With none, the session is no longer `shut` for that. */
    private unfinished;
    /** What stands in the way of a reset, as far as it can be told without reading anything. */
    private obstacle;
    /**
     * Begin a reset; it goes on by itself, and `last` says how far it is.
     * @param words - what becomes of the words that wait: taken back before it, or put back after it.
     * @param commit - told the number of the operation before anything is done; false when it must not be.
     */
    begin(id: string, words: 'drop' | 'keep' | undefined, commit: (operation: string) => boolean): SessionReset | ResetRefusal;
    private note;
    private run;
    /** Take back what is not wanted, but for the words of a ticket. @returns what still hangs on the session. */
    private takeBack;
    /**
     * Have the plugin do its part, told of none of the session's schedules: neither by what goes on there (`asks`) nor by the host's list of them.
     * An older one takes any for an obstacle. From 0.13.10 on it would stop them all and start them anew: their next times would be counted from then.
     */
    private unseen;
    /** Has the host's list of schedules leave out those of a session for the plugin that resets it, and for nobody else. */
    private passOver;
    /**
     * Have the host give a reminder that came due during the reset. It was refused, and is tried again when the host next looks at its schedules,
     * which may take until another one is due: it looks at once when one is changed, here to the title it has. Whoever has changed it since did the same.
     */
    private remind;
    /** Have the plugin empty the log. @returns `failed` when it could not and the log is as it was; `stays` when the host did not let go of the session as it was built for this. Throws when there is no saying what the session is now. */
    private empty;
    private hanging;
    /** The session's model, the rules it works under, and its goal. */
    private own;
    /** Its goal, where the log still has it: loading a session has none go on by itself. */
    private goesOn;
    /** The words that waited, in the order the session would have had them. */
    private words;
    /** What was said to it while it slept: it would have had these after what its log holds. */
    private keptWords;
}
export {};
