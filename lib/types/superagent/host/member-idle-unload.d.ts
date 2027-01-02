/**
 * #990: unload a session joined to the network whose runtime has been idle past a
 * threshold and that has no in-flight ticket or queued turn: a team's router,
 * observer, assistant or member, or a session outside every team.
 *
 * The installed host exposes no public session dispose/unload/close API.
 * `SessionController.resolveAgent` resumes a cold session; `AgentHandle.dispose`
 * is only available to the owner that created the handle. This path therefore
 * disposes the unique Cordis effect labeled `agentLoop.lifecycle(<id>)`, the
 * same ownership the host tears down when a session closes. Disposing that
 * outer effect releases runtime residency. It does not delete session
 * persistence, team tickets, or team goals. What comes for the session next
 * wakes it through the normal `resolveAgent` resume.
 *
 * Rollback switch: `superagentIdleUnload: false` (or the process env
 * `DSH_SUPERAGENT_IDLE_UNLOAD=0`, which forces the same switch off).
 */
export declare const IDLE_UNLOAD_ENV = "DSH_SUPERAGENT_IDLE_UNLOAD";
export declare const IDLE_UNLOAD_SWEEP_INTERVAL_MS: number;
/** What the host still does at a session's end holds it for a few seconds more (projection-cache and subprocess timers run up to 5 s): after this its memory can be given back. */
export declare const IDLE_UNLOAD_SETTLE_MS = 6000;
/** Upper bound on the resume owed to a wake that waited through a release; a slower one is left to that waiter's own retry. */
export declare const IDLE_UNLOAD_RESUME_TIMEOUT_MS: number;
/** How long a sweep waits for one unload: what a plugin still does at a session's end may never finish, and the others are due as well. */
export declare const IDLE_UNLOAD_RELEASE_TIMEOUT_MS: number;
/** How long a seat counts as open in a page after the page last said so. A hidden tab's timers run about once a minute. */
export declare const OPEN_IN_PAGE_MS: number;
/** What a session showed when it was unloaded for being idle, and since when it is. */
export interface Asleep {
    readonly since: number;
    readonly name?: string | undefined;
    readonly preset?: string | undefined;
    readonly workspace?: string | undefined;
    readonly title?: SessionTitle | undefined;
    /** The tools it saw: some are registered on a session alone, and count as registered on this host while it sleeps. */
    readonly tools?: readonly string[] | undefined;
    /** Its newest turns and how the last one ended: its team's observer reads them without loading it. */
    readonly recent?: import('../../session-transcript.ts').RecentTranscriptProjection | undefined;
    readonly stopReason?: string | undefined;
}
type StoredChoice = import('../../user-session-reset.ts').ModelChoice | null | undefined;
/** What the host's own list says of each session it has stored, read without loading any, the last used first. */
export declare function storedSessions(controller: unknown): Promise<Map<string, {
    title?: unknown;
    workspace?: string;
    folder?: string | undefined;
    preset?: unknown;
    choice?: StoredChoice;
    queued?: unknown;
    steered?: unknown;
    goal?: unknown;
    talk: boolean;
}>>;
/** A session's title in the host's list, when it has one, and whether a person set it, when that is known. */
export interface SessionTitle {
    readonly title?: string;
    readonly pinned?: boolean;
}
export type IdleGoalPhase = 'none' | 'active' | 'paused' | 'blocked' | 'complete' | 'unknown';
export interface IdleUnloadMember {
    readonly sessionId: string;
    readonly loaded: boolean;
    readonly archived: boolean;
    readonly busy: boolean | undefined;
    readonly idleSinceMs: number | undefined;
    readonly queues: {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    readonly shellJobsQuiet: boolean | undefined;
    readonly executorBackgroundJobs: boolean | undefined;
    readonly materializing: boolean | undefined;
    /** Whether an unload of it is still under way, longer than the sweep waited for it. */
    readonly unloading: boolean;
    readonly openTickets: number | undefined;
    readonly pendingOutbox: number | undefined;
    readonly pendingDecisions: number | undefined;
    readonly unsettledTasks: boolean | undefined;
    /** Whether a subagent under the member is running: what it ends with goes to a loaded session only. */
    readonly subagentRunning: boolean;
    /** Whether a release the owner armed waits to go into the session: it fires into a running seat only. */
    readonly armedRelease: boolean;
    /** Shared terminals belong to the member's runtime but do not write to its session log. */
    readonly hostingTerminal?: boolean;
    /** Whether a page holds the member open: on the hosts in use such a page cannot write to it again once it was unloaded. */
    readonly openInPage: boolean;
    /** Whether the host goes on with the session's goal by itself; `undefined` when that cannot be read. */
    readonly goalRunning: boolean | undefined;
    /**
     * #1488: why the plugin's wake guard would refuse to load the member again whatever memory does (it is in
     * `wakeExcludeSessions`, or its log alone would fill the wake budget). Such a member
     * stays loaded: unloaded, the work that comes for it could not wake it.
     */
    readonly wakeRefusal?: string | undefined;
}
/** The rollback switch. Unset env does not override config; `0`/`false`/`off` forces off. */
export declare function idleUnloadEnabled(configFlag: boolean | undefined, env?: string | undefined): boolean;
/** Last activity is the newest event's own timestamp. Missing time fails closed; creation age is not idle time. */
export declare function lastActivityMs(events: {
    readonly length: number;
    at(index: number): unknown;
} | undefined): number | undefined;
export declare function unloadBlockers(member: IdleUnloadMember, nowMs: number, thresholdMs: number): string[];
interface OwnerFiber {
    readonly _disposables?: Iterable<unknown>;
    getEffects?: unknown;
}
export declare function findLifecycleDispose(fibers: readonly OwnerFiber[], id: string, effectSymbol: symbol): {
    ok: true;
    dispose: () => Promise<void>;
} | {
    ok: false;
    reason: string;
};
export interface IdleRuntimeHost {
    get(name: string): unknown;
}
/** Drop one loaded session's runtime. Persistence, tickets and team goals are not deleted. */
export declare function releaseIdleRuntime(ctx: IdleRuntimeHost, symbols: {
    readonly effect: symbol;
    readonly original: symbol;
}, id: string): Promise<{
    ok: true;
} | {
    ok: false;
    reason: string;
}>;
/**
 * The host keeps the last sessions it read, up to seven whole logs, until it has read as many others: one that was put to sleep
 * stays in memory with them. Lets go of each that is not loaded, except what is just being read.
 * @returns whose they were.
 */
export declare function dropSessionsRead(ctx: IdleRuntimeHost, loaded: (id: string) => boolean): string[];
/**
 * #1488: what the release path needs from a host-side session holder. All of it is injected, so the
 * real-host probe runs this very function instead of a copy of it.
 */
export interface HeldSlotLike<T> {
    /** Runs `release` while every wake for `id` waits on it; resolves to whether anyone waited. */
    holdDuring(id: string, release: () => Promise<boolean>, after: (released: boolean) => Promise<T>): Promise<boolean>;
}
export type ReleaseOutcome = {
    ok: true;
} | {
    ok: false;
    reason: string;
    cause?: string;
};
export interface ReleaseMemberRuntimeDeps<T> {
    readonly coordinator: HeldSlotLike<T>;
    /** The member's loaded node as the plugin's own registry sees it. */
    readonly nodeOf: (id: string) => T | undefined;
    /** Whether the node is idle: only an idle runtime may be unloaded. */
    readonly isIdle: (node: T) => boolean;
    /** How many session events the node holds; `< 1` means unknown. */
    readonly eventsOf: (node: T) => number;
    readonly seatQueues: (id: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    /** Members being unloaded right now: nothing may be handed to them meanwhile. */
    readonly unloading: {
        add(id: string): void;
        delete(id: string): void;
    };
    readonly forget: (id: string) => void;
    readonly releaseIdleRuntime: (id: string) => Promise<ReleaseOutcome>;
    /** The resume owed to a waiter: resolves to the live agent, or rejects. */
    readonly resume: (id: string) => Promise<T>;
    readonly log?: (message: string) => void;
}
/**
 * #1488: unload one idle member. The wake slot is held for the whole release, so a wake that
 * arrives meanwhile waits instead of being taken by the disposing agent (a delivery is handed no
 * node then: see `deliverToMember`).
 *
 * The resume is owed to a waiter and to nobody else. `coordinator.holdDuring` runs `resume` only
 * when something actually waited on the slot; with nobody waiting the member stays released. An
 * unconditional resume here reloaded the whole history right after every unload, gave the memory
 * back and appended a session event that restarted the idle clock, so the unload achieved nothing.
 */
export declare function releaseMemberRuntime<T>(deps: ReleaseMemberRuntimeDeps<T>, id: string): Promise<ReleaseOutcome>;
export type DeliveryResult = boolean | {
    ok: true;
    messageId: string;
};
/** `deliver` puts the text on the node and is the only place that touches the node's own shape. */
export interface DeliverToMemberDeps<T> {
    /** Puts the text on a node; answers what the host accepted. */
    readonly deliver: (node: T, text: string) => DeliveryResult;
    /** The member's node when it may be handed something; `undefined` while it is being unloaded. */
    readonly nodeOf: (id: string) => T | undefined;
    /** The cold-path nudge used when the node is absent: it wakes a member the host unloaded for being idle. */
    readonly wakeForHandover: (id: string) => unknown;
}
/**
 * #1488: deliver a turn to a local member. While its runtime is being unloaded the host still
 * answers with the disposing agent and drops its inbox, so no node is handed out then (`nodeOf` is
 * `undefined`) and the delivery takes the cold path: it is refused and the wake is nudged. A refused
 * turn is the team's to send again (only an explicit `false` lets it), so it runs exactly once, on
 * the woken runtime. Nothing is queued here for later: a turn put on the resumed runtime and also
 * refused would run twice.
 */
export declare function deliverToMember<T>(deps: DeliverToMemberDeps<T>, id: string, text: string): DeliveryResult;
/** What `work` comes to, or undefined when that takes longer than `ms`. The work itself goes on. */
export declare function within<T>(work: Promise<T>, ms: number): Promise<T | undefined>;
/** The slice of the host's session controller the resume needs. */
export interface ResumeFace<T> {
    /** resolve-or-resume: answers the live agent, or a result carrying an error. */
    resolveAgent(id: unknown): Promise<{
        agent?: T;
        error?: {
            message?: string;
        };
    }>;
}
/** Loading a session takes longer than whoever waits for it does: the host goes on with it. */
export declare class StillLoading extends Error {
    constructor(waitedMs: number);
}
/**
 * #1488: the resume owed to a wake that waited through an idle unload. It is bounded:
 * a resume slower than `timeoutMs` rejects, and that waiter's own retry takes the next turn. It is
 * never run to keep a member warm.
 */
export declare function resumeReleasedMember<T>(face: ResumeFace<T> | undefined, id: unknown, timeoutMs: number): Promise<T>;
export interface IdleUnloadSweepDeps {
    readonly enabled: () => boolean;
    readonly thresholdMs: number;
    readonly nowMs?: () => number;
    readonly members: () => readonly IdleUnloadMember[];
    readonly release: (sessionId: string) => Promise<{
        ok: boolean;
        reason?: string;
    }>;
    readonly releaseTimeoutMs: number;
    /** Told why each loaded session stays loaded, by session, whenever the sweep has read them: no reason for one whose turn is next. */
    readonly awake?: (why: ReadonlyMap<string, readonly string[]>) => void;
    readonly log?: (message: string) => void;
}
/**
 * Release every session that is due, one after another and each once; one that takes too long is left to itself. All are
 * read again before each release: one takes a while, and what came meanwhile counts. Any probe uncertainty is a skip, not a release.
 * A session is out of reach for as long as its unload lasts: while two do not finish, whatever holds them up, no other is begun.
 */
export declare function runIdleUnloadSweep(deps: IdleUnloadSweepDeps): Promise<{
    unloaded: readonly string[];
}>;
/** What a team holds for one of its members. */
export interface IdleWorkload {
    readonly sessionId: string;
    readonly openTickets: number;
    readonly pendingOutbox: number;
    readonly pendingDecisions: number;
    readonly executorBackgroundJobs: boolean;
}
export interface IdleUnloadCollectDeps {
    /** Every session joined to the network. */
    readonly sessions: () => readonly string[];
    /** What the teams hold for their members. Any other session has no row, and holds no ticket of its own. */
    readonly workloads: () => readonly IdleWorkload[];
    readonly sessionOf: (sessionId: string) => unknown;
    readonly archived: (sessionId: string) => boolean;
    readonly materializing: (sessionId: string) => boolean | undefined;
    readonly unloading: (sessionId: string) => boolean;
    readonly seatQueues: (sessionId: string) => {
        readonly queued: number;
        readonly steered: number;
    } | undefined;
    readonly jobsService: unknown;
    readonly goalsService: unknown;
    readonly eventsOf: (agent: unknown) => {
        readonly length: number;
        at(index: number): unknown;
    } | undefined;
    readonly unsettled: (sessionId: string) => boolean | undefined;
    readonly subagentRunning: (sessionId: string) => boolean;
    /** Whether an owner release waits to fire into the seat. */
    readonly armedRelease: (sessionId: string) => boolean;
    readonly hostingTerminal?: (sessionId: string) => boolean;
    readonly openInPage: (sessionId: string) => boolean;
    /** When the session was loaded: one just opened, or just woken, is not idle yet, however old its last event is. */
    readonly loadedAtMs: (agent: unknown) => number | undefined;
    /** #1488: the reason the wake guard would refuse to load the member again whatever memory does; `undefined` when it would not. */
    readonly wakeRefusal?: (sessionId: string) => string | undefined;
    /** Whether its goal is about to be taken up again: only a loaded session's can be. */
    readonly goalPickup?: (sessionId: string) => boolean;
}
export declare function readShellJobsQuiet(jobsService: unknown, sessionId: string): boolean | undefined;
export declare function readGoalPhase(goalsService: unknown, agent: unknown): IdleGoalPhase;
/**
 * Whether the host goes on with the session's goal by itself, which an unload would end: that a goal is armed is kept in
 * memory only. The goal and its phase are in the session's log, so one that waits for somebody holds nothing.
 */
export declare function readGoalRunning(goalsService: unknown, agent: unknown): boolean | undefined;
export declare function readBusy(agent: unknown): boolean | undefined;
/** What the sweep reads of every joined session. A thrown reader fails the sweep closed (no release). */
export declare function collectIdleUnloadMembers(deps: IdleUnloadCollectDeps): IdleUnloadMember[];
export {};
