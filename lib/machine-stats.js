/**
 * Lightweight 15-minute machine resource & per-session memory sampling and merging (TASK-198).
 *
 * Privacy boundary: only numeric usage figures, OS kind, versions of this package, opaque machine/home/group ids, and bare process
 * names (never command lines, environment variables, or filesystem paths) are read, kept, or transmitted.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-stats
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { cpus as osCpus, freemem, totalmem } from 'node:os';
import { basename } from 'node:path';
export const MACHINE_STATS_INTERVAL_MS = 15 * 60_000;
export const MACHINE_STATS_TIMEOUT_MS = 5_000;
export const MACHINE_STATS_STALE_MS = 40 * 60_000;
/** One lightweight CPU-only follow-up after startup (zero subprocesses) so CPU isn't blank for the first 15m. */
const CPU_WARMUP_MS = 60_000;
const MIB = 1024 * 1024;
const HOME_KEY = /^[0-9a-f]{12}$/;
const GROUP_KEY = /^[a-z0-9][a-z0-9:_-]{0,63}$/i;
const SYSTEMS = new Set(['windows', 'mac', 'linux', 'wsl']);
const HOWS = new Set(['measured', 'shared', 'estimate']);
const VERSION = /^\d+\.\d+\.\d+(-[0-9a-z.-]+)?$/i;
const HOSTS_MAX = 16;
const MAX_MIB = 16 * 1024 * 1024;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonNeg = (v, max = MAX_MIB) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;
const posInt = (v, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max;
const round1 = (n) => Math.round(n * 10) / 10;
/** Strict validation/sanitization of a session's `memory` field; returns undefined on malformed input. */
export function readSessionMemory(value) {
    if (!isObj(value))
        return undefined;
    if (!nonNeg(value.mib) || !HOWS.has(value.how))
        return undefined;
    const how = value.how;
    const mib = Math.round(value.mib);
    const group = how === 'shared' && typeof value.group === 'string' && GROUP_KEY.test(value.group) ? value.group : undefined;
    return { mib, how, ...(group !== undefined ? { group } : {}) };
}
function readCpuStats(value) {
    if (!isObj(value))
        return undefined;
    if (!nonNeg(value.pct, 100) || !posInt(value.cores, 1024))
        return undefined;
    if (typeof value.minutes !== 'number' || !Number.isFinite(value.minutes) || value.minutes <= 0 || value.minutes > 10_080)
        return undefined;
    return { pct: round1(value.pct), cores: value.cores, minutes: round1(value.minutes) };
}
function readMemoryStats(value) {
    if (!isObj(value))
        return undefined;
    if (!nonNeg(value.usedMiB) || typeof value.totalMiB !== 'number' || !Number.isFinite(value.totalMiB) || value.totalMiB <= 0 || value.totalMiB > MAX_MIB)
        return undefined;
    const totalMiB = Math.round(value.totalMiB);
    const usedMiB = Math.min(totalMiB, Math.round(value.usedMiB));
    return { usedMiB, totalMiB };
}
function readHostStats(value) {
    if (!isObj(value))
        return undefined;
    if (typeof value.home !== 'string' || !HOME_KEY.test(value.home))
        return undefined;
    if (!nonNeg(value.rssMiB) || !nonNeg(value.heapUsedMiB) || !nonNeg(value.heapLimitMiB) || !nonNeg(value.wakeLineMiB))
        return undefined;
    return {
        home: value.home,
        rssMiB: Math.round(value.rssMiB),
        heapUsedMiB: Math.round(value.heapUsedMiB),
        heapLimitMiB: Math.round(value.heapLimitMiB),
        wakeLineMiB: Math.round(value.wakeLineMiB),
    };
}
function readVersions(value) {
    if (!isObj(value))
        return undefined;
    const read = (one) => typeof one === 'string' && one.length <= 40 && VERSION.test(one) ? one : undefined;
    const host = read(value.host), reporter = read(value.reporter);
    return host === undefined && reporter === undefined ? undefined : { ...(host !== undefined ? { host } : {}), ...(reporter !== undefined ? { reporter } : {}) };
}
/** Of two that run on one machine the one further behind: that is the one still to be changed. `-hotfix.N` comes after the version it mends; other endings are not released. */
const older = (a, b) => a === undefined || (b !== undefined && b.localeCompare(a, 'en', { numeric: true }) < 0) ? b : a;
/**
 * Strict validation/sanitization of a machine's `stats` block.
 * Strips unknown fields (paths/cmdlines/env) and enforces the WSL invariant (never `cpu` or `memory` on `system: 'wsl'`).
 */
export function readMachineStatsReport(value) {
    if (!isObj(value) || !SYSTEMS.has(value.system) || !posInt(value.at))
        return undefined;
    const system = value.system;
    const cpu = system === 'wsl' ? undefined : readCpuStats(value.cpu);
    const memory = system === 'wsl' ? undefined : readMemoryStats(value.memory);
    let hosts;
    if (Array.isArray(value.hosts)) {
        const seen = new Set();
        const list = [];
        for (const item of value.hosts) {
            if (list.length >= HOSTS_MAX)
                break;
            const h = readHostStats(item);
            if (h !== undefined && !seen.has(h.home)) {
                seen.add(h.home);
                list.push(h);
            }
        }
        if (list.length > 0)
            hosts = list;
    }
    const versions = readVersions(value.versions);
    return {
        system,
        at: value.at,
        ...(cpu !== undefined ? { cpu } : {}),
        ...(memory !== undefined ? { memory } : {}),
        ...(hosts !== undefined ? { hosts } : {}),
        ...(versions !== undefined ? { versions } : {}),
    };
}
/**
 * Merge machine stats from the host itself and all reporters by `machine.id`:
 * - `system: 'wsl'` never contributes `cpu` or `memory` (only `hosts`).
 * - Multiple sources for one machine combine `hosts` by `home` (newest `at` wins per home), take newest non-WSL `cpu` & `memory`,
 *   prefer non-WSL `system` over `'wsl'`, and keep the newest `at` without rewriting stale (>40m) timestamps.
 * - Of several reporters on one machine `versions.reporter` is the one furthest behind, and absent when one of them names none.
 */
export function mergeMachineStats(entries) {
    const byId = new Map();
    for (const raw of entries) {
        const clean = readMachineStatsReport(raw);
        if (clean === undefined || typeof raw.id !== 'string' || !HOME_KEY.test(raw.id) || typeof raw.name !== 'string' || raw.name.trim() === '')
            continue;
        const isWsl = clean.system === 'wsl';
        let bucket = byId.get(raw.id);
        if (bucket === undefined) {
            bucket = {
                id: raw.id,
                name: raw.name,
                nameAt: clean.at,
                nameIsWsl: isWsl,
                system: clean.system,
                systemAt: clean.at,
                at: clean.at,
                cpuAt: -1,
                memoryAt: -1,
                hosts: new Map(),
                said: [],
            };
            byId.set(raw.id, bucket);
        }
        if (clean.at > bucket.at)
            bucket.at = clean.at;
        // Prefer non-WSL system & name over WSL when both exist for the same board UUID.
        if ((!isWsl && bucket.system === 'wsl') || (isWsl === (bucket.system === 'wsl') && clean.at >= bucket.systemAt)) {
            bucket.system = clean.system;
            bucket.systemAt = clean.at;
        }
        if ((!isWsl && bucket.nameIsWsl) || (isWsl === bucket.nameIsWsl && clean.at >= bucket.nameAt)) {
            bucket.name = raw.name;
            bucket.nameAt = clean.at;
            bucket.nameIsWsl = isWsl;
        }
        if (!isWsl && clean.cpu !== undefined && clean.at >= bucket.cpuAt) {
            bucket.cpu = clean.cpu;
            bucket.cpuAt = clean.at;
        }
        if (!isWsl && clean.memory !== undefined && clean.at >= bucket.memoryAt) {
            bucket.memory = clean.memory;
            bucket.memoryAt = clean.at;
        }
        bucket.said.push({ at: clean.at, versions: clean.versions });
        for (const h of clean.hosts ?? []) {
            const prev = bucket.hosts.get(h.home);
            if (prev === undefined || clean.at >= prev.at)
                bucket.hosts.set(h.home, { host: h, at: clean.at });
        }
    }
    return [...byId.values()].map(b => {
        const hosts = [...b.hosts.values()].map(v => v.host).sort((a, c) => (a.home < c.home ? -1 : a.home > c.home ? 1 : 0));
        // One that stopped long ago runs no more. A reporter that says none is older than all that do: then none is told, not the newer one's.
        const runs = b.said.filter(one => b.at - one.at <= MACHINE_STATS_STALE_MS).map(one => one.versions), reporters = runs.filter(one => one?.host === undefined).map(one => one?.reporter);
        const versions = readVersions({ host: runs.map(one => one?.host).reduce(older, undefined), reporter: reporters.includes(undefined) ? undefined : reporters.reduce(older, undefined) });
        return {
            id: b.id,
            name: b.name,
            system: b.system,
            at: b.at,
            ...(b.cpu !== undefined ? { cpu: b.cpu } : {}),
            ...(b.memory !== undefined ? { memory: b.memory } : {}),
            ...(hosts.length > 0 ? { hosts } : {}),
            ...(versions !== undefined ? { versions } : {}),
        };
    });
}
/** Average CPU percentage across all cores between two `os.cpus()` snapshots (no subprocess). */
export function cpuDelta(prev, prevAt, curr, currAt) {
    if (prev.length === 0 || curr.length === 0 || currAt <= prevAt)
        return undefined;
    const sum = (list) => {
        let total = 0, idle = 0;
        for (const core of list) {
            const t = core.times;
            total += t.user + t.nice + t.sys + t.idle + t.irq;
            idle += t.idle;
        }
        return { total, idle };
    };
    const a = sum(prev), b = sum(curr);
    const dTotal = b.total - a.total, dIdle = b.idle - a.idle;
    if (!Number.isFinite(dTotal) || dTotal <= 0 || !Number.isFinite(dIdle) || dIdle < 0)
        return undefined;
    const pct = Math.max(0, Math.min(100, round1(((dTotal - dIdle) / dTotal) * 100)));
    const minutes = Math.max(1, Math.round((currAt - prevAt) / 60_000));
    return { pct, cores: curr.length, minutes };
}
/**
 * Parse macOS `vm_stat` output using Apple Activity Monitor's Memory Used definition:
 * `(max(0, Anonymous - Purgeable) + Wired + Occupied by compressor) * pageSize`.
 * Excludes reclaimable file-backed cache (unlike `os.freemem()`).
 */
export function parseVmStatUsedMiB(output) {
    const pageSize = Number(/page size of (\d+) bytes/i.exec(output)?.[1] ?? 0);
    if (!Number.isFinite(pageSize) || pageSize <= 0)
        return undefined;
    const readPages = (re) => {
        const m = re.exec(output);
        if (m === null)
            return undefined;
        const n = Number(m[1]);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const anon = readPages(/Anonymous pages:\s+(\d+)/);
    const wired = readPages(/Pages wired down:\s+(\d+)/);
    const compressed = readPages(/Pages occupied by compressor:\s+(\d+)/);
    const purgeable = readPages(/Pages purgeable:\s+(\d+)/) ?? 0;
    if (anon === undefined || wired === undefined || compressed === undefined)
        return undefined;
    const usedBytes = (Math.max(0, anon - purgeable) + wired + compressed) * pageSize;
    return Math.round(usedBytes / MIB);
}
/** Fallback macOS memory calculation from `memory_pressure` (`System-wide memory free percentage`). */
export function parseMemoryPressureUsedMiB(output, totalBytes) {
    const m = /System-wide memory free percentage:\s*(\d+)%/i.exec(output);
    if (m === null || !Number.isFinite(totalBytes) || totalBytes <= 0)
        return undefined;
    const freePct = Math.max(0, Math.min(100, Number(m[1])));
    return Math.round((totalBytes / MIB) * ((100 - freePct) / 100));
}
/** Parse Linux `/proc/meminfo` using `MemAvailable` (excludes reclaimable page cache). */
export function parseProcMeminfoUsedMiB(content) {
    const kb = (key) => {
        const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(content);
        if (m === null)
            return undefined;
        const n = Number(m[1]);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const totalKb = kb('MemTotal');
    if (totalKb === undefined || totalKb <= 0)
        return undefined;
    let availKb = kb('MemAvailable');
    if (availKb === undefined) {
        const free = kb('MemFree') ?? 0;
        const buffers = kb('Buffers') ?? 0;
        const cached = kb('Cached') ?? 0;
        const reclaim = kb('SReclaimable') ?? 0;
        availKb = free + buffers + cached + reclaim;
    }
    const totalMiB = Math.round(totalKb / 1024);
    const usedMiB = Math.max(0, Math.min(totalMiB, Math.round((totalKb - availKb) / 1024)));
    return { usedMiB, totalMiB };
}
function parseTopSizeMiB(raw) {
    const m = /^(\d+(?:\.\d+)?)([BKMGT])[+-]?$/i.exec(raw);
    if (m === null)
        return undefined;
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0)
        return undefined;
    switch (m[2].toUpperCase()) {
        case 'B': return val / MIB;
        case 'K': return val / 1024;
        case 'M': return val;
        case 'G': return val * 1024;
        case 'T': return val * 1024 * 1024;
        default: return undefined;
    }
}
/**
 * Parse `top -l 1 -stats pid,ppid,mem,command` on macOS.
 * `MEM` reports `phys_footprint` (matching Activity Monitor and including compressed memory).
 * Only bare `command` name is retained; no args, paths, or env vars exist in this output.
 */
export function parseTopProcesses(output) {
    const map = new Map();
    const lines = output.split('\n');
    const headerIdx = lines.findIndex(line => /^PID\s+PPID\s+MEM\s+COMMAND/.test(line.trim()));
    if (headerIdx < 0)
        return map;
    for (let i = headerIdx + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim())
            continue;
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (m === null)
            continue;
        const pid = Number(m[1]), ppid = Number(m[2]), mib = parseTopSizeMiB(m[3]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || mib === undefined)
            continue;
        const name = basename(m[4].trim()).slice(0, 64);
        map.set(pid, { pid, ppid, name, mib });
    }
    return map;
}
/** Parse `ps -ax -o pid=,ppid=,rss=,comm=` output (Linux primary, macOS fallback). Strips any directory prefix from `comm`. */
export function parsePsProcesses(output) {
    const map = new Map();
    for (const line of output.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m === null)
            continue;
        const pid = Number(m[1]), ppid = Number(m[2]), rssKb = Number(m[3]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isFinite(rssKb) || rssKb < 0)
            continue;
        const name = basename(m[4].trim()).slice(0, 64);
        map.set(pid, { pid, ppid, name, mib: rssKb / 1024 });
    }
    return map;
}
function buildChildrenIndex(procs) {
    const children = new Map();
    for (const row of procs.values()) {
        if (row.ppid === row.pid)
            continue;
        let list = children.get(row.ppid);
        if (list === undefined) {
            list = [];
            children.set(row.ppid, list);
        }
        list.push(row.pid);
    }
    return children;
}
/** Sum memory (MiB) of `rootPid` and all of its descendant processes; returns undefined when `rootPid` is absent. */
export function sumSubtreeMiB(procs, rootPid, excludeRoots, childrenIndex) {
    if (typeof rootPid !== 'number' || !Number.isSafeInteger(rootPid) || rootPid <= 0 || !procs.has(rootPid))
        return undefined;
    const children = childrenIndex ?? buildChildrenIndex(procs);
    const visited = new Set();
    const stack = [rootPid];
    let total = 0;
    while (stack.length > 0) {
        const cur = stack.pop();
        if (visited.has(cur))
            continue;
        if (cur !== rootPid && excludeRoots?.has(cur) === true)
            continue;
        const row = procs.get(cur);
        if (row === undefined)
            continue;
        visited.add(cur);
        total += row.mib;
        for (const child of children.get(cur) ?? []) {
            if (!visited.has(child))
                stack.push(child);
        }
    }
    return Math.round(total);
}
/** Sum memory (MiB) across the deduplicated union of subtrees for a shared process group (e.g. Pi Web `[pid, nextPid]`, Codex server). */
export function sumSharedGroupMiB(procs, rootPids, childrenIndex) {
    const valid = rootPids.filter(pid => Number.isSafeInteger(pid) && pid > 0 && procs.has(pid));
    if (valid.length === 0)
        return undefined;
    const children = childrenIndex ?? buildChildrenIndex(procs);
    const visited = new Set();
    const stack = [...valid];
    let total = 0;
    while (stack.length > 0) {
        const cur = stack.pop();
        if (visited.has(cur))
            continue;
        const row = procs.get(cur);
        if (row === undefined)
            continue;
        visited.add(cur);
        total += row.mib;
        for (const child of children.get(cur) ?? []) {
            if (!visited.has(child))
                stack.push(child);
        }
    }
    return Math.round(total);
}
/** Helper to sum unique session memory across a list of rows, counting each `shared` group only once. */
export function totalUniqueSessionMemoryMiB(rows) {
    const seenGroups = new Set();
    let total = 0;
    for (const row of rows) {
        const mem = row.memory;
        if (mem === undefined)
            continue;
        if (mem.how === 'shared' && mem.group !== undefined) {
            if (seenGroups.has(mem.group))
                continue;
            seenGroups.add(mem.group);
        }
        total += mem.mib;
    }
    return total;
}
/** Find root PIDs whose bare executable name matches `target` (case-insensitive, ignoring `.exe` suffix). */
export function findRootPidsByName(procs, target) {
    const norm = (name) => name.toLowerCase().replace(/\.exe$/i, '');
    const want = norm(target);
    const matched = new Set();
    for (const row of procs.values()) {
        if (norm(row.name) === want)
            matched.add(row.pid);
    }
    const roots = [];
    for (const pid of matched) {
        let cur = procs.get(pid)?.ppid, hasMatchedAncestor = false, hops = 0;
        while (cur !== undefined && cur > 0 && hops++ < 64) {
            if (matched.has(cur)) {
                hasMatchedAncestor = true;
                break;
            }
            const parent = procs.get(cur);
            if (parent === undefined || parent.ppid === cur)
                break;
            cur = parent.ppid;
        }
        if (!hasMatchedAncestor)
            roots.push(pid);
    }
    return roots.sort((a, b) => a - b);
}
function execText(file, args, timeoutMs) {
    return new Promise(resolve => {
        execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
            resolve(error === null ? stdout : undefined);
        });
    });
}
async function withTimeout(work, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            work.then(value => ({ timedOut: false, value })),
            new Promise(resolve => {
                timer = setTimeout(() => { resolve({ timedOut: true }); }, timeoutMs);
                timer.unref();
            }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/** Read whole-machine memory (MiB) appropriate for each OS. Returns undefined on WSL or on failure/timeout. */
export async function readSystemMemoryMiB(system, timeoutMs = MACHINE_STATS_TIMEOUT_MS) {
    if (system === 'wsl')
        return undefined;
    const totalBytes = totalmem();
    if (!Number.isFinite(totalBytes) || totalBytes <= 0)
        return undefined;
    const totalMiB = Math.round(totalBytes / MIB);
    if (system === 'windows') {
        const freeBytes = freemem();
        const usedMiB = Math.max(0, Math.min(totalMiB, Math.round((totalBytes - freeBytes) / MIB)));
        return { usedMiB, totalMiB };
    }
    if (system === 'mac') {
        const vmOut = await execText('/usr/bin/vm_stat', [], timeoutMs);
        const vmUsed = vmOut === undefined ? undefined : parseVmStatUsedMiB(vmOut);
        if (vmUsed !== undefined)
            return { usedMiB: Math.min(totalMiB, vmUsed), totalMiB };
        const mpOut = await execText('/usr/bin/memory_pressure', [], timeoutMs);
        const mpUsed = mpOut === undefined ? undefined : parseMemoryPressureUsedMiB(mpOut, totalBytes);
        if (mpUsed !== undefined)
            return { usedMiB: Math.min(totalMiB, mpUsed), totalMiB };
        return undefined;
    }
    // Linux: /proc/meminfo
    const info = await readFile('/proc/meminfo', 'utf8').catch(() => undefined);
    if (info !== undefined) {
        const parsed = parseProcMeminfoUsedMiB(info);
        if (parsed !== undefined)
            return parsed;
    }
    const freeBytes = freemem();
    return { usedMiB: Math.max(0, Math.min(totalMiB, Math.round((totalBytes - freeBytes) / MIB))), totalMiB };
}
/** Read process table `(pid, ppid, name, mib)` in one call per OS; returns empty map on failure/timeout or Windows without resident helper. */
export async function readSystemProcesses(system, timeoutMs = MACHINE_STATS_TIMEOUT_MS, windowsProcs) {
    if (system === 'windows') {
        if (windowsProcs === undefined)
            return new Map();
        const list = await windowsProcs(timeoutMs).catch(() => undefined);
        if (!Array.isArray(list))
            return new Map();
        const map = new Map();
        for (const row of list) {
            if (row && Number.isSafeInteger(row.pid) && row.pid > 0 && Number.isSafeInteger(row.ppid) && row.ppid >= 0 && typeof row.mib === 'number' && Number.isFinite(row.mib) && row.mib >= 0) {
                map.set(row.pid, { pid: row.pid, ppid: row.ppid, name: basename(String(row.name ?? '')).slice(0, 64), mib: row.mib });
            }
        }
        return map;
    }
    if (system === 'mac') {
        const topOut = await execText('/usr/bin/top', ['-l', '1', '-stats', 'pid,ppid,mem,command'], timeoutMs);
        if (topOut !== undefined) {
            const parsed = parseTopProcesses(topOut);
            if (parsed.size > 0)
                return parsed;
        }
        const psOut = await execText('/bin/ps', ['-ax', '-o', 'pid=,ppid=,rss=,comm='], timeoutMs);
        return psOut === undefined ? new Map() : parsePsProcesses(psOut);
    }
    const psOut = await execText('ps', ['-ax', '-o', 'pid=,ppid=,rss=,comm='], timeoutMs);
    return psOut === undefined ? new Map() : parsePsProcesses(psOut);
}
/**
 * Create a lightweight, fail-soft machine stats sampler (default 15-minute cadence, 5-second hard timeout).
 * Never throws to callers, never spawns a process on CPU reads, and preserves prior `at` on collector failure/timeout.
 */
export function createMachineSampler(options) {
    const intervalMs = options.intervalMs ?? MACHINE_STATS_INTERVAL_MS;
    const timeoutMs = options.timeoutMs ?? MACHINE_STATS_TIMEOUT_MS;
    const now = options.now ?? (() => Date.now());
    const readCpus = options.readCpus ?? (() => osCpus());
    const readMem = options.readMemory ?? (ms => readSystemMemoryMiB(options.system, ms));
    const readProcs = options.readProcesses ?? (ms => options.includeProcesses === true ? readSystemProcesses(options.system, ms) : Promise.resolve(new Map()));
    let lastSample;
    let lastAttemptAt = -Infinity;
    let prevCpu;
    let inFlight;
    let disposed = false;
    let timer;
    let warmupTimer;
    const isWsl = options.system === 'wsl';
    if (!isWsl) {
        try {
            prevCpu = { cores: readCpus(), at: now() };
        }
        catch { /* ignore */ }
    }
    const runSample = async () => {
        const startedReal = Date.now();
        const at = now();
        lastAttemptAt = at;
        let cpu;
        if (!isWsl) {
            try {
                const currCores = readCpus();
                if (prevCpu !== undefined)
                    cpu = cpuDelta(prevCpu.cores, prevCpu.at, currCores, at);
                prevCpu = { cores: currCores, at };
            }
            catch { /* fail-soft */ }
        }
        let host;
        try {
            host = options.readHost?.();
        }
        catch { /* fail-soft */ }
        let memory;
        let processes = new Map();
        let failed = false;
        const work = Promise.all([
            isWsl ? Promise.resolve(undefined) : readMem(timeoutMs),
            options.includeProcesses === true ? readProcs(timeoutMs) : Promise.resolve(new Map()),
        ]);
        const raced = await withTimeout(work.then(([mem, procs]) => ({ ok: true, mem, procs }), () => ({ ok: false })), timeoutMs);
        if (raced.timedOut || !raced.value.ok) {
            failed = true;
        }
        else {
            memory = raced.value.mem;
            processes = raced.value.procs;
        }
        const durationMs = Math.max(0, Date.now() - startedReal);
        // Fail-soft: on error/timeout, if we already have a previous sample keep its original `at` (and drop stale procs);
        // on a fresh startup with no prior sample, emit whatever succeeded without throwing.
        if (failed && lastSample !== undefined) {
            lastSample = { stats: lastSample.stats, processes: new Map(), durationMs };
            return lastSample;
        }
        // If whole-machine memory read returned undefined on a non-WSL host without throwing, keep the last known memory reading.
        if (!isWsl && memory === undefined && lastSample?.stats.memory !== undefined) {
            memory = lastSample.stats.memory;
        }
        const stats = {
            system: options.system,
            at,
            ...(cpu !== undefined ? { cpu } : {}),
            ...(memory !== undefined ? { memory } : {}),
            ...(host !== undefined ? { hosts: [host] } : {}),
        };
        const sample = { stats, processes, durationMs };
        if (!disposed)
            lastSample = sample;
        return sample;
    };
    const sampleNow = () => {
        if (inFlight !== undefined)
            return inFlight;
        inFlight = runSample().finally(() => { inFlight = undefined; });
        return inFlight;
    };
    const isDue = () => !disposed && (lastAttemptAt === -Infinity || now() - lastAttemptAt >= intervalMs);
    const sampleIfDue = async () => {
        if (isDue())
            return await sampleNow();
        return lastSample;
    };
    const triggerIfDue = () => {
        if (isDue() && inFlight === undefined)
            void sampleNow();
    };
    const start = () => {
        if (disposed || timer !== undefined)
            return;
        void sampleNow();
        if (!isWsl && intervalMs > CPU_WARMUP_MS) {
            warmupTimer = setTimeout(() => {
                warmupTimer = undefined;
                if (disposed || lastSample === undefined || lastSample.stats.cpu !== undefined)
                    return;
                try {
                    const at = now(), currCores = readCpus();
                    const cpu = prevCpu === undefined ? undefined : cpuDelta(prevCpu.cores, prevCpu.at, currCores, at);
                    if (cpu !== undefined) {
                        prevCpu = { cores: currCores, at };
                        lastSample = { ...lastSample, stats: { ...lastSample.stats, at, cpu } };
                    }
                }
                catch { /* fail-soft */ }
            }, CPU_WARMUP_MS);
            warmupTimer.unref();
        }
        timer = setInterval(() => { void sampleNow(); }, intervalMs);
        timer.unref();
    };
    const dispose = () => {
        disposed = true;
        if (timer !== undefined) {
            clearInterval(timer);
            timer = undefined;
        }
        if (warmupTimer !== undefined) {
            clearTimeout(warmupTimer);
            warmupTimer = undefined;
        }
    };
    return { latest: () => lastSample, sampleNow, sampleIfDue, triggerIfDue, start, dispose };
}
