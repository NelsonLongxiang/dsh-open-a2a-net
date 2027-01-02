import type { Machine } from './machine.ts';
export interface TeamMember {
    /** What a message to it alone is addressed to. */
    readonly handle: string;
    readonly name: string;
    /** Its id on the owner's list. */
    readonly session?: string;
    /** `dsh`, `claude-code` …; left out when nobody has told. */
    readonly harness?: string;
    readonly machine?: Machine;
    /** Whether it is on the network: its host, or the host it is deposited at, tells of it. */
    readonly joined: boolean;
    /** Whether it is there now: a session of this host that is loaded, or one that its host tells of as reachable. */
    readonly live: boolean;
}
/** A plain team: `name` is what it is called here, `team` the address everything sent to all of it goes to. */
export interface Team {
    readonly name: string;
    readonly team: string;
    readonly label?: string;
    readonly members: readonly TeamMember[];
}
/** One that another host tells of, as its card does. `ownerRef`: its address with the key that card was signed with; `home`: where the card was read. */
export interface Neighbour {
    readonly team: string;
    readonly ownerRef?: string;
    readonly home: string;
    readonly name: string;
    readonly harness?: string;
    readonly unreachable?: boolean;
    readonly offline?: boolean;
}
export interface RosterSources {
    /** The session of this host that a member is. */
    readonly sessionOf: (member: string) => string | undefined;
    readonly own: (session: string) => Pick<TeamMember, 'handle' | 'name' | 'joined' | 'live'>;
    /** The machine this host runs on, once it is known. */
    readonly machine: Machine | undefined;
    /** The other host that a CLI was added with as its home. */
    readonly homeOf: (handle: string) => string | undefined;
    /** A CLI that is deposited here. */
    readonly seat: (handle: string) => {
        readonly name: string;
        readonly harness?: string;
        readonly offline: boolean;
        readonly session?: string;
    } | undefined;
    /** Where a session runs that stands on the owner's list; undefined when none does. */
    readonly runsOn: (session: string) => Machine | undefined;
    readonly neighbours: readonly Neighbour[];
}
/** The members of one team. */
export declare function rosterOf(members: readonly string[], d: RosterSources): TeamMember[];
