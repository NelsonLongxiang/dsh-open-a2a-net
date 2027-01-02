/** How often a snapshot goes out anyway, how long a change settles before it goes, and how often the team is looked at. */
export declare const ROSTER_EVERY_MS: number;
export declare const ROSTER_SETTLE_MS = 30000;
export declare const ROSTER_TICK_MS = 10000;
export interface RosterSeat {
    seat: string;
    /** Named dispatch N2: the seat's stable id, kept when its session is replaced (the market keys assignments on it). */
    seatId?: string;
    name?: string;
    team: string;
    /** Optional display name of the canvas team. The team address remains in team. */
    teamLabel?: string;
    role: 'router' | 'member' | 'observer';
    online: boolean;
    active: number;
    queued: number;
    /** Current report counts for member seats. Omitted when the role does not hold work. */
    blocked?: number;
    waiting?: number;
    lastActiveAt?: string;
}
export interface RosterDeps {
    /** The team's canvas and the seats on it, by role (session ids); undefined when the team is bound to no canvas. */
    readonly team: () => {
        canvas: string;
        teamLabel?: string;
        router?: string;
        members: readonly string[];
        observers: readonly string[];
    } | undefined;
    /** The canvas's remote members (pinned refs). */
    readonly remotes: (canvas: string) => readonly string[];
    readonly declares: (ref: string, capability: string) => boolean;
    readonly send: (ref: string, text: string, taskId: string) => Promise<void>;
    readonly handleOf: (sessionId: string) => string;
    readonly nameOf: (sessionId: string) => string | undefined;
    readonly online: (sessionId: string) => boolean;
    readonly seatIdOf?: (sessionId: string) => string | undefined;
    readonly loadOf: (sessionId: string) => {
        active: number;
        queued: number;
        blocked?: number;
        waiting?: number;
        since?: string;
    };
    readonly hostFingerprint: () => string | undefined;
    /**
     * Keep the peers' verified cards fresh. Whether a remote member is confirmed and declares teamRoster is read from the
     * host's card cache, which a restart empties and only an unrelated read refilled (market trial: no roster for 2.5 hours
     * after a restart). Cheap: the cache fetches a peer at most once a minute.
     */
    readonly warm?: () => void;
    readonly nowMs: () => number;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
}
/** The team's seats as the report lists them. */
export declare function rosterSeats(d: Pick<RosterDeps, 'team' | 'handleOf' | 'nameOf' | 'online' | 'loadOf' | 'seatIdOf'>): RosterSeat[];
/** The report's text: the `[A2A roster]` line, then one JSON line. */
export declare function rosterText(host: string, at: string, seats: readonly RosterSeat[]): string;
export declare class RosterReports {
    private readonly d;
    private stop;
    private lastKey;
    private lastSentAt;
    private changedAt;
    private sending;
    constructor(d: RosterDeps);
    start(interval: (fn: () => void, ms: number) => () => void): void;
    close(): void;
    /** One look at the team: a snapshot goes out when it is due (5 minutes on, or a change settled for 30 seconds). */
    tick(): Promise<void>;
}
