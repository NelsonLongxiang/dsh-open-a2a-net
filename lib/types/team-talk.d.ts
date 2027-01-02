import type { CliMail } from './cli-deposit.ts';
import { type Answer } from './kept-answer.ts';
import type { TaskBody } from './task-bodies.ts';
import { type TaskDelivery } from './task-delivery.ts';
import { type ArchivedRecord, type TaskRecord } from './task-ledger-rows.ts';
import type { TeamMember } from './team-roster.ts';
/** The most of one message that is told, in characters. */
export declare const TALK_TEXT_MAX = 16000;
/** So long, and so many, words for other hosts are kept: as long as those of a delivery here. */
export declare const TALK_KEEP_MS: number;
export declare const TALK_KEEP_MAX = 256;
/** So many messages one page holds at most, and when none is asked for. */
export declare const TALK_PAGE_MAX = 128;
export declare const TALK_PAGE = 50;
/** A message as one of the stores holds it. `to`: who has it, a session's id or a handle; `team`: the address it was sent to, when that is another. */
export interface Message {
    readonly task: string;
    readonly at: number;
    readonly from: string;
    readonly to: string;
    readonly team?: string;
    readonly text: string;
    readonly cut?: true;
    readonly read?: number;
    readonly answer?: Answer;
    /** When it was put down here, if that was later than `at`. */
    readonly kept?: number;
    /** It came over the wire, and nothing proved that `from` sent it. */
    readonly unproved?: true;
}
/** One for a member on another host, and which host took it: whose receipt for it counts. */
export interface FarMessage extends Message {
    readonly peer: string;
    readonly peerKey?: string;
    readonly peerHost?: string;
}
/** The words that members of teams here sent to members on other hosts: of those the ledger has one line. */
export declare class FarWords {
    private readonly now;
    private readonly file;
    /**
     * @param path - the file, readable for this host's user only: it holds what members said.
     * @param warn - told of a file that could not be read or written, without a word of what it holds.
     */
    constructor(path: string, warn: (message: string) => void, now?: () => number);
    /**
     * One that arrived there, or may have. The first under a number stays, for the day in which the number means that one.
     * @param answer - what came back at once; under a number that is another's it is left out.
     */
    sent({ text, ...message }: Omit<FarMessage, 'cut' | 'answer' | 'read' | 'kept'>, answer?: string): void;
    /** What was answered to it. The last one counts. */
    answered(task: string, text: string): void;
    get(task: string): FarMessage | undefined;
    all(): readonly FarMessage[];
    /** Takes out what is over: called now and then, never by a look. */
    tidy(): void;
    private lasts;
    private lasting;
}
/** A message in a team, and what became of it. */
export interface Said {
    /** When anything of it changed last: what comes later than the last one somebody has read is new to them. */
    readonly seq: number;
    readonly task: string;
    /** One sentence of the owner's to several members: the same at each of them. */
    readonly said?: string;
    readonly at: number;
    /** `host`: from the workbench of a host, or a script there. `unproved`: it only says it is `name`, and nothing proved it. */
    readonly from: {
        readonly handle?: string;
        readonly name: string;
        readonly kind: 'agent' | 'host' | 'owner';
        readonly unproved?: true;
    };
    readonly to: {
        readonly handle: string;
        readonly name: string;
    };
    readonly text: string;
    readonly cut?: true;
    /** `waiting` until it was read, then `taken`; `done` with its receipt; `dead`: nothing comes of it any more, `why` says how that came; `unsure`, of what the owner said to several: nobody can tell now. */
    readonly state: 'waiting' | 'taken' | 'done' | 'dead' | 'unsure';
    readonly why?: 'cancelled' | 'abandoned' | 'evicted' | 'failed' | 'no-receipt';
    readonly taken_at?: number;
    readonly done_at?: number;
    readonly receipt?: Answer;
}
export interface TalkSources {
    /** The open rows of the ledger, and those of its archive. */
    readonly rows: readonly TaskRecord[];
    readonly archived: readonly ArchivedRecord[];
    /** What the stores hold, each store's oldest first. */
    readonly kept: readonly Message[];
    /** What is known of the delivery of a task into a session here. */
    readonly delivery: (task: string) => Pick<TaskDelivery, 'state' | 'sessionId' | 'changedAt'> | undefined;
}
export declare const fromBodies: (bodies: readonly TaskBody[]) => Message[];
/** A mailbox gives its newest first. What came from the workbench to this one alone is nobody's in the team, and a receipt is no message. */
export declare const fromMail: (handle: string, mail: readonly CliMail[]) => Message[];
/**
 * What was said in a team: everything sent to the team itself, whoever sent it, and what one member sent to another.
 * A message from one member to another that are both on other hosts never passes this one.
 */
export declare function talkOf(team: {
    readonly name: string;
    readonly team: string;
    readonly members: readonly TeamMember[];
}, { rows, archived, kept, delivery }: TalkSources): Said[];
/**
 * One page of it, the oldest change first.
 * @param after - what was read up to: everything that changed later, `limit` of it at most, and never one of two that changed in the same moment. Left out, or from a clock that is ahead of this one: the newest.
 * @returns the messages, and what to ask with next. One that changed just now comes once more.
 */
export declare function talkPage(all: readonly Said[], { after, limit, now }: {
    readonly after?: number;
    readonly limit: number;
    readonly now: number;
}): {
    seq: number;
    messages: Said[];
};
