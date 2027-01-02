export declare const INTAKE_ORIGINS_MAX = 2048;
export interface IntakeOrigin {
    readonly task: string;
    readonly caller: string;
    readonly team: string;
    readonly origin: string;
    readonly key: string;
    readonly at: number;
}
export declare class IntakeOrigins {
    private readonly path;
    private readonly now;
    private rows;
    constructor(path: string, now?: () => number);
    /** The birth provenance of `task`, if it was admitted by intake (and is still kept). */
    of(task: string): IntakeOrigin | undefined;
    /**
     * Keep `task`'s birth provenance. Written once: a task already recorded keeps its first record (a replay under another
     * host's key changes nothing). False when the task is already recorded with a different caller, team, origin or key.
     */
    record(entry: Omit<IntakeOrigin, 'at'>): boolean;
}
