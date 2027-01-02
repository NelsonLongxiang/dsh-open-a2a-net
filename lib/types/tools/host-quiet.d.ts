import type { Context } from '@deepseek-ai/cordis';
import type { QueueRow } from '../queue-guard.ts';
export interface HostQuietSnapshot {
    readonly at: string;
    readonly sessions: number;
    readonly running: string[];
    readonly queued: number;
    readonly inFlight: number;
}
/** Minimal agent surface read by {@link buildHostQuietSnapshot}. */
export interface HostQuietAgent {
    readonly id: unknown;
    readonly status?: unknown;
    readonly inbox?: unknown;
}
export interface HostQuietSnapshotInput {
    readonly liveRoots: ReadonlyMap<string, HostQuietAgent>;
    readonly sessionNodes?: ReadonlyMap<string, HostQuietAgent>;
    readonly isArchived?: (id: string) => boolean;
    readonly id8: (id: string) => string;
    readonly sessionTeamOf: (agent: HostQuietAgent) => string;
    readonly ledgerRows: () => readonly QueueRow[];
    readonly inFlightCount: () => number;
    readonly extraQueued?: () => number;
    readonly now?: () => Date;
}
/**
 * Project the host's live sessions, queued work and in-flight routes into the strictly allowlisted quiet-check shape.
 * Never copies or forwards arbitrary properties from agents, ledger rows, config, or team state.
 */
export declare function buildHostQuietSnapshot(input: HostQuietSnapshotInput): HostQuietSnapshot;
export interface HostQuietDeps extends HostQuietSnapshotInput {
    readonly ctx: Context;
    /** True when the calling session is a local superagent team member (non-observer or observer). */
    readonly isTeamMember?: (sessionId: string) => boolean;
    readonly a2aJoinGateRefusal: (exec: {
        agent?: {
            id: unknown;
        };
    } | undefined) => void;
}
export declare function registerHostQuiet(d: HostQuietDeps): void;
