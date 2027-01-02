/**
 * #1447: Read-only detection of `dsh-subprocess-<hostPid>-<id>.scope` units whose parent host is gone.
 *
 * When a DSH host process exits before its `run_code` workers do, the workers survive inside their
 * own user-level systemd scopes: they are re-parented to the user manager, stay asleep, and keep
 * their swapped-out pages for days. Nothing in the host collects them.
 *
 * Strictly read-only: never signals a process, never stops a scope, never changes any state. It only
 * enumerates scopes and process parents so the host can report the leftovers as a health problem.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/orphan-subprocess
 */
/** Read-only check result exposed in `node status`, `/__dsh_a2a/state`, and superagent health. */
export interface OrphanSubprocessReading {
    readonly ok: boolean;
    readonly status: 'ok' | 'orphans' | 'unavailable';
    /** True when at least one scope's parent host is gone. */
    readonly orphaned: boolean;
    /** Number of orphaned scopes. */
    readonly count: number;
    /** Distinct parent-host pids that are gone. */
    readonly hostPids: readonly string[];
    /** Up to 50 scope names, for the operator to inspect. */
    readonly scopes: readonly string[];
    /** Processes still alive inside the orphaned scopes. */
    readonly processes: number;
    /** Their swapped-out memory in bytes; null when any is unreadable. */
    readonly swapBytes: number | null;
}
export interface ScopeRow {
    readonly unit: string;
}
export interface ProcRow {
    readonly pid: number;
    readonly ppid: number;
    /** cgroup text; the scope name is looked up inside it. */
    readonly cgroup: string;
    /** `VmSwap` in kB, when readable. */
    readonly swapKb?: number | undefined;
}
export interface CheckOrphanSubprocessOptions {
    /** `dsh-subprocess-*.scope` units. Default: the user manager's list. */
    readonly scopes?: readonly ScopeRow[];
    /** Process table. Default: scan `/proc`. */
    readonly procs?: readonly ProcRow[];
    /** The pid of *this* host; its own scopes are never orphans. Default: `process.pid`. */
    readonly selfPid?: number;
    /** Whether a pid is a live process. Default: `/proc/<pid>` exists or the pid is signalable. */
    readonly isAlive?: (pid: number) => boolean;
    /** Platform. Default: `process.platform`; anything but `linux` short-circuits to `unavailable`. */
    readonly platform?: NodeJS.Platform;
}
/** The host pid encoded in a scope unit name, or undefined when the name is not a subprocess scope. */
export declare function scopeHostPid(unit: string): string | undefined;
/**
 * Find `dsh-subprocess-<hostPid>-*.scope` units whose parent host is gone.
 *
 * A scope is orphaned when all three hold: it is not this host's own, at least one live process
 * still sits in it, and its host pid is not a live process. Policy on pid reuse is conservative:
 * any live process with that pid (the real host, or an unrelated one that reused it) clears the
 * scope — a missed leftover is preferred to a false report against a running host.
 * Strictly read-only; never throws and never modifies state.
 */
export declare function checkOrphanSubprocessScopes(options?: CheckOrphanSubprocessOptions): OrphanSubprocessReading;
/**
 * A reader with a short TTL, because one `state()` call consults both `health()` and the state section.
 * `platform` defaults to the real one; `linux` forces the real path for tests, any other value short-circuits.
 */
export declare function createOrphanSubprocessReader(options?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
    /** `linux` forces the real path; any other value short-circuits. Default: the real platform. */
    readonly platform?: NodeJS.Platform;
    /** The underlying read. Injected by tests, so no test touches the real systemctl or /proc. */
    readonly read?: () => OrphanSubprocessReading;
}): () => OrphanSubprocessReading;
/** Concise Chinese detail string shared by health() problems and health reminders. */
export declare function orphanSubprocessDetail(reading: OrphanSubprocessReading): string;
