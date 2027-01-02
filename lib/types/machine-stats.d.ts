import type { MachineSystem } from './machine.ts';
export declare const MACHINE_STATS_INTERVAL_MS: number;
export declare const MACHINE_STATS_TIMEOUT_MS = 5000;
export declare const MACHINE_STATS_STALE_MS: number;
export interface MachineCpuStats {
    /** Average CPU percentage across logical cores from the previous sample to this one (0..100). */
    readonly pct: number;
    /** Logical CPU core count. */
    readonly cores: number;
    /** Elapsed minutes between the previous sample and this one. */
    readonly minutes: number;
}
export interface MachineMemoryStats {
    readonly usedMiB: number;
    readonly totalMiB: number;
}
export interface MachineHostStats {
    readonly home: string;
    readonly rssMiB: number;
    readonly heapUsedMiB: number;
    readonly heapLimitMiB: number;
    readonly wakeLineMiB: number;
}
/** The versions of this package that run on a machine: as the plugin of its DSH, and as the program that reports its sessions (`a2a-net user report`). Each is put in place by itself. */
export interface MachineVersions {
    readonly host?: string;
    readonly reporter?: string;
}
export interface MachineStatsReport {
    readonly system: MachineSystem;
    readonly at: number;
    readonly cpu?: MachineCpuStats;
    readonly memory?: MachineMemoryStats;
    readonly hosts?: readonly MachineHostStats[];
    readonly versions?: MachineVersions | undefined;
}
export interface MachineStatsEntry extends MachineStatsReport {
    readonly id: string;
    readonly name: string;
}
export type SessionMemoryHow = 'measured' | 'shared' | 'estimate';
export interface SessionMemory {
    readonly mib: number;
    readonly how: SessionMemoryHow;
    readonly group?: string;
}
export interface ProcessMemoryRow {
    readonly pid: number;
    readonly ppid: number;
    /** Bare process name (no path, no arguments, no env). */
    readonly name: string;
    /** Process memory footprint in MiB (float until aggregated). */
    readonly mib: number;
}
export interface CpuSnapshotCore {
    readonly times: {
        readonly user: number;
        readonly nice: number;
        readonly sys: number;
        readonly idle: number;
        readonly irq: number;
    };
}
/** Strict validation/sanitization of a session's `memory` field; returns undefined on malformed input. */
export declare function readSessionMemory(value: unknown): SessionMemory | undefined;
/**
 * Strict validation/sanitization of a machine's `stats` block.
 * Strips unknown fields (paths/cmdlines/env) and enforces the WSL invariant (never `cpu` or `memory` on `system: 'wsl'`).
 */
export declare function readMachineStatsReport(value: unknown): MachineStatsReport | undefined;
/**
 * Merge machine stats from the host itself and all reporters by `machine.id`:
 * - `system: 'wsl'` never contributes `cpu` or `memory` (only `hosts`).
 * - Multiple sources for one machine combine `hosts` by `home` (newest `at` wins per home), take newest non-WSL `cpu` & `memory`,
 *   prefer non-WSL `system` over `'wsl'`, and keep the newest `at` without rewriting stale (>40m) timestamps.
 * - Of several reporters on one machine `versions.reporter` is the one furthest behind, and absent when one of them names none.
 */
export declare function mergeMachineStats(entries: readonly MachineStatsEntry[]): MachineStatsEntry[];
/** Average CPU percentage across all cores between two `os.cpus()` snapshots (no subprocess). */
export declare function cpuDelta(prev: readonly CpuSnapshotCore[], prevAt: number, curr: readonly CpuSnapshotCore[], currAt: number): MachineCpuStats | undefined;
/**
 * Parse macOS `vm_stat` output using Apple Activity Monitor's Memory Used definition:
 * `(max(0, Anonymous - Purgeable) + Wired + Occupied by compressor) * pageSize`.
 * Excludes reclaimable file-backed cache (unlike `os.freemem()`).
 */
export declare function parseVmStatUsedMiB(output: string): number | undefined;
/** Fallback macOS memory calculation from `memory_pressure` (`System-wide memory free percentage`). */
export declare function parseMemoryPressureUsedMiB(output: string, totalBytes: number): number | undefined;
/** Parse Linux `/proc/meminfo` using `MemAvailable` (excludes reclaimable page cache). */
export declare function parseProcMeminfoUsedMiB(content: string): MachineMemoryStats | undefined;
/**
 * Parse `top -l 1 -stats pid,ppid,mem,command` on macOS.
 * `MEM` reports `phys_footprint` (matching Activity Monitor and including compressed memory).
 * Only bare `command` name is retained; no args, paths, or env vars exist in this output.
 */
export declare function parseTopProcesses(output: string): Map<number, ProcessMemoryRow>;
/** Parse `ps -ax -o pid=,ppid=,rss=,comm=` output (Linux primary, macOS fallback). Strips any directory prefix from `comm`. */
export declare function parsePsProcesses(output: string): Map<number, ProcessMemoryRow>;
/** Sum memory (MiB) of `rootPid` and all of its descendant processes; returns undefined when `rootPid` is absent. */
export declare function sumSubtreeMiB(procs: ReadonlyMap<number, ProcessMemoryRow>, rootPid: number | undefined, excludeRoots?: ReadonlySet<number>, childrenIndex?: ReadonlyMap<number, readonly number[]>): number | undefined;
/** Sum memory (MiB) across the deduplicated union of subtrees for a shared process group (e.g. Pi Web `[pid, nextPid]`, Codex server). */
export declare function sumSharedGroupMiB(procs: ReadonlyMap<number, ProcessMemoryRow>, rootPids: readonly number[], childrenIndex?: ReadonlyMap<number, readonly number[]>): number | undefined;
/** Helper to sum unique session memory across a list of rows, counting each `shared` group only once. */
export declare function totalUniqueSessionMemoryMiB(rows: readonly {
    readonly memory?: SessionMemory;
}[]): number;
/** Find root PIDs whose bare executable name matches `target` (case-insensitive, ignoring `.exe` suffix). */
export declare function findRootPidsByName(procs: ReadonlyMap<number, ProcessMemoryRow>, target: string): number[];
/** Read whole-machine memory (MiB) appropriate for each OS. Returns undefined on WSL or on failure/timeout. */
export declare function readSystemMemoryMiB(system: MachineSystem, timeoutMs?: number): Promise<MachineMemoryStats | undefined>;
/** Read process table `(pid, ppid, name, mib)` in one call per OS; returns empty map on failure/timeout or Windows without resident helper. */
export declare function readSystemProcesses(system: MachineSystem, timeoutMs?: number, windowsProcs?: (timeoutMs: number) => Promise<readonly ProcessMemoryRow[] | undefined>): Promise<Map<number, ProcessMemoryRow>>;
export interface MachineSample {
    readonly stats: MachineStatsReport;
    readonly processes: ReadonlyMap<number, ProcessMemoryRow>;
    readonly durationMs: number;
}
export interface MachineSamplerOptions {
    readonly system: MachineSystem;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
    readonly includeProcesses?: boolean;
    readonly now?: () => number;
    readonly readCpus?: () => readonly CpuSnapshotCore[];
    readonly readMemory?: (timeoutMs: number) => Promise<MachineMemoryStats | undefined>;
    readonly readProcesses?: (timeoutMs: number) => Promise<Map<number, ProcessMemoryRow>>;
    readonly readHost?: () => MachineHostStats | undefined;
}
export interface MachineSampler {
    /** Returns the latest cached sample (or undefined before first completed sample). */
    latest(): MachineSample | undefined;
    /** Runs one sample immediately (bounded by timeoutMs, fail-soft). */
    sampleNow(): Promise<MachineSample>;
    /** Runs a sample only if none has run or `intervalMs` elapsed since last attempt; otherwise returns cached sample. */
    sampleIfDue(): Promise<MachineSample | undefined>;
    /** Kicks off a non-blocking background sample if due (never delays callers). */
    triggerIfDue(): void;
    /** Starts the periodic timer (plus a 1-min zero-subprocess CPU warmup if non-WSL). */
    start(): void;
    dispose(): void;
}
/**
 * Create a lightweight, fail-soft machine stats sampler (default 15-minute cadence, 5-second hard timeout).
 * Never throws to callers, never spawns a process on CPU reads, and preserves prior `at` on collector failure/timeout.
 */
export declare function createMachineSampler(options: MachineSamplerOptions): MachineSampler;
