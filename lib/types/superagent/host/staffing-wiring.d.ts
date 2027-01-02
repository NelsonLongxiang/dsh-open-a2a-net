/**
 * Staffing changes (S1a): the executor wired to this host's canvas and team routes' own checks. Kept out of index.ts
 * (#570 line ratchet). A team is named by its id; the primary team (id '') is named `primary`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/staffing-wiring
 */
import { StaffingExecutor, type StaffingEntry } from './staffing.ts';
import type { BlueprintHistoryAttribution } from './blueprint-audit.ts';
import type { SuperagentHost } from './index.ts';
import type { SuperagentTeams } from './teams.ts';
import { type CanvasStore } from '../../canvas-store.ts';
import type { CliHomeDecision } from '../../cli-home.ts';
import type { NetworkSettings } from './staffing.ts';
export interface StaffingWiring {
    readonly path: string;
    readonly teams: SuperagentTeams;
    readonly canvasStore: Pick<CanvasStore, 'create' | 'remove' | 'hasTeam' | 'addMember' | 'rawMembersOf' | 'membersOf' | 'cliHomeOf' | 'removeMember' | 'isSuspended' | 'addRequester' | 'removeRequester' | 'requestersOf'>;
    readonly canvasNameReserved: (name: string) => boolean;
    /** A joined (or live) local session. */
    readonly sessionValid: (id: string) => boolean;
    readonly presetOf: (id: string) => string | undefined;
    /** The canvas route's member proof and the superagent team refusal, as add-member runs them. */
    readonly memberForWrite: (id: string, peer?: unknown) => Promise<{
        ok: true;
        member: string;
        ownerKey?: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** #808: the canvas route's CLI home pin for a CLI member. */
    readonly cliHomeForAdd: (handle: string, requested?: unknown) => Promise<CliHomeDecision>;
    /** #856: whether a CLI handle is deposited locally on this host (local deposits are never registered as external requesters). */
    readonly cliDeposited?: (handle: string) => boolean;
    /** #808 P2: the DSH home whose cordis.patch.yml holds the home-layer a2a config, and the running a2a config. */
    /** #838 E: this host's id (`<team>@<fingerprint>`) for a blueprint's `targetHost`. */
    readonly hostId?: () => string;
    readonly a2aHome?: string;
    /** #808 P3: session joins and seat names, from the host (the join/leave routes' and the owner panel's own steps). */
    readonly sessionOps?: {
        join(id: string): {
            ok: true;
        } | {
            ok: false;
            error: string;
        };
        leave(id: string): boolean;
        joined(id: string): boolean;
    };
    readonly seatNames?: {
        read(): Readonly<Record<string, string>>;
        write(names: Record<string, string>): {
            ok: true;
        } | {
            ok: false;
            error: string;
        };
    };
    /** The session list's title, through the host's session-title service (a live local session only). */
    readonly sessionTitles?: {
        awaken?(id: string): Promise<void>;
        read(id: string): {
            live: boolean;
            title?: string;
        };
        rename(id: string, title: string): {
            ok: true;
            title: string;
        } | {
            ok: false;
            error: string;
        };
        reset(id: string): boolean | Promise<boolean>;
        available?(): boolean;
    };
    readonly a2aConfig?: Readonly<Record<string, unknown>>;
    readonly teamCanvasRefusal: (canvas: string, member: string) => string | undefined;
    readonly revokeCanvasMember: (id: string, reason: 'remove', name: string) => boolean;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
    /** #903 P1: passed straight to the executor; called once a blueprint is withdrawn and that is saved. */
    readonly onWithdrawn?: (id: string, reason?: string) => void;
    /** #903 (3): passed straight to the executor; called once a change is refused or has run. */
    readonly onEnded?: (id: string, state: string) => void;
    /** #903 B7: delegate request thread + pass-review attribution for ruleset history lines. */
    readonly blueprintAttribution?: (entry: StaffingEntry) => BlueprintHistoryAttribution | undefined;
}
export declare function createStaffing(w: StaffingWiring): StaffingExecutor;
/** A team's card decision, as the executor names the team. */
export declare const staffingTeamRef: (teams: SuperagentTeams, team: SuperagentHost) => string | undefined;
/**
 * #808 P2: network settings for the staffing executor. Reads are the running config overlaid with what this boot wrote to
 * the home layer (so a second blueprint before a restart starts from the first one's result); writes go through the one
 * home-layer writer, which seeds a new block from the lower layers and refuses to copy credentials.
 */
export declare function networkDeps(home: string, running: Readonly<Record<string, unknown>>): {
    networkRead: () => NetworkSettings;
    networkWrite: (changes: Partial<NetworkSettings>) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
};
/** #817 R1: teamScope as the host reads it (src/index.ts): unset defaults to on (#282 T2: the legacy per-half keys are gone). */
export declare function effectiveTeamScope(at: Readonly<Record<string, unknown>>): boolean;
