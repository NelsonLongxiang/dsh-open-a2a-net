/**
 * #1442: Read-only detection of version drift between the running `@deepseek-ai/dsh` host process
 * and the `@deepseek-ai/dsh` package on disk at its own launch path.
 *
 * When a host is running e.g. `0.2.2-rc.5` and an install overwrites that launch directory or
 * retargets its boot symlink to `0.3.0-rc.3`, subsequent `run_code` workers launch the newer
 * on-disk bootstrap against the older in-memory PTC Host and fail with
 * `bootstrap protocol mismatch`. Unrelated installations elsewhere on the machine are ignored.
 *
 * Strictly read-only: never installs, uninstalls, rewrites files, spawns package managers, or
 * restarts the host. Captures the running host version once at startup and compares it against
 * its own launch location on disk on demand.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/host-package-drift
 */
/** The host package whose on-disk version at the launch path must match the running host process. */
export declare const HOST_PACKAGE = "@deepseek-ai/dsh";
export type HostPackageManager = 'npm' | 'pnpm';
/** Frozen snapshot of the running host captured once at plugin startup. */
export interface RunningHostSnapshot {
    readonly package: typeof HOST_PACKAGE;
    /** Version read once at boot (kept in memory even if the on-disk package is overwritten later). */
    readonly version: string;
    /** Resolved package directory of `@deepseek-ai/dsh` at boot. */
    readonly root: string;
    /** Unresolved entrypoint (`process.argv[1]`) at boot, used to detect symlink retargeting. */
    readonly entryPath?: string;
}
/** Read-only check result exposed in `node status`, `/__dsh_a2a/state`, and superagent health. */
export interface HostPackageDriftReading {
    readonly ok: boolean;
    readonly status: 'ok' | 'mismatch' | 'unavailable';
    readonly drift: boolean;
    readonly package: typeof HOST_PACKAGE;
    readonly runningVersion: string | null;
    readonly diskVersion: string | null;
    readonly diskPath?: string;
    readonly packageManager?: HostPackageManager;
    readonly reinstallCommand?: string;
}
export interface CaptureRunningHostOptions {
    readonly argv1?: string | undefined;
}
/** Infer whether an installation directory is managed by pnpm or npm. */
export declare function detectHostPackageManager(pkgRoot: string): HostPackageManager;
/** Build a version-pinned reinstall command for the running host version, or undefined if unsafe. */
export declare function hostReinstallCommand(runningVersion: string, packageManager: HostPackageManager): string | undefined;
/**
 * Snapshot the running `@deepseek-ai/dsh` host version once at startup.
 * Returns `undefined` when this process was not launched by `@deepseek-ai/dsh` (e.g. unit tests).
 */
export declare function captureRunningHost(options?: CaptureRunningHostOptions): RunningHostSnapshot | undefined;
/**
 * Compare the running host snapshot against the `@deepseek-ai/dsh` installation at its own launch path on disk.
 * Strictly read-only; never throws and never modifies disk state.
 */
export declare function checkHostPackageDrift(running: RunningHostSnapshot | undefined): HostPackageDriftReading;
/** Concise Chinese detail string shared by health() problems and health reminders. */
export declare function hostPackageDriftDetail(reading: HostPackageDriftReading): string;
