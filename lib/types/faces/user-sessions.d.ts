import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import { TranscriptCache } from '../session-log-page.ts';
import { type DshOpenDeps } from '../dsh-open.ts';
import { type QueueDeps } from '../user-session-queue.ts';
import type { ModelChoice, SessionResets } from '../user-session-reset.ts';
import type { OwnerDelegates } from '../superagent/host/owner-delegate.ts';
import { PromptIdempotency, type OutsideSessions, type SeatRole, type SessionGoal, type SessionWake } from '../user-sessions.ts';
import type { Answered } from '../owner-asks.ts';
import type { OwnerClicks } from '../owner-clicks.ts';
import { type TeamSayHost } from './team-say.ts';
import { type MachineReports, type OwnerMatter } from '../machine-reports.ts';
import type { Machine } from '../machine.ts';
import { type MachineStatsEntry, type SessionMemory } from '../machine-stats.ts';
import type { NotWoken } from '../wake-guard.ts';
import type { Pickup } from '../goal-pickup.ts';
/** The body of a request, as it was read. */
type Body = {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly action?: unknown;
};
export interface UserSessionFaceDeps {
    /** The teams of this host, and the mailboxes of their members, for what is said to several of them. */
    readonly teamSay?: TeamSayHost;
    readonly ctx: Context;
    readonly controlRoute: (handler: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readonly readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: Body) => void, maxBytes?: number, asWritten?: boolean) => void;
    /** The host's live sessions. */
    readonly liveSessions: {
        has(id: string): boolean;
        get(id: string): unknown;
        keys(): Iterable<string>;
    };
    /** When a piece of an answer last came in for a session that is loaded. */
    readonly heardAt?: (id: string) => number | undefined;
    /** What a loaded session asks of a person and nobody has answered yet. */
    readonly asked?: (id: string) => readonly OwnerMatter[];
    /** Answer an open question waiting on a loaded session (`POST /__dsh_a2a/user/session/answer`). */
    readonly answerAsk?: (id: string, key: string, answers: readonly Answered[]) => boolean;
    readonly joinedSessions: {
        has(id: string): boolean;
        list(): readonly string[];
    };
    readonly archived: (id: string) => boolean;
    readonly sessionLogRoots: () => readonly string[];
    readonly transcriptCache?: TranscriptCache;
    readonly scanSessionLogList: () => Array<{
        id: string;
        mtimeMs: number;
        sizeBytes?: number;
    }>;
    /** What loading each large session of this host takes; the host's limit is asked for once for a whole list. */
    readonly wakes?: () => (id: string, size?: number) => SessionWake | undefined;
    /** Estimated memory footprint of a live DSH session (counted log heap or 9x log size). */
    readonly sessionMemory?: (id: string, size?: number) => SessionMemory | undefined;
    /** Latest local machine & DSH host stats sample, merged with reporters into `machineStats`. */
    readonly localMachineStats?: () => MachineStatsEntry | undefined;
    readonly nameOf: (agent: unknown) => string;
    readonly teamOf: (agent: unknown) => string;
    /** What is known of a session the host unloaded or has not loaded: its name and team, the model it goes on with, how its goal stands and what that is. */
    readonly asleepRow?: (id: string) => {
        readonly name?: string | undefined;
        readonly team: string;
        readonly choice?: ModelChoice | null | undefined;
        readonly goal?: SessionGoal | undefined;
        readonly goalRead?: boolean | undefined;
        readonly objective?: string | undefined;
    } | undefined;
    /** Reads the host's list of its stored sessions again. Until then `asleepRow` leaves out the model of one that was loaded since it was read last. */
    readonly readStored?: () => Promise<void>;
    /** The sessions of this host that have not joined: how many there are, and those whose goal is not finished. */
    readonly outside?: () => OutsideSessions;
    /** How this plugin takes up the goal of a loaded session again after the model broke it off. */
    readonly pickup?: (id: string) => Pickup | undefined;
    /** Actions that still need the owner's own approval when a deputy speaks (`speaker.via`). */
    readonly deputyConfirm?: () => readonly string[];
    /** What waits on this host for a press of its owner. */
    readonly clicks?: OwnerClicks;
    readonly roleOf: (id: string) => SeatRole;
    readonly memberAccept?: {
        get(id: string): boolean | undefined;
        set(id: string, accepting: boolean): void;
    };
    /** Mark a live session as holding text from beyond this host. */
    readonly taint: (id: string) => void;
    /** #1281: see UserSessionsDeps. */
    readonly ticketNotice?: (id: string, text: string) => string | undefined;
    readonly prompted?: (id: string, text: string) => void;
    readonly idem?: PromptIdempotency;
    /** Load the seat first when it is joined and not running; says why it is not there when that failed. */
    readonly awaken?: (id: string) => Promise<NotWoken | undefined>;
    /** Ask a joined seat awake without waiting for it. */
    readonly wake?: (id: string) => void;
    readonly releasePath?: string;
    readonly ownerDelegates?: Pick<OwnerDelegates, 'scheduledDelegateActive' | 'auditReleaseTimer'>;
    readonly warn?: (message: string) => void;
    /** The words that wait for a session. */
    readonly queue?: Pick<QueueDeps, 'stored' | 'kept' | 'takeBack'>;
    /** Emptying a session in place. */
    readonly resets?: SessionResets;
    /** What other machines tell of their sessions. */
    readonly machineReports?: MachineReports;
    /** The machine this host runs on, once it is known. */
    readonly machine?: () => Machine | undefined;
    /** Local DSH session opening: join newly created session, read session presets, and check wake memory budget. */
    readonly dshOpen?: Pick<DshOpenDeps, 'presetOf' | 'checkMemory' | 'join'>;
    /** The folder a session of this host works in, loaded or not; empty when none is known, undefined when there is no such session. */
    readonly folderOf?: (id: string) => Promise<string | undefined>;
    /** Display name of any local session (live, sleeping, or unjoined), without waking it; undefined when unknown. */
    readonly sessionName?: (id: string) => string | undefined;
    /** Clear a manual owner `seatNames[id]` override after a DSH session is renamed. */
    readonly clearSeatName?: (id: string) => void;
}
/**
 * #282 S1: map a user-session control-face refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export declare function userSessionRefusalNext(code: string, why?: unknown): string;
/**
 * Register the owner session routes.
 * @param webServer - the host's web server.
 * @param d - what they need from the host.
 * @returns whether an owner release is armed for a session.
 */
export declare function registerUserSessionFaces(webServer: WebServer, d: UserSessionFaceDeps): (id: string) => boolean;
export {};
