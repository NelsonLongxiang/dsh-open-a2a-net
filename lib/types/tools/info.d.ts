import type { TaskRecord } from '../task-ledger-rows.ts';
import { type DeliveryCapacitySnapshot } from '../task-delivery-capacity.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Config } from '../index.ts';
import type { CardCacheEntry, InFlightRoute, RouteActivityEntry } from '../runtime.ts';
import type { A2aPeerCard } from '../types.ts';
import type { DescriptionAlias } from '../superagent/host/tool-manifest.ts';
import type { ZoneCardFetch } from '../zone.ts';
import type { CardFetchOutcome } from '../a2a-client.ts';
import type { CanvasStore } from '../canvas-store.ts';
import type { IdempotencyStore } from '../idempotency-store.ts';
import type { JoinedSessions } from '../joined-store.ts';
import type { PeerStore } from '../peer-store.ts';
import type { TaskLedger } from '../task-ledger.ts';
/**
 * #61/#63 owner ruling 2026-11-17 (probe tiering, partial): every probed row carries a four-value verdict. "slow" is a
 * reachable peer whose card fetch took longer than maxLatencyMs; it stays reachable:true. The stateful parts of the old
 * ladder (two consecutive degradations => dead, minScore, the T2 session-liveness tier) are retired.
 */
export declare const PROBE_VERDICTS: readonly ["reachable", "slow", "rejected", "unreachable"];
export type ProbeVerdict = typeof PROBE_VERDICTS[number];
export declare const PROBE_MAX_LATENCY_MS = 2000;
export declare const PROBE_MAX_LATENCY_CAP_MS = 60000;
/** A positive finite bound in whole milliseconds (at least 1), capped; anything else falls back to the default. */
export declare const probeLatencyBound: (value: unknown) => number;
/** A directory row as a2a_teams publishes it: the declared fields only. */
export declare function publicTeamRow(row: DirectoryTeamRow): DirectoryTeamRow;
export type DirectoryTeamRow = {
    memberRef?: string; /** That session of the host whose key signed the card; for this host alone, never published. */
    ownerRef?: string;
    team: string;
    session: string;
    name: string;
    seatName?: string;
    kind?: 'canvas';
    owner?: string;
    memberCount?: number;
    description: string;
    local?: boolean;
    origin?: string;
    workspace?: string;
    via?: string; /** The harness it says it runs in (src/harness.ts). */
    harness?: string;
    legacy?: boolean; /** gh#106: the peer's last card fetch missed — this row is its kept card, not a live answer. */
    unreachable?: boolean; /** The peer canvas this remote session shares with a joined session of this host (S5 scope by the owner's board). */
    sharedVia?: string; /** Its host tells of it as not there; for the owner's page of a team, not in the tool's public output. */
    offline?: boolean; /** Internal S5 scope hint, stripped before the tool's public output. */
    canvasMembers?: readonly string[];
};
export type Whose = 'to-you' | 'from-you' | 'others';
/** Whether a task of this host's ledger is with the session that asks (one handed on is its new holder's), or came from it. Nothing is said of one to a canvas whose taker is not known, nor to the host. */
export declare function whoseOf(me: string | undefined, row: Pick<TaskRecord, 'team' | 'deliveredTo' | 'delegations' | 'sender'>): {
    whose?: Whose;
};
/** Everything the information-plane tools capture from apply(). */
export interface InfoToolsDeps {
    /** #909 S4w: the alias hook for the descriptions of the tools the `a2a` root also serves; absent leaves every description as written. */
    readonly alias?: DescriptionAlias;
    /** Self-only team approval status, read live; no other session identities or settings. */
    readonly approvalOf?: (sessionId: string) => {
        approver: boolean;
        observer: boolean;
        delegationEnabled: boolean;
    } | undefined;
    readonly peerChannelsOf?: (sessionId: string) => Promise<readonly {
        id: string;
        ticketId: string;
        recipient: string;
        expiresAt: number;
    }[]>;
    readonly ctx: Context;
    readonly config: Config;
    readonly ownCardUrl: string;
    readonly ownPublicKey?: string;
    readonly peerStore: PeerStore;
    readonly taskLedger: TaskLedger;
    readonly nudgeEscalations?: () => import('../nudge-observability.ts').NudgeEscalations;
    readonly joinedSessions: JoinedSessions;
    readonly canvasStore: CanvasStore;
    readonly canvasMigrationState: () => Record<string, unknown>;
    readonly idempotencyStore: IdempotencyStore;
    readonly cardCache: Map<string, CardCacheEntry>;
    readonly inFlightRoutes: Map<number, InFlightRoute>;
    readonly recentActivity: RouteActivityEntry[];
    readonly teamAuditRing: {
        at: number;
        action: 'join' | 'leave' | 'archive-prune' | 'agent-less';
        team: string;
        id: string;
        ok: boolean;
        reason?: string;
    }[];
    readonly sessionNodes: Map<string, Agent>;
    /** Unified `teamScope` switch (owner ruling 2026-11-18 / #282 T4), read at call time. */
    readonly ownerTeamScope: boolean;
    readonly id8: (id: string) => string;
    readonly sessionTeamOf: (agent: Agent) => string;
    readonly nodeMetadataOf: (agent: Agent) => {
        name: string;
        seatName?: string;
        description: string;
        workspace?: string;
    };
    readonly canvasTeamOf: (name: string) => string;
    /** gh#152: the session's canvas teams read through the local lens — a handle-stored membership of this session counts. */
    readonly canvasTeamsOfSession: (id: string) => string[];
    /** Resolve a handle against the current local/seeded-peer collision snapshot. */
    readonly localHandleResolver: () => (ref: string) => string | undefined;
    readonly memoizedCardFetch: () => ZoneCardFetch;
    readonly mapBounded: <T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>) => Promise<R[]>;
    readonly SWEEP_CONCURRENCY: number;
    readonly a2aJoinGateRefusal: (exec: {
        agent?: {
            id: unknown;
        };
    } | undefined) => void;
    readonly observeAuthorization: (cause: string) => void;
    readonly settlePeerCard: (peer: string, outcome: CardFetchOutcome) => A2aPeerCard | undefined;
    readonly peerCardOutcome: (peer: string) => Promise<CardFetchOutcome>;
    readonly listDirectoryTeams: (expand: boolean, includeCanvas?: boolean) => Promise<DirectoryTeamRow[]>;
}
/**
 * Build the five registrars. Call createInfoTools after its deps exist, then
 * invoke each registrar at the tool's original registration position — the
 * registry order the model sees must not change.
 */
export declare function createInfoTools(deps: InfoToolsDeps): {
    registerWhoami: () => void;
    registerTeams: () => void;
    registerStatus: () => void;
    registerTasks: () => void;
    registerProbe: () => void;
};
/**
 * #713: one status line for the retained correspondence window. "Possible expiry" is the retention rule's earliest time,
 * never a promise that a slot will be free or that re-sending is safe.
 */
export declare function deliveryCapacityLine(c: DeliveryCapacitySnapshot | undefined): string;
