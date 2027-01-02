import { type AcpSession, type AcpSessions, type AsksSince } from './acp-sessions.ts';
import { type LetIn } from './machine-reports.ts';
import type { BrowserMark } from './machine-say.ts';
import type { Answered } from './owner-asks.ts';
import { type OnBehalfOf, type Speaker } from './superagent/host/owner-delegate-scope.ts';
import { type ModelNow, type ModelRow } from './user-session-model.ts';
/**
 * What can be asked of a session that A2A-NET opened itself (`open`, `stop`, `answer` with an `option`), and of one in a window or of another program there
 * (`stop`, `answer` with `answers` to what it asks its user); speaking goes through `sayInWindow` / `sayer`.
 */
export type HarnessDoes = {
    readonly do: 'open';
    readonly harness: string;
    readonly session?: string;
    readonly folder?: string;
    readonly asksFirst: boolean;
    readonly by?: string;
    readonly name?: string;
    readonly model?: string;
    readonly effort?: string;
} | {
    readonly do: 'stop';
    readonly session: string;
}
/** Whether the owner is asked before each step of a session that A2A-NET opened, from now on. */
 | {
    readonly do: 'asks';
    readonly session: string;
    readonly asksFirst: boolean;
    readonly speaker: Speaker;
} | {
    readonly do: 'answer';
    readonly session: string;
    readonly key: string;
    readonly option: string;
    readonly answers?: undefined;
} | {
    readonly do: 'answer';
    readonly session: string;
    readonly key: string;
    readonly answers: readonly Answered[];
} | {
    readonly do: 'rename';
    readonly session: string;
    readonly name: string;
    readonly speaker: Speaker;
} | {
    readonly do: 'recall';
    readonly session: string;
    readonly said: string;
    readonly speaker: Speaker;
    readonly by?: string;
}
/** What it can run on, and what it runs on now. */
 | {
    readonly do: 'models';
    readonly session: string;
} | {
    readonly do: 'model';
    readonly session: string;
    readonly model: string;
    readonly effort?: string;
    readonly speaker: Speaker;
}
/** Opens it to an agent of the owner's, whose words go in there from then on with the same delegate (`by`); `browser`, the one that was done from, stands beside the question. Or closes it, whoever opened it. */
 | {
    readonly do: 'lets';
    readonly session: string;
    readonly agent: OnBehalfOf;
    readonly on: true;
    readonly by: string;
    readonly speaker: Speaker;
    readonly browser?: BrowserMark;
} | {
    readonly do: 'lets';
    readonly session: string;
    readonly agent: Pick<OnBehalfOf, 'id'>;
    readonly on: false;
};
export type HarnessDid = {
    readonly ok: false;
    readonly code: string;
    readonly confirm?: string;
    readonly why?: string;
    readonly models?: readonly ModelRow[];
} | {
    readonly ok: true;
    readonly id?: string;
    readonly folder?: string;
    /** The name stored by the target program, and whether open windows show it immediately or only after reopening. */
    readonly name?: string;
    readonly shows?: 'now' | 'reopen';
    /** What holds now, since when, and by whom. */
    readonly asksFirst?: boolean;
    readonly at?: number;
    readonly by?: string;
    /** Whether its turn was seen to end. It had none when this is false: with `why: 'helpers'` it only waits for what it began beside the talk. */
    readonly stopped?: boolean;
    readonly why?: 'helpers' | 'read' | 'gone';
    /** What became of the command that ran, when one did; and whether words that waited were taken up at once. */
    readonly command?: 'ended' | 'goes-on';
    readonly resumed?: true;
    /** Not taken: it stands in the session's line, and is seen when the step at hand or the turn is over, where that is known. */
    readonly taken?: boolean;
    readonly until?: 'step' | 'turn';
    /** Whether the queued owner message was recalled before the session read it, and whether it was already recalled earlier. */
    readonly recalled?: boolean;
    readonly replayed?: true;
    /** The model it had and the one it has, and those it can have; and where it is at work, from when on what was chosen counts: a model from its next step on, a level with the next words at the latest. */
    readonly was?: ModelNow;
    readonly current?: ModelNow;
    readonly models?: readonly ModelRow[];
    readonly from?: typeof FROM;
    /** The agents it is open to now; and of what one said that it is closed to, the numbers of what came `back`, and of what was on its way in already, or nobody can tell of. */
    readonly opened?: readonly LetIn[];
    readonly back?: readonly string[];
    readonly going?: readonly string[];
};
/** What the owner's list says of such a session beside what it says of every other. */
export interface HeldRow {
    readonly folder: string;
    readonly asksFirst: boolean;
    readonly asksSince?: AsksSince;
    /** How many words wait for it. */
    readonly queued?: number;
    readonly asks?: readonly RowAsk[];
}
/** An `AcpAsk` with its long texts cut. */
export interface RowAsk {
    readonly key: string;
    readonly at: number;
    readonly kind: string;
    readonly title: string;
    readonly command?: string;
    readonly changes?: readonly {
        readonly path: string;
        readonly before?: string;
        readonly after: string;
        readonly cut?: true;
    }[];
    /** Something of it is left out: a longer command, more changes. */
    readonly cut?: true;
    readonly options: readonly {
        readonly key: string;
        readonly kind: string;
        readonly name: string;
    }[];
}
declare const FROM: {
    readonly model: "next";
    readonly effort: "turn";
};
export declare const ASK_LIST_MAX = 8;
export declare const ASK_CHANGES_CHARS_MAX = 8000;
/** Does what is asked, in the order it is asked. The same `request` once more gets the first one's answer, also while that is under way. */
export declare class SessionsDoer {
    private readonly sessions;
    private readonly log;
    private readonly asked?;
    private readonly stops?;
    private readonly renames?;
    private readonly recalls?;
    private readonly models?;
    private readonly lets?;
    private readonly seen;
    /**
     * @param asked - hands over an answer to what a session in a window asks its user.
     * @param stops - ends the turn of a session that A2A-NET did not open.
     * @param models - says what a session can run on, or gives it the model that is `asked` for.
     * @param lets - opens a session to an agent, or without `opens` closes it to that one.
     */
    constructor(sessions: AcpSessions | undefined, log: {
        warn(format: string, ...args: unknown[]): void;
    }, asked?: ((session: string, key: string, answers: readonly Answered[]) => Promise<HarnessDid>) | undefined, stops?: ((session: string, request?: string) => Promise<HarnessDid>) | undefined, renames?: ((session: string, name: string, speaker: Speaker, request?: string) => Promise<HarnessDid>) | undefined, recalls?: ((session: string, said: string, speaker: Speaker, by?: string, request?: string) => Promise<HarnessDid>) | undefined, models?: ((session: string, asked?: {
        readonly model: string;
        readonly effort?: string;
    }, speaker?: Speaker, request?: string) => Promise<HarnessDid>) | undefined, lets?: ((session: string, agent: Pick<OnBehalfOf, "id">, opens?: {
        readonly by: string;
        readonly browser: BrowserMark | undefined;
    }) => Promise<HarnessDid>) | undefined);
    do(what: HarnessDoes, request?: string): Promise<HarnessDid>;
    private exec;
}
/** Built anew from the known fields; undefined when it is not one. */
export declare function readDoes(value: unknown): HarnessDoes | undefined;
export declare function readDid(what: HarnessDoes, value: unknown): HarnessDid | undefined;
export declare function heldRow(session: AcpSession): HeldRow;
export declare function readHeldRow(value: unknown): HeldRow | undefined;
export {};
