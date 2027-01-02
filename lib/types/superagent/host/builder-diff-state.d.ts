/**
 * #968 I2 (#1040 review): the host's real state behind the builder's "现在 / 改为" diff lines.
 * One wiring for both consumers — the builder's `superagent_blueprint_propose` tool and the owner's blueprint page — so
 * the owner reads the same current values in either place. Pure functions over injected readers, so a test can drive
 * them with the real SuperagentTeams and CanvasStore.
 */
import type { DiffContext, DiffTeamState } from './builder-tools.ts';
/** The slice of a running team the diff reads (a SuperagentHost satisfies it). */
export interface DiffTeamSource {
    readonly settings: {
        readonly canvas?: string;
        readonly rules: ReadonlyArray<{
            readonly name: string;
            readonly text: string;
        }>;
        readonly dispatch: string;
        readonly approvers?: readonly string[];
        readonly sources: {
            readonly a2a?: boolean;
        };
        readonly progressOff?: boolean;
        readonly decisionPush?: boolean;
        readonly reviewer?: string;
        readonly members: readonly string[];
        readonly profiles: Readonly<Record<string, {
            readonly rules?: ReadonlyArray<{
                readonly name: string;
                readonly text: string;
            }>;
        } | undefined>>;
    };
    readonly named: {
        readonly seatIdOf: (session: string) => string | undefined;
    };
}
export interface BuilderDiffWiringDeps {
    /** A team by id ('' is the primary team); undefined when there is none. */
    readonly teamOf: (id: string) => DiffTeamSource | undefined;
    /** Canvas names that belong to a team (not plain canvases). */
    readonly teamCanvasNames: () => readonly string[];
    readonly canvasNames: () => readonly string[];
    readonly canvasMembers: (canvas: string) => readonly string[];
    /** Live and joined local session ids. */
    readonly sessionIds: () => Iterable<string>;
    readonly joined: (session: string) => boolean;
    readonly titleOf: (session: string) => {
        readonly title?: string;
        readonly pinned?: boolean;
    };
    readonly seatNameOf: (session: string) => string | undefined;
    readonly nameOf: (session: string) => string;
}
export interface BuilderDiffWiring {
    /** A team ref ('primary' for the primary team) read as the diff's current state. */
    readonly teamRules: (ref: string) => DiffTeamState | undefined;
    readonly diffContext: () => DiffContext;
}
export declare function builderDiffWiring(d: BuilderDiffWiringDeps): BuilderDiffWiring;
/** What the host holds, as the diff reads it: the same objects the host keeps (teams, canvases, live and joined sessions). */
export interface HostDiffSources {
    readonly teams: {
        readonly get: (id: string) => DiffTeamSource | undefined;
        readonly all: () => ReadonlyArray<{
            readonly settings: {
                readonly canvas?: string;
            };
        }>;
    };
    readonly canvases: {
        readonly list: () => readonly string[];
        readonly membersOf: (canvas: string) => readonly string[];
    };
    /** The sessions loaded on this host now. */
    readonly liveSessionIds: () => Iterable<string>;
    /** The sessions whose join intent the host remembers (loaded or not). */
    readonly joined: {
        readonly list: () => readonly string[];
        readonly has: (id: string) => boolean;
    };
    readonly titleOf: (session: string) => {
        readonly title?: string;
        readonly pinned?: boolean;
    };
    readonly seatNames: () => Readonly<Record<string, string | undefined>>;
    readonly nameOf: (session: string) => string;
}
/** The wiring the host hands to both consumers (#1040): a session is known when it is loaded or remembered as joined. */
export declare function hostDiffWiring(s: HostDiffSources): BuilderDiffWiring;
