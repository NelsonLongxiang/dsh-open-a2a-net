/**
 * #1447: Read-only detection of `dsh-subprocess-<hostPid>-*.scope` units whose parent host is gone.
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
  /** Whether a pid is a live process (guards against pid reuse). Default: `/proc/<pid>` exists. */
  readonly isAlive?: (pid: number) => boolean
}

/** The host pid encoded in a scope unit name, or undefined when it is not a subprocess scope. */
export function scopeHostPid(unit: string): string | undefined {
  if (!unit.startsWith(SUBPROCESS_SCOPE_PREFIX)) return undefined
  const rest = unit.slice(SUBPROCESS_SCOPE_PREFIX.length).replace(/\.scope$/, '')
  const dash = rest.indexOf('-')
  if (dash <= 0) return undefined
  const pid = rest.slice(0, dash)
  return /^\d+$/.test(pid) ? pid : undefined
}

const UNAVAILABLE: OrphanSubprocessReading = Object.freeze({
  ok: true, status: 'unavailable', orphaned: false, count: 0, hostPids: [], scopes: [], processes: 0, swapBytes: null,
})

const readDefaultScopes = (): ScopeRow[] => {
  const out = execFileSync('systemctl', ['--user', 'list-units', '--type=scope', '--all', '--no-legend', '--plain'], { encoding: 'utf8' })
  const rows: ScopeRow[] = []
  for (const line of out.split('\n')) {
    const unit = line.trim().split(/\s+/)[0]
    if (unit === undefined) continue
    if (unit.startsWith(SUBPROCESS_SCOPE_PREFIX) && unit.endsWith('.scope')) rows.push({ unit })
  }
  return rows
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

/** The scope unit a process lives in, taken from its cgroup line. */
const scopeOf = (cgroup: string): string | undefined => {
  const at = cgroup.indexOf(SUBPROCESS_SCOPE_PREFIX)
  if (at < 0) return undefined
  const rest = cgroup.slice(at)
  const end = rest.indexOf('.scope')
  return end < 0 ? undefined : rest.slice(0, end + '.scope'.length)
}

/**
 * Find `dsh-subprocess-<hostPid>-*.scope` units whose parent host is gone.
 *
 * A scope is orphaned when all three hold: it is not this host's own, at least one live process
 * still sits in it, and its host pid is neither a live process nor the live parent of any member.
 * Strictly read-only; never throws and never modifies state.
 */
export function checkOrphanSubprocessScopes(options: CheckOrphanSubprocessOptions = {}): OrphanSubprocessReading {
  const selfPid = options.selfPid ?? process.pid
  const isAlive = options.isAlive ?? ((pid: number) => {
    try { readFileSync('/proc/' + pid + '/stat', 'utf8'); return true } catch { return false }
  })
  let scopes: readonly ScopeRow[]
  let procs: readonly ProcRow[]
  try {
    scopes = options.scopes ?? readDefaultScopes()
    procs = options.procs ?? readDefaultProcs()
  } catch {
    return UNAVAILABLE
  }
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
    if (isAlive(Number(host))) continue
    if (members.some((p) => String(p.ppid) === host && isAlive(p.ppid))) continue
    orphaned.push(unit)
    hostPids.add(host)
    processes += members.length
    for (const p of members) {
      if (p.swapKb === undefined) swapKnown = false
      else swap += p.swapKb * 1024
    }
  }
  orphaned.sort()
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

/** Concise Chinese detail string shared by health() problems and health reminders. */
export function orphanSubprocessDetail(reading: OrphanSubprocessReading): string {
  const swap = reading.swapBytes === null ? '换出占用未知' : '换出内存约 ' + Math.round(reading.swapBytes / 1048576) + 'MB'
  return '父宿主 ' + reading.hostPids.join('、') + ' 已不在，残留 ' + reading.count + ' 个子进程 scope（' + reading.processes + ' 个进程，' + swap + '）'
}
