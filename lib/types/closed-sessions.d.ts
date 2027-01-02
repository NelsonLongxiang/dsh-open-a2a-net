export interface ClosedSession {
    /** `<harness>:<native session id>`. */
    readonly id: string;
    readonly name: string;
    readonly folder: string;
    /** Last activity / speech timestamp in epoch milliseconds. */
    readonly at: number;
    /** Nobody was asked before a step when a person had it last in its own window. */
    readonly skipped?: true;
}
export interface ClosedWindowOptions {
    /** The ones that are open, or run in no window, as the caller has just seen them. */
    readonly open: ReadonlySet<string>;
    /** Only what moved after this moment. */
    readonly since: number;
    /** Whether what was started in a folder is left out. */
    readonly leaves: (folder: string) => boolean;
}
export interface ClosedSessionMeta {
    readonly folder: string;
    readonly name: string;
    readonly at: number;
    readonly skipped?: true;
}
export interface ClosedListOptions {
    readonly harnesses: readonly string[];
    readonly validateFolder: (folder: string) => string | undefined;
    readonly heldIds?: ReadonlySet<string>;
    readonly ignorePids?: ReadonlySet<number>;
}
export interface ClosedSessionProbe {
    /** The sessions that programs of this harness have open on this machine, by their own ids; undefined when that cannot be told. */
    openIds(home: string, harness: string, ignorePids?: ReadonlySet<number>): ReadonlySet<string> | undefined;
    /** Read real folder/name/at from disk for one native session (never trusts caller-supplied folder). */
    lookup(home: string, harness: string, rawId: string, validateFolder?: (folder: string) => string | undefined): ClosedSessionMeta | undefined;
    /** List up to 30 most recent closed sessions strictly inside allowed folders, newest first. */
    list(home: string, opts: ClosedListOptions): ClosedSession[];
    /** The sessions a person had in a window of this harness that is closed now, newest first, and whether there is more to read, with the next look; undefined when it cannot be told which are open. */
    windows(home: string, harness: string, opts: ClosedWindowOptions): {
        readonly sessions: ClosedSession[];
        readonly more: boolean;
    } | undefined;
}
export declare const CLOSED_SESSIONS_MAX = 30;
export declare function safeRawId(rawId: string): boolean;
/** Every process with its group and when it began, as Claude Code notes it. */
export interface RunningProcess {
    readonly group: number;
    readonly start: string;
}
export interface ProbeDeps {
    readonly processes?: () => Map<number, RunningProcess> | undefined;
    readonly lsof?: (...args: string[]) => {
        readonly ok: boolean;
        readonly lines: readonly string[];
    };
}
/** Build a closed-session probe (injectable `ps` / `lsof` for unit tests). */
export declare function createClosedSessionProbe(deps?: ProbeDeps): ClosedSessionProbe;
export declare const DEFAULT_CLOSED_PROBE: ClosedSessionProbe;
/** Parse and bound `closed` from a machine report (`[{ id, name, folder, at }]`, max 30, newest first). */
export declare function readClosedSessions(raw: unknown): ClosedSession[] | undefined;
