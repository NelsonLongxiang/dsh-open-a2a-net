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

import { readdirSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

/** The scope a `run_code` worker lives in: `dsh-subprocess-<hostPid>-<id>.scope`. */
export const SUBPROCESS_SCOPE_PREFIX = 'dsh-subprocess-'

/** Same bound as upstream `dsh-subprocess-local/src/linux-scope.ts`, so a hung user bus cannot block the host. */
const SYSTEMCTL_TIMEOUT_MS = 5_000

/** A reading is reused for this long: one `state()` call reads health and the state section. */
const CACHE_TTL_MS = 15_000

/** Max scope names reported in detail; the count is always exact. */
const MAX_REPORTED = 50

/** Read-only check result exposed in `node status`, `/__dsh_a2a/state`, and superagent health. */
export interface OrphanSubprocessReading {
  readonly ok: boolean
  readonly status: 'ok' | 'orphans' | 'unavailable'
  /** True when at least one scope's parent host is gone. */
  readonly orphaned: boolean
  /** Number of orphaned scopes. */
  readonly count: number
  /** Distinct parent-host pids that are gone. */
  readonly hostPids: readonly string[]
  /** Up to 50 scope names, for the operator to inspect. */
  readonly scopes: readonly string[]
  /** Processes still alive inside the orphaned scopes. */
  readonly processes: number
  /** Their swapped-out memory in bytes; null when any is unreadable. */
  readonly swapBytes: number | null
}

export interface ScopeRow {
  readonly unit: string
}

export interface ProcRow {
  readonly pid: number
  readonly ppid: number
  /** cgroup text; the scope name is looked up inside it. */
  readonly cgroup: string
  /** `VmSwap` in kB, when readable. */
  readonly swapKb?: number | undefined
}

export interface CheckOrphanSubprocessOptions {
  /** `dsh-subprocess-*.scope` units. Default: the user manager's list. */
  readonly scopes?: readonly ScopeRow[]
  /** Process table. Default: scan `/proc`. */
  readonly procs?: readonly ProcRow[]
  /** The pid of *this* host; its own scopes are never orphans. Default: `process.pid`. */
  readonly selfPid?: number
  /** Whether a pid is a live process. Default: `/proc/<pid>` exists or the pid is signalable. */
  readonly isAlive?: (pid: number) => boolean
  /** Platform. Default: `process.platform`; anything but `linux` short-circuits to `unavailable`. */
  readonly platform?: NodeJS.Platform
}

/** Exactly the unit name upstream `unitStem('dsh-subprocess')` produces: pid without a leading zero, 12 hex chars. */
const SCOPE_UNIT = /^dsh-subprocess-([1-9]\d*)-([0-9a-f]{12})\.scope$/

/** The host pid encoded in a scope unit name, or undefined when the name is not a subprocess scope. */
export function scopeHostPid(unit: string): string | undefined {
  return SCOPE_UNIT.exec(unit)?.[1]
}

/** A cgroup path segment; the scope must stand alone between separators so `my-dsh-subprocess-…` never matches. */
const scopeOf = (cgroup: string): string | undefined => {
  const m = /(?:^|\/)(dsh-subprocess-[1-9]\d*-[0-9a-f]{12}\.scope)(?:\/|$)/.exec(cgroup)
  return m?.[1]
}

const UNAVAILABLE: OrphanSubprocessReading = Object.freeze({
  ok: true, status: 'unavailable', orphaned: false, count: 0, hostPids: [], scopes: [], processes: 0, swapBytes: null,
})

/** Default liveness: ENOENT means gone; a permission error means *alive but not ours to inspect*, never dead. */
const defaultIsAlive = (pid: number): boolean => {
  try { readFileSync('/proc/' + pid + '/stat', 'utf8'); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    return true // EACCES, hidepid, EPERM…: assume alive, so a live host is never misreported as dead
  }
}

const readDefaultScopes = (): ScopeRow[] => {
  const out = execFileSync('systemctl', ['--user', 'list-units', '--type=scope', '--all', '--no-legend', '--plain'], { encoding: 'utf8', timeout: SYSTEMCTL_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] })
  const units = new Set<string>()
  for (const line of out.split('\n')) {
    const unit = line.trim().split(/\s+/)[0]
    if (unit !== undefined && SCOPE_UNIT.test(unit)) units.add(unit)
  }
  return [...units].sort().map((unit) => ({ unit }))
}

const readDefaultProcs = (): ProcRow[] => {
  const rows: ProcRow[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const status = readFileSync('/proc/' + pid + '/status', 'utf8')
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1])
      const swapRaw = /^VmSwap:\s+(\d+)/m.exec(status)?.[1]
      const cgroup = readFileSync('/proc/' + pid + '/cgroup', 'utf8')
      if (!Number.isFinite(ppid)) continue
      rows.push({ pid, ppid, cgroup, ...(swapRaw === undefined ? {} : { swapKb: Number(swapRaw) }) })
    } catch { /* exited between readdir and read: nothing to report */ }
  }
  return rows
}

/**
 * Find `dsh-subprocess-<hostPid>-*.scope` units whose parent host is gone.
 *
 * A scope is orphaned when all three hold: it is not this host's own, at least one live process
 * still sits in it, and its host pid is not a live process. Policy on pid reuse is conservative:
 * any live process with that pid (the real host, or an unrelated one that reused it) clears the
 * scope — a missed leftover is preferred to a false report against a running host.
 * Strictly read-only; never throws and never modifies state.
 */
export function checkOrphanSubprocessScopes(options: CheckOrphanSubprocessOptions = {}): OrphanSubprocessReading {
  if ((options.platform ?? process.platform) !== 'linux') return UNAVAILABLE
  const selfPid = options.selfPid ?? process.pid
  const isAlive = options.isAlive ?? defaultIsAlive
  let scopes: readonly ScopeRow[]
  let procs: readonly ProcRow[]
  try {
    scopes = options.scopes ?? readDefaultScopes()
    procs = options.procs ?? readDefaultProcs()
  } catch {
    return UNAVAILABLE
  }
  // Callers may pass unsorted or duplicate scope rows: the reading is canonical regardless.
  scopes = [...new Set(scopes.map(({ unit }) => unit))].sort().map((unit) => ({ unit }))
  const byScope = new Map<string, ProcRow[]>()
  for (const p of procs) {
    const unit = scopeOf(p.cgroup)
    if (unit === undefined) continue
    const list = byScope.get(unit)
    if (list === undefined) byScope.set(unit, [p])
    else list.push(p)
  }
  const orphaned: string[] = []
  const hostPids = new Set<string>()
  let processes = 0
  let swap = 0
  let swapKnown = true
  for (const { unit } of scopes) {
    const host = scopeHostPid(unit)
    if (host === undefined || Number(host) === selfPid) continue
    const members = (byScope.get(unit) ?? []).filter((p) => isAlive(p.pid))
    if (members.length === 0) continue
    // Conservative on pid reuse: a live process with the host pid clears the scope, whoever it is.
    if (isAlive(Number(host))) continue
    orphaned.push(unit)
    hostPids.add(host)
    processes += members.length
    for (const p of members) {
      if (p.swapKb === undefined) swapKnown = false
      else swap += p.swapKb * 1024
    }
  }
  return {
    ok: orphaned.length === 0,
    status: orphaned.length === 0 ? 'ok' : 'orphans',
    orphaned: orphaned.length > 0,
    count: orphaned.length,
    hostPids: [...hostPids].sort(),
    scopes: orphaned.slice(0, MAX_REPORTED),
    processes,
    swapBytes: swapKnown ? swap : null,
  }
}

/**
 * A reader with a short TTL, because one `state()` call consults both `health()` and the state section.
 * `platform` defaults to the real one; `linux` forces the real path for tests, any other value short-circuits.
 */
export function createOrphanSubprocessReader(options: {
  readonly ttlMs?: number
  readonly now?: () => number
  /** `linux` forces the real path; any other value short-circuits. Default: the real platform. */
  readonly platform?: NodeJS.Platform
  /** The underlying read. Injected by tests, so no test touches the real systemctl or /proc. */
  readonly read?: () => OrphanSubprocessReading
} = {}): () => OrphanSubprocessReading {
  const ttl = options.ttlMs ?? CACHE_TTL_MS
  const now = options.now ?? (() => Date.now())
  const read = options.read ?? (() => checkOrphanSubprocessScopes({ platform: options.platform ?? process.platform }))
  let cached: { at: number; reading: OrphanSubprocessReading } | undefined
  return () => {
    const at = now()
    if (cached === undefined || at - cached.at >= ttl) {
      cached = { at, reading: read() }
    }
    return cached.reading
  }
}

/** Concise Chinese detail string shared by health() problems and health reminders. */
export function orphanSubprocessDetail(reading: OrphanSubprocessReading): string {
  const swap = reading.swapBytes === null ? '换出占用未知' : '换出内存约 ' + Math.round(reading.swapBytes / 1048576) + 'MB'
  return '父宿主 ' + reading.hostPids.join('、') + ' 已不在，残留 ' + reading.count + ' 个子进程 scope（' + reading.processes + ' 个进程，' + swap + '）'
}
