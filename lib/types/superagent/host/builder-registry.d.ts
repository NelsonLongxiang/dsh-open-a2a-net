/** One noted builder: when the host last saw it loaded with the builder preset. */
export interface NotedBuilder {
    readonly seenAt: string;
}
/** At most this many noted builders are kept (the oldest seen go first). */
export declare const BUILDERS_NOTED_MAX = 200;
export declare class BuilderRegistry {
    private readonly path;
    private readonly logger?;
    constructor(path: string, logger?: {
        warn(format: string, ...args: unknown[]): void;
    } | undefined);
    read(): Record<string, NotedBuilder>;
    private write;
    /**
     * Bring the notes up to date with what is loaded now and answer the builder rows' sessions.
     * @param input.loaded - the sessions loaded now, and those that sleep (a request to one wakes it), each with the preset
     *   it runs (undefined when unreadable).
     * @param input.onTeam - whether a session holds a team role (a builder on a team is no longer a builder).
     * @param input.known - every other local session the host knows (joined, or mounted), not loaded now.
     * @returns the builder sessions: loaded ones running the builder preset, and noted ones not loaded now.
     */
    roster(input: {
        readonly loaded: ReadonlyArray<{
            readonly id: string;
            readonly preset: string | undefined;
        }>;
        readonly builderPreset: string;
        readonly onTeam: (id: string) => boolean;
        readonly now: string;
    }): Array<{
        id: string;
        live: boolean;
        seenAt?: string;
    }>;
}
