import type { IndexedEvents } from './session-events.ts';
import { type Speaker } from './superagent/host/owner-delegate-scope.ts';
/** One thing that happened, in the form a DSH log has for it. */
export interface PageEvent {
    readonly type: 'user/message' | 'assistant/message' | 'tool/result' | 'turn/start' | 'turn/end' | 'deliverables/presented';
    /** Its place in the log. It grows from the older to the newer and never changes; it is no count. */
    readonly seq: number;
    readonly time?: number;
    readonly data: Readonly<Record<string, unknown>>;
    /** On a page of words only: how many tools were called after these words and before the next. */
    readonly steps?: number;
}
export interface EventsAsked {
    /** Only what stands before this place. */
    readonly before?: number;
    /** Of the newest page only what came after this event, the newest that whoever asks has. */
    readonly after?: number;
    readonly limit: number;
    /** How much of each text, and of each tool's arguments, the page carries. */
    readonly chars: number;
    /** From which character on: to read on in a text that a page had to shorten. */
    readonly skip?: number;
    /** Only what was said, with the number of steps between. */
    readonly said?: boolean;
    /** Preserve `user/message` `data.id` on the returned page events (used by reception desk cold talk reads). */
    readonly messageId?: boolean;
    /** Of a harness's log: who said what stands at this place from the owner's page. In the log such words stand like those typed into the window. */
    readonly whose?: (place: number) => FromPage & Lined | undefined;
}
/** Who said something from the owner's page, and the number it was sent under. */
export interface FromPage {
    readonly speaker: Speaker;
    readonly request_id?: string;
}
/** Whether it went into a console of Windows, where a line behind it says which way it came. */
interface Lined {
    readonly lined?: boolean;
}
/** Non-owner sender category shown on queued messages (`GET /__dsh_a2a/user/session`). */
export declare const QUEUED_FROM_KINDS: readonly ["deputy", "agent", "a2a", "schedule", "goal", "plugin"];
export type QueuedFromKind = typeof QUEUED_FROM_KINDS[number];
export interface QueuedFrom {
    readonly kind: QueuedFromKind;
    readonly name?: string;
}
/** What waits for a session that it has not read yet: owner entries carry `said` (+ optional `text`/`request_id`/`cut`/`lost`); non-owner entries carry `from` (+ `text` where it is kept, + `lost`), never `said`. */
export interface Waiting {
    readonly text?: string;
    readonly at: number;
    readonly request_id?: string;
    readonly cut?: true;
    readonly said?: string;
    readonly lost?: string;
    readonly why?: string;
    readonly from?: QueuedFrom;
}
/** How a session stands at the moment its newest page is read. What is not known is left out. */
export interface Standing {
    /** As on the owner's list, with the reason when it has stopped. */
    readonly state?: string;
    readonly why?: string;
    /** Since when it has been at work. */
    readonly since?: number;
    /** When it last did something there: a line in its log, or a piece of an answer that came in. Only of one that is at work, by the host that has it loaded. */
    readonly activeAt?: number;
    /** The model it uses, by the id its maker gives it, and how hard it was told to think. Without `effort` the model thinks as it does by itself, or its log does not say. */
    readonly model?: string;
    readonly effort?: string;
    /** How many tokens the conversation takes, and for how many the model has room. */
    readonly context?: {
        readonly used: number;
        readonly window?: number;
    };
    readonly todos?: ReadonlyArray<{
        readonly content: string;
        readonly status: string;
    }>;
    /** What it is to reach, in the words that was set with, and which goal that is; `cut` when the words go on. */
    readonly goal?: {
        readonly id?: string;
        readonly objective: string;
        readonly cut?: true;
    };
}
export interface EventsPage {
    /** From the older to the newer. */
    readonly events: readonly PageEvent[];
    /** On the newest page only. */
    readonly now?: Standing;
    /** On the newest page only, the oldest first: what waits for the session that it has not read yet. */
    readonly queued?: readonly Waiting[];
    /** The `before` to go on with. Absent when the log's beginning was reached; a page that was full just there still has it. */
    readonly next?: number;
    /** Steps read already that belong to the last words on the page before this one. */
    readonly steps?: number;
    /** The event whoever asks has is not there any more: the log was begun anew, and this page takes the place of all that was shown. */
    readonly anew?: true;
}
type Block = Readonly<Record<string, unknown>>;
/** How a line of a harness's log is read. */
export type LogReader = (line: string, at: number) => {
    /** Where it stands among the others, counted as the events' `seq`. */
    readonly place?: number;
    /** What it says happened, from the older to the newer; nothing for a line that says something else. */
    readonly events: readonly PageEvent[];
    /** What it says of how the session stands. */
    readonly tells?: Tells;
    /** A tool's result; before it in the log the calls the tool made while it ran, as a run of code does; and where it `began`: all by the tool's own call. */
    readonly within?: {
        readonly tool: unknown;
        readonly call?: Block;
        readonly began?: true;
    };
};
/** `choice`: the model with its effort, which belong together; `model`, `level`: either of them alone, chosen anew after that. */
type Tells = {
    readonly choice?: {
        readonly model: unknown;
        readonly effort?: unknown;
    } | undefined;
    readonly model?: unknown;
    readonly level?: unknown;
    readonly used?: unknown;
    readonly window?: unknown;
    readonly todos?: unknown;
};
/** The lines of a log from the last to the first, each with the place it begins at. */
export type LinesBack = Iterable<{
    readonly text: string;
    readonly at: number;
}>;
/** How a session stands, built anew from the fields that are known and as they should be: some of it is told by another machine. */
export declare function standing(value: unknown): Standing;
/** Whether the texts of a page begin where they were asked to. A program of a release that does not know `skip` gives their beginning each time. */
export declare const readsOn: ({ events }: EventsPage) => boolean;
/** Make a page of a log's lines. */
export declare const eventsPage: (lines: LinesBack, read: LogReader, asked: EventsAsked, begun?: number) => EventsPage;
/** The lines of a plain log. Read the line containing `before` whole. A limited preview omits a partial line at its older end. */
export declare function plainLinesBack(path: string, before?: number, maxBytes?: number): Generator<{
    text: string;
    at: number;
}>;
/** What waits as a page has it: window-typed / owner / non-owner entries keep text (cut to `asked.chars` when given, stripped of window pictures); recallable owner entries keep `said` + `at` (+ optional `lost`, or `why` they still wait), non-owner entries carry `from` without `said`. What stands there twice under one number is there once, in read order. */
export declare const queuedOn: (waits: ReadonlyArray<Readonly<{
    readonly text?: unknown;
    readonly lined?: unknown;
    readonly cut?: unknown;
    readonly said?: unknown;
    readonly request_id?: unknown;
    readonly at?: unknown;
    readonly lost?: unknown;
    readonly why?: unknown;
    readonly from?: unknown;
}>>, asked?: Pick<EventsAsked, "chars">) => Waiting[];
/**
 * A page as another machine brings it (src/machine-asks.ts), built anew from the fields a page has: whatever else came with it, or
 * has another form, does not go to the owner.
 * @returns undefined when it is no page.
 */
export declare function readEventsPage(value: unknown): EventsPage | undefined;
/** Whose words a DSH message is: the kind of its source, and who spoke, with the number it was sent under, when they came from outside and that was said. */
export declare function sourceShown(source: unknown): {
    readonly kind: string;
} & Partial<FromPage> | undefined;
/**
 * How a turn broke off: the host's own code for what failed, `max-tokens` when the model had said as much as it may, `interrupted` when the host went down in
 * the middle of it. Nothing of one that ended by itself or was stopped.
 */
export declare function brokeOff(reason: unknown): string | undefined;
/** What the number of an event in a DSH session's own log is counted on by for the one it has on a page. */
export declare const dshShift: (path: string) => number;
/** A page of a DSH session's log, whose lines are numbered. */
export declare const dshEventsPage: (path: string, asked: EventsAsked) => EventsPage;
/** How the last turn of a DSH session broke off (`brokeOff`), when, and after which words to it: their `seq`, when they stand no further back than a log is read. */
export interface BrokenOff {
    readonly code: string;
    readonly at: number;
    readonly after?: number;
}
/**
 * What a DSH session itself said last, no more than `most` characters of it (none are looked for with 0), and how its last turn broke off, when it did and no
 * other has begun. A log is not looked through for longer than `ms`. It is read of a session that is not loaded: a turn without an end is one in whose middle
 * the host went down.
 */
export declare function dshLast(from: IndexedEvents | string, most: number, ms?: number): {
    readonly said?: {
        readonly text: string;
        readonly at: number;
    };
    readonly failed?: BrokenOff;
    readonly unanswered?: {
        readonly what: string;
        readonly at: number;
    };
};
/** A model and an effort that were chosen in the window of a Claude Code session. At work nothing in its log says so. */
export interface Chosen {
    readonly model: unknown;
    readonly effort?: unknown;
    /** Somebody named the effort: it does not just come with the model. */
    readonly named?: boolean;
    /** The place in the log from which on this counts. */
    readonly from: number;
    /** Whether its user has said something since, and whether an answer was made with this model. */
    readonly said?: boolean;
    readonly took?: boolean;
}
/**
 * What stands of such a choice by now, with what its user has changed of it since, for the next time. Nothing once the answers say more: one to words that came after it, or one that was
 * made with another model after this one had answered. Until then they may still be made with what it had before.
 */
export declare function choiceSince(path: string, { from, ...chosen }: Chosen): Chosen | undefined;
/** What waits in a harness log, the oldest first, with the place in the log where it came in. */
type WaitsInLog = Array<{
    readonly text: string;
    readonly at: number;
    readonly place: number;
}>;
/** What waits for a session of another harness that is at work, or did when its log was only so long, by the harness; none where its log does not say it. */
export declare const waitsOf: Readonly<Record<string, (path: string, before?: number, all?: boolean) => WaitsInLog>>;
/**
 * What a log tells of words on their way to its session: they `came` into its line, or stand there as said, by a `person` or via `peer` inbox, and after
 * they `waited` in the line or not. What it does not say is undefined.
 */
export interface WordStep {
    readonly place: number;
    readonly at: number;
    readonly text?: string | undefined;
    readonly came?: boolean;
    readonly person?: boolean;
    readonly peer?: boolean;
    readonly waited?: boolean | undefined; /** Codex read it beside a tool's result, out of a hook of ours. */
    readonly hooked?: boolean; /** The number Codex has it under from whoever sent it. */
    readonly key?: string;
}
/** Those steps from a place in the log of another harness's session on, the oldest first; `end` is where to go on from the next time. */
export declare function wordSteps(harness: string, path: string, from: number): {
    readonly steps: readonly WordStep[];
    readonly end: number;
};
/** A page of the log of another harness's session, by the harness. */
export declare const eventsPageOf: Readonly<Record<string, (path: string, asked: EventsAsked) => EventsPage>>;
export {};
