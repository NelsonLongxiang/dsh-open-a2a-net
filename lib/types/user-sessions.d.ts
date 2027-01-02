import { type UserMessage } from '@deepseek-ai/dsh-llm';
import { type IndexedEvents } from './session-events.ts';
import { OWNER_REQUEST_ID, type OnBehalfOf, type OwnerAction, type Speaker } from './superagent/host/owner-delegate-scope.ts';
import type { Machine } from './machine.ts';
import type { SessionMemory } from './machine-stats.ts';
import { type LetIn, type OwnerMatter, type ReportedSession, type SessionElsewhere } from './machine-reports.ts';
import type { BrokenOff } from './session-events-page.ts';
import { type Pickup } from './goal-pickup.ts';
import { type SessionImages } from './session-images.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** An owner's delegate (or the owner at the control API) putting a line into a seat; set by the host only (#951). */
        'a2a-owner-proxy': {
            kind: 'a2a-owner-proxy';
            delegateId?: string;
            delegateName: string;
            requestId?: string;
            mode: OwnerPromptMode;
            onBehalfOf?: OnBehalfOf;
            speaker?: Speaker;
        };
        /** What the owner said outside DSH, as if they had typed it there. Who brought it is for whoever shows it. */
        'a2a-owner-voice': {
            kind: 'user';
            clientTimeZone?: string;
            speaker: Speaker;
            delegateId?: string;
            delegateName: string;
            requestId?: string;
        };
    }
}
/** The longest prompt, in Unicode code points. */
export declare const OWNER_PROMPT_TEXT_MAX = 8000;
/** The prompt route's body limit in bytes: 8000 code points written as \uXXXX escapes (a Python client's default) or as emoji still fit. */
export declare const OWNER_PROMPT_BODY_MAX_BYTES = 100000;
/** How long and how many request ids the host remembers; in memory only (a restart forgets them). */
export declare const OWNER_PROMPT_IDEM_TTL_MS: number;
export declare const OWNER_PROMPT_IDEM_MAX = 256;
export { OWNER_REQUEST_ID };
/** Optional request-correlation header (#951 S3) for user-session read/prompt/stop routes. */
export declare const OWNER_REQUEST_ID_HEADER = "x-dsh-request-id";
/** Generate a host-side audit correlation id when a caller omits request_id (#951 S3). */
export declare function newOwnerAuditRequestId(): string;
export type OwnerPromptMode = 'steer' | 'queue' | 'trigger';
export type SeatRole = 'router' | 'observer' | 'member' | null;
/** A refusal: one status and one code per case (the table in the #951 design, M3). */
export interface UserRefusal {
    readonly ok: false;
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly why?: string;
    readonly images?: readonly string[];
}
/** The request ids seen lately: the key a request id was first used with, and what answered it. Only the host's memory. */
export declare class PromptIdempotency {
    private readonly now;
    private readonly rows;
    constructor(now?: () => number);
    /** @returns the earlier answer for this request id, or undefined; a row older than the ttl is gone. */
    lookup(requestId: string): {
        key: string;
        response: Record<string, unknown>;
    } | undefined;
    /** Remember a request id (its key and answer) before the line is delivered. */
    register(requestId: string, key: string, response: Record<string, unknown>): void;
    /** Forget it again (the delivery threw, so a retry has to be possible). */
    revoke(requestId: string): void;
}
/** The host's store for what a prompt brings besides words (`ctx.get('attachments')`): a picture that went in is part of a message by its reference. */
export interface HostAttachments {
    readonly imageLimits?: {
        readonly maxImageBytes?: number;
    };
    admitPromptContent(content: readonly unknown[]): Promise<readonly unknown[]>;
}
/** What words with images need besides: the images that were brought here, the host's store, and those on their way by their session. */
export interface HostPromptImages {
    readonly images: Pick<SessionImages, 'pin' | 'dataOf'>;
    readonly store: HostAttachments;
    readonly lines: Map<string, Promise<unknown>>;
}
/** What the prompt needs of a live session's agent. */
export interface PromptAgent {
    steer(message: UserMessage): void;
    followup(message: UserMessage): void;
}
/** What the session functions need of the host. */
export interface UserSessionsDeps {
    /** In the host's live session map. */
    live(id: string): boolean;
    /** Registered as joined (live or cold). */
    joined(id: string): boolean;
    archived(id: string): boolean;
    agent(id: string): PromptAgent | undefined;
    role(id: string): SeatRole;
    /** Mark a live session as holding text from beyond this host (the relay lineage mark). */
    taint(id: string): void;
    /** #1281: what the seat must know about the work it holds when a prompt reaches it from outside that work. */
    ticketNotice?(id: string, text: string): string | undefined;
    /** #1281: such a prompt was delivered. */
    prompted?(id: string, text: string): void;
    /** What the host itself does with a line the owner typed ({@link goalCommand}); undefined for words. */
    command?(id: string, text: string): (() => Promise<CommandResult>) | undefined;
    /** Actions that still need the owner's own approval when a deputy speaks (`speaker.via`). */
    deputyConfirm?(): readonly string[];
    /** Left out where the host has no store for images. */
    readonly promptImages?: HostPromptImages;
    readonly idem: PromptIdempotency;
}
/** What the host says of a command it was given. */
export interface CommandResult {
    readonly kind: string;
    readonly text?: string;
}
/** The host's own commands, as far as they are used here. */
export interface HostCommands {
    find(agent: unknown, name: string): unknown;
    execute(agent: unknown, line: string, attachments: readonly never[], signal: AbortSignal): Promise<{
        readonly result: CommandResult;
    } | undefined>;
}
/**
 * `/goal …` as the host's own page takes it. A goal that is paused is resumed by a person's command alone: the host refuses it to the
 * model, whoever spoke to it. Of the host's commands only this one, as others give a session more than the owner's word does.
 * @returns what runs it; undefined for any other text, and on a host without the command.
 */
export declare function goalCommand(commands: () => HostCommands | undefined, agent: unknown, text: string): (() => Promise<CommandResult>) | undefined;
/** Whether and how busy a live seat is: its status and the messages waiting in its inbox (best effort: undefined when the host hides them). */
export declare function seatState(agent: unknown): {
    status?: string;
    queued?: number;
};
/** Whether a loaded session is at work, since when, and when it last did something: `heardAt` is when a piece of an answer last came in. Nothing when the host cannot tell. */
export declare function atWork(agent: unknown, heardAt?: number): {
    readonly state?: 'working' | 'idle';
    readonly since?: number;
    readonly activeAt?: number;
};
/**
 * How a session of this host stands: as `atWork` says, unless its turn stands still until somebody answers on DSH's page (`dialog`), or its last turn broke off
 * and no other has begun (`error`, with `failed` for how).
 */
export declare function standsNow(works: ReturnType<typeof atWork>, asks: boolean, broke: () => BrokenOff | undefined): Pick<UserSessionRow, 'state' | 'why' | 'since' | 'activeAt' | 'failed'>;
export declare function readSeatStatus(agent: unknown): string | undefined;
/** Read one queue independently so an unavailable field never looks like an empty queue. */
export declare function inboxQueue(agent: unknown, key: 'nextTurn' | 'nextStep'): readonly unknown[] | undefined;
/** Project only queue counts and source kinds. Never forward a source object or a message. */
export declare function ownerSeatState(agent: unknown): {
    inbox: {
        nextStep?: number | undefined;
        nextTurn?: number | undefined;
    };
    available: boolean;
    status?: string | undefined;
} | {
    inbox: {
        total: number;
        kinds: {
            [k: string]: number;
        };
        nextStep?: number | undefined;
        nextTurn?: number | undefined;
    };
    status: string;
} | {
    inbox: {
        total: number;
        kinds: {
            [k: string]: number;
        };
        nextStep?: number | undefined;
        nextTurn?: number | undefined;
    };
    available: boolean;
};
/** Waiting messages of a seat: queued for its next turn, steered into this one. Undefined unless both queues are readable. */
export declare function seatQueuesOf(agent: unknown): {
    queued: number;
    steered: number;
} | undefined;
/** The reason kind of the newest finished turn in a session's events. */
export declare function lastTurnReason(events: IndexedEvents): string | undefined;
export type OwnerPromptChannel = 'delegate' | 'browser';
/**
 * The neutral provenance line (#1341): states the verified authorization channel (browser owner login vs owner-authorized
 * ops CLI delegate), the verified identity (and optional onBehalfOf), and the delivery mode. Delegate names are the
 * owner's own words; control characters and brackets are replaced.
 */
export declare function ownerPromptMarker(name: string, mode: OwnerPromptMode, onBehalfOf?: OnBehalfOf, channel?: OwnerPromptChannel): string;
/** Host-written lead block prepended before a deputy's (`speaker.via`) untouched prompt body. */
export declare function ownerDeputyLead(name: string, confirm?: readonly string[]): string;
export interface OwnerPromptInput {
    readonly id: unknown;
    readonly mode: unknown;
    readonly text: unknown;
    /** The numbers of images that were brought here before. */
    readonly images?: unknown;
    readonly requestId?: unknown;
    /** Whose words these are ({@link readSpeaker}). Left out they are the delegate's. */
    readonly speaker?: unknown;
    /** Where the owner is, for their own words: the host reads a time of day in them as the time there. */
    readonly timeZone?: unknown;
    readonly onBehalfOf?: OnBehalfOf;
    /**
     * The calling session's taint: '' when clean. Required with no default, so a caller that forgets it does not compile; a
     * value that is not a string is read as tainted. The HTTP routes cannot see an outside caller's taint and pass '': that is the owner's
     * trust boundary (the owner at the browser, or a delegate the owner issued, counts as the owner typing).
     */
    readonly callerTaint: string;
    /** Who was verified: the delegate record, or the browser owner (id null). */
    readonly delegate: {
        readonly id: string | null;
        readonly name: string;
    };
    /** What the delegate's scope names; absent for one without a scope. */
    readonly scope?: readonly OwnerAction[];
}
export interface PreparedOwnerPrompt {
    readonly ok: true;
    readonly replay?: undefined;
    /** The audit fields of an accepted delivery. */
    readonly audit: Readonly<Record<string, unknown>>;
    /** Deliver it. Call only after the audit line was written. */
    readonly deliver: () => OwnerPromptOutcome;
    /** In place of `deliver` where the host itself does what the owner typed, or takes in images first. */
    readonly run?: () => Promise<OwnerPromptOutcome>;
}
export type OwnerPromptOutcome = {
    readonly ok: true;
    readonly response: Record<string, unknown>;
} | UserRefusal;
export interface ReplayedOwnerPrompt {
    readonly ok: true;
    readonly replay: Record<string, unknown>;
}
/** Validate the target for owner operations on a joined seat, loaded or not. */
export declare function ownerSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'>, id: unknown): {
    ok: true;
    id: string;
} | UserRefusal;
/** Validate the target for owner operations that require a live, joined seat. */
export declare function ownerLiveSeat(deps: Pick<UserSessionsDeps, 'live' | 'joined' | 'archived'>, id: unknown): {
    ok: true;
    id: string;
} | UserRefusal;
/** Validate the prompt fields shared by immediate delivery and release scheduling. */
export declare function validateOwnerPromptFields(input: Pick<OwnerPromptInput, 'mode' | 'text' | 'requestId'>, opts?: {
    readonly allowEmptyText?: boolean;
}): UserRefusal | {
    ok: true;
    mode: OwnerPromptMode;
    text: string;
    requestId: string | undefined;
    chars: number;
    digest: string;
};
/** Whether these words may come from whoever brings them. The owner's own never come from a delegate that is not expressly given that right, nor from a session; `speaker.via` comes only from a delegate scoped to `session.owner-deputy`. */
export declare function speakerRefusal(speaker: Speaker | undefined | null, { delegate, scope, callerTaint }: Pick<OwnerPromptInput, 'delegate' | 'scope' | 'callerTaint'>): UserRefusal | undefined;
/**
 * Only the owner's own voice: valid `speaker` of kind `'owner'`, no deputy `via`, and a caller allowed to bring it
 * (host browser login or `session.owner-voice` delegate). Shared by DSH `answer`, held `answer`, and held `open`.
 */
export declare function ownerOnlySpeaker(rawSpeaker: unknown, actor: Pick<OwnerPromptInput, 'delegate' | 'scope' | 'callerTaint'>): {
    readonly ok: true;
    readonly speaker: Speaker;
} | UserRefusal;
/**
 * Check an owner prompt; write nothing. The cases, one status and code each: words that may not come from whoever brings them
 * ({@link speakerRefusal}), or images without the owner's own voice (403 owner-voice-required); bad `images` 400 images;
 * id spelled wrong 400 id; neither live nor joined 404 unknown-session; archived 409 archived; live but not joined 409 not-joined;
 * joined but not live 409 not-live; mode 400 mode; text empty (unless images are present) or not text 400 text; over 8000 code points
 * 400 text-too-long; request id spelled wrong 400 request-id; a time zone the host does not know 400 time-zone; the request id used
 * before with other content (including different images) 409 request-id-conflict; the same again is a replay; images on a host without
 * attachments 409 no-images; `/goal` with images 422 command; missing uploaded image 409 image-gone.
 * @param deps - the host.
 * @param input - the request and who was verified.
 * @returns a refusal, a replay of the earlier answer, or the audit fields and the delivery to run after the audit is written.
 */
export declare function prepareOwnerPrompt(deps: UserSessionsDeps, input: OwnerPromptInput): UserRefusal | PreparedOwnerPrompt | ReplayedOwnerPrompt;
/** Why a session's goal is stopped and not continuing on its own. */
export type SessionGoalWhy = 'paused' | 'disarmed' | 'blocked' | 'round-limit' | 'complete';
/** Current goal status of a DSH session on this host, read from in-memory goal state or stored projections without loading the session. */
export interface SessionGoal {
    readonly id?: string;
    readonly state: 'active' | 'stopped';
    readonly why?: SessionGoalWhy;
    readonly rounds: number;
    readonly maxRounds: number;
    /** Broken off by a failure that may pass: how often it was taken up again, and when that is tried next. With `why` `rest` or `same-error` it only rests until `next`. */
    readonly pickup?: Pickup;
}
/** Normalize either a live `GoalView` or a stored `GoalProjection` into a row's `goal` summary (never includes objective or blocker text). */
export declare function sessionGoalFrom(raw: unknown, live: boolean): SessionGoal | undefined;
/** What such a goal is, in the words it was set with. They are for the page of the session that the owner opens, and for no row. */
export declare function objectiveFrom(raw: unknown): string | undefined;
/** A goal with what is known of its being taken up again. One that rests has not stopped: its next round is only not due yet. */
export declare function goalWithPickup(goal: SessionGoal, pickup: Pickup | undefined): SessionGoal;
/** The sessions of this host that have neither joined nor been archived: how many there are, and those whose goal is not finished. */
export interface OutsideSessions {
    readonly total: number;
    readonly goals: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly state: string;
        readonly goal: SessionGoal;
    }>;
}
/** What loading a session takes, and what this host lets its sessions take in all, in MiB. One that sleeps and takes as much as that can neither be loaded here nor reset, which loads it too. */
export interface SessionWake {
    readonly takes: number;
    readonly limit: number;
}
/** One row of the session list: a session of this host, or one that another machine tells of ({@link ReportedSession}). */
export interface UserSessionRow extends Omit<ReportedSession, 'state'> {
    readonly team: string | null;
    readonly joined: boolean;
    readonly live: boolean;
    readonly archived: boolean;
    readonly role: SeatRole;
    readonly accepting?: boolean;
    readonly status?: string;
    readonly queued?: number;
    /** `working`, `idle` or `stopped` (with its `why`); a reported session also `lost`. Absent when the host cannot read it. */
    readonly state?: string;
    /** Of a session of this host that has stopped with an `error`: how its last turn broke off. */
    readonly failed?: BrokenOff;
    /** Current goal status of a session of this host, absent when no goal is set. */
    readonly goal?: SessionGoal;
    /** Of a session of this host that is not loaded: nobody has read yet whether it has a goal. */
    readonly goalUnread?: true;
    /** Of a session of this host with a large log, once that was counted. */
    readonly wake?: SessionWake;
    readonly unanswered?: {
        readonly what: string;
        readonly at: number;
    };
    /** When a session of this host that is at work last did something: a line in its log, or a piece of an answer that came in. */
    readonly activeAt?: number;
    /** The machine it runs on, and for one that another machine tells of when that was. */
    readonly machine?: Machine & {
        readonly seenAt?: number;
    };
    /**
     * What the owner can do with it from here: `read` a page of it, `say` something to it, `via` speak as a deputy, `stop` its turn, choose its `model`. Of a session on another
     * machine also whether words can go into the turn at hand (`steer`) and wait for its end (`queue`): a session of this host takes both; and whether it can be opened to an agent (`lets`).
     */
    readonly can: readonly string[];
    /** Of a session on another machine (or a DSH host without queue support): why words cannot be steered, stopped, or recalled, its model not be chosen, or it not be opened to an agent. */
    readonly cannot?: {
        readonly steer?: string;
        readonly stop?: string;
        readonly recall?: string;
        readonly model?: string;
        readonly lets?: string;
    };
    /** Of a session on another machine: the agents the owner lets speak to it (`POST /__dsh_a2a/user/session/lets`). */
    readonly opened?: readonly LetIn[];
}
/** What the list needs beyond UserSessionsDeps. */
export interface UserSessionListDeps extends UserSessionsDeps {
    /** Every session the host knows as live or joined. */
    ids(): readonly string[];
    accepting?(id: string): boolean | undefined;
    name(id: string): string;
    team(id: string): string | null;
    /** Last write of the session's log, when it has one. */
    mtimeMs(id: string): number | undefined;
    /** When a piece of an answer last came in. */
    heardAt?(id: string): number | undefined;
    /** Whether this host lets the owner choose a session's model from here. */
    readonly chooses?: boolean;
    /** Whether this host lets the owner rename its own DSH sessions from here. */
    readonly renames?: boolean;
    /** Whether this host lets the owner recall queued owner words on its own DSH sessions. */
    readonly recalls?: boolean;
    /** Whether this host admits uploaded images for its own DSH sessions. */
    readonly images?: boolean;
    /** Whether the caller holds `session.owner-deputy` and may send `speaker.via` to this host's sessions. */
    readonly deputy?: boolean;
    /** How many words wait for one that is not loaded. */
    waiting?(id: string): number;
    /** What it said last. */
    said?(id: string): ReportedSession['said'] | undefined;
    /** How its last turn broke off, when no other has begun. */
    failed?(id: string): BrokenOff | undefined;
    /** Current goal status of a session of this host, without loading it. */
    goal?(id: string): SessionGoal | undefined;
    /** Whether nobody can tell yet if it has one. */
    goalUnread?(id: string): boolean;
    /** What loading it takes, when its log is large and was counted. */
    wake?(id: string): SessionWake | undefined;
    /** Estimated memory footprint of a live DSH session (omitted for sleeping sessions). */
    memory?(id: string): SessionMemory | undefined;
    unanswered?(id: string): {
        readonly what: string;
        readonly at: number;
    } | undefined;
    /** What it asks of a person and nobody has answered yet. */
    asked?(id: string): readonly OwnerMatter[];
    /** The machine this host runs on. */
    readonly machine?: Machine;
    /** The sessions other machines tell of. */
    reported?(): readonly SessionElsewhere[];
    /** Whether whoever tells of one waits here to be asked for a page, for the owner's words, or for held-session actions. */
    reads?(reporter: string): boolean;
    says?(reporter: string): boolean;
    does?(reporter: string): boolean;
    files?(reporter: string): boolean;
}
/** The most rows of this host's own sessions a list returns, and the most of those others tell of. */
export declare const USER_SESSIONS_MAX = 200;
/**
 * The sessions of this host the owner may read or prompt, and those other machines tell of, newest first. Whatever others tell, it
 * takes none of this host's own off the list. Where those told of have to be cut, the ones that wait for the owner or have stopped
 * stay before all others: nobody has moved them for longest. Those whose window is closed go first.
 * @param deps - the host.
 * @param filter - keep only one canvas team's sessions.
 * @returns the rows and whether the list was cut.
 */
export declare function listUserSessions(deps: UserSessionListDeps, filter?: {
    team?: string;
}): {
    sessions: UserSessionRow[];
    truncated: boolean;
};
