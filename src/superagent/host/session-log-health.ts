/**
 * #990 plugin-side OOM mitigation: read-only session log size health snapshot & oversized alerts.
 *
 * Strictly read-only (`statSync` metadata only, never reads or decompresses session log bodies):
 * - Summarizes on-disk compressed session log footprint (`totalSessions`, `totalLogMiB`, `oversizedCount`,
 *   `wakeBlockedCount`, top-N largest sessions, plus host `rssMiB` and `heapUsedMiB`) for `/__dsh_a2a/state`,
 *   `SuperagentHost.state()`, `NodeOps.status()`, and `a2a-net user node status`.
 * - Raises `session-log-oversized` in `SuperagentHost.health()` / `HealthReminders` / `TeamHealthBanner`
 *   when a team router or member session exceeds `sessionLogWarnMiB` or is blocked from automatic wake by
 *   `wakeMaxLogMiB` (suppressing misleading `member-not-loaded` / `router-not-loaded` "open to wake" alerts
 *   that could otherwise prompt an operator to load an OOM-sized session into V8 heap).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/session-log-health
 */

import type { HealthProblem } from './health-reminders.ts'
import type { WakeOverLimitPolicy } from '../../wake-guard.ts'

const MIB = 1024 * 1024

/** Default on-disk compressed session log warning threshold in MiB (matches #990 incident profile: >50 MiB sessions). */
export const DEFAULT_SESSION_LOG_WARN_MIB = 50
/** Default cache TTL so frequent `/__dsh_a2a/state` polling does not re-stat session directories on every tick. */
export const SESSION_LOG_HEALTH_CACHE_TTL_MS = 30_000
/** Maximum number of largest sessions included in `top`. */
export const SESSION_LOG_TOP_CAP = 5
/** Maximum number of oversized sessions included in `oversized`. */
export const SESSION_LOG_OVERSIZED_CAP = 32
/** Empirical V8 heap amplification of compressed DSH JSONL/Zstd logs measured in #990 (~5.7x compressed size). */
export const ESTIMATED_HEAP_MULTIPLIER = 5.7

export type SessionLogOversizedReason = 'wake-blocked' | 'loaded' | 'cold'

export interface SessionLogDiskEntry {
  readonly id: string
  readonly sizeBytes: number
}

export interface SessionLogEntry {
  readonly id: string
  readonly sizeBytes: number
  readonly sizeMiB: number
  readonly estimatedHeapMiB: number
  readonly loaded: boolean
  readonly wakeBlocked: boolean
  readonly oversized: boolean
}

export interface SessionLogHealthReading {
  readonly checkedAt: string
  readonly warnMiB: number
  readonly wakeMaxLogMiB: number
  readonly wakeOverLimitPolicy: WakeOverLimitPolicy
  readonly totalSessions: number
  readonly loadedSessions: number
  readonly totalLogBytes: number
  readonly totalLogMiB: number
  readonly oversizedCount: number
  readonly wakeBlockedCount: number
  readonly rssMiB: number
  readonly heapUsedMiB: number
  readonly top: readonly SessionLogEntry[]
  readonly oversized: readonly SessionLogEntry[]
}

export interface SessionLogHealthSnapshot {
  readonly reading: SessionLogHealthReading
  readonly sizeOf: (id: string) => SessionLogEntry | undefined
}

export interface SessionLogHealthInput {
  readonly entries: readonly SessionLogDiskEntry[]
  readonly isLoaded: (id: string) => boolean
  readonly isExcluded?: (id: string) => boolean
  readonly warnMiB: number
  readonly wakeMaxLogMiB: number
  readonly wakeOverLimitPolicy: WakeOverLimitPolicy
  readonly memoryUsage?: { readonly rss: number; readonly heapUsed: number }
  readonly topCap?: number
  readonly oversizedCap?: number
  readonly nowMs?: number
}

const round1 = (value: number): number => Math.round(value * 10) / 10
const positiveMiB = (raw: number): number => (Number.isFinite(raw) && raw > 0 ? raw : 0)

/** Evaluate a bounded, read-only session log size health snapshot from `statSync` disk entries. */
export function evaluateSessionLogHealth(input: SessionLogHealthInput): SessionLogHealthSnapshot {
  const warnMiB = positiveMiB(input.warnMiB)
  const wakeMaxLogMiB = positiveMiB(input.wakeMaxLogMiB)
  const wakeOverLimitPolicy: WakeOverLimitPolicy = input.wakeOverLimitPolicy === 'defer' ? 'defer' : 'skip'
  const warnBytes = warnMiB > 0 ? warnMiB * MIB : Number.POSITIVE_INFINITY
  const wakeMaxBytes = wakeMaxLogMiB > 0 ? wakeMaxLogMiB * MIB : Number.POSITIVE_INFINITY
  const topCap = Math.max(0, Math.floor(input.topCap ?? SESSION_LOG_TOP_CAP))
  const oversizedCap = Math.max(0, Math.floor(input.oversizedCap ?? SESSION_LOG_OVERSIZED_CAP))
  const mem = input.memoryUsage ?? process.memoryUsage()
  const nowMs = input.nowMs ?? Date.now()

  const byId = new Map<string, SessionLogEntry>()
  const all: SessionLogEntry[] = []
  let totalLogBytes = 0
  let loadedSessions = 0
  let oversizedCount = 0
  let wakeBlockedCount = 0

  for (const raw of input.entries) {
    if (typeof raw.id !== 'string' || raw.id === '') continue
    const sizeBytes = Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0 ? Math.floor(raw.sizeBytes) : 0
    if (byId.has(raw.id)) continue
    const loaded = input.isLoaded(raw.id)
    const excluded = input.isExcluded?.(raw.id) === true
    const wakeBlocked = !loaded && !excluded && wakeMaxLogMiB > 0 && wakeOverLimitPolicy === 'skip' && sizeBytes > wakeMaxBytes
    const oversized = (warnMiB > 0 && sizeBytes >= warnBytes) || wakeBlocked
    const sizeMiB = round1(sizeBytes / MIB)
    const entry: SessionLogEntry = {
      id: raw.id,
      sizeBytes,
      sizeMiB,
      estimatedHeapMiB: Math.round((sizeBytes / MIB) * ESTIMATED_HEAP_MULTIPLIER),
      loaded,
      wakeBlocked,
      oversized,
    }
    byId.set(raw.id, entry)
    all.push(entry)
    totalLogBytes += sizeBytes
    if (loaded) loadedSessions += 1
    if (oversized) oversizedCount += 1
    if (wakeBlocked) wakeBlockedCount += 1
  }

  all.sort((a, b) => (b.sizeBytes !== a.sizeBytes ? b.sizeBytes - a.sizeBytes : a.id.localeCompare(b.id)))
  const top = all.slice(0, topCap)
  const oversized = all.filter(entry => entry.oversized).slice(0, oversizedCap)

  const reading: SessionLogHealthReading = {
    checkedAt: new Date(nowMs).toISOString(),
    warnMiB,
    wakeMaxLogMiB,
    wakeOverLimitPolicy,
    totalSessions: all.length,
    loadedSessions,
    totalLogBytes,
    totalLogMiB: round1(totalLogBytes / MIB),
    oversizedCount,
    wakeBlockedCount,
    rssMiB: round1(mem.rss / MIB),
    heapUsedMiB: round1(mem.heapUsed / MIB),
    top,
    oversized,
  }
  return { reading, sizeOf: id => byId.get(id) }
}

/** Human-readable detail for one `session-log-oversized` health problem (no internal paths or secrets). */
export function sessionLogOversizedDetail(
  entry: SessionLogEntry,
  reading: Pick<SessionLogHealthReading, 'warnMiB' | 'wakeMaxLogMiB'>,
  reason: SessionLogOversizedReason,
): string {
  const size = `${entry.sizeMiB.toFixed(1)} MiB`
  const est = `~${String(entry.estimatedHeapMiB)} MiB`
  if (reason === 'wake-blocked') {
    return `压缩日志 ${size}（预估载入堆占 ${est}）超过自动唤醒上限 wakeMaxLogMiB=${String(reading.wakeMaxLogMiB)} MiB，已阻止自动加载；请勿直接打开，请先原地轮换或新建交接会话`
  }
  if (reason === 'loaded') {
    return `压缩日志 ${size}（预估堆占 ${est}）已达告警阈值 ${String(reading.warnMiB)} MiB 且当前常驻内存；建议空闲时通过原地重置/轮换或交接新会话释放堆占用`
  }
  return `压缩日志 ${size}（预估载入堆占 ${est}）已达告警阈值 ${String(reading.warnMiB)} MiB（当前未加载）；建议先配置 wakeMaxLogMiB 并轮换后再唤醒`
}

/**
 * Derive `session-log-oversized` health problems for a team's router and members, plus the set of unloaded sessions
 * whose `member-not-loaded` / `router-not-loaded` alert should be suppressed because `wakeMaxLogMiB` intentionally
 * blocked automatic wake.
 */
export function sessionLogHealthProblems(input: {
  readonly router?: string
  readonly members: readonly string[]
  readonly loaded: (id: string) => boolean
  readonly excluded: (id: string) => boolean
  readonly snapshot: SessionLogHealthSnapshot | undefined
}): { readonly problems: readonly HealthProblem[]; readonly suppressNotLoaded: ReadonlySet<string> } {
  const suppressNotLoaded = new Set<string>()
  const problems: HealthProblem[] = []
  const snapshot = input.snapshot
  if (snapshot === undefined) return { problems, suppressNotLoaded }

  const seen = new Set<string>()
  const ids: string[] = []
  if (input.router !== undefined && input.router !== '') {
    seen.add(input.router)
    ids.push(input.router)
  }
  for (const member of input.members) {
    if (member === '' || seen.has(member)) continue
    seen.add(member)
    ids.push(member)
  }

  const { reading, sizeOf } = snapshot
  for (const id of ids) {
    const entry = sizeOf(id)
    if (entry === undefined) continue
    const isLoaded = input.loaded(id)
    const isExcluded = input.excluded(id)
    if (!isLoaded && entry.wakeBlocked) {
      suppressNotLoaded.add(id)
      problems.push({
        code: 'session-log-oversized',
        session: id,
        reason: 'wake-blocked',
        count: Math.round(entry.sizeMiB),
        detail: sessionLogOversizedDetail(entry, reading, 'wake-blocked'),
      })
      continue
    }
    if (reading.warnMiB > 0 && entry.sizeBytes >= reading.warnMiB * MIB) {
      if (!isLoaded && isExcluded) continue
      const reason: SessionLogOversizedReason = isLoaded ? 'loaded' : 'cold'
      problems.push({
        code: 'session-log-oversized',
        session: id,
        reason,
        count: Math.round(entry.sizeMiB),
        detail: sessionLogOversizedDetail({ ...entry, loaded: isLoaded }, reading, reason),
      })
    }
  }
  return { problems, suppressNotLoaded }
}

/** TTL-cached wrapper around `evaluateSessionLogHealth` so frequent state/health polls never rescan disks. */
export function createCachedSessionLogHealthReader(
  read: () => SessionLogHealthSnapshot,
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): () => SessionLogHealthSnapshot {
  const ttlMs = Math.max(0, options.ttlMs ?? SESSION_LOG_HEALTH_CACHE_TTL_MS)
  const now = options.now ?? (() => Date.now())
  let cached: { readonly at: number; readonly value: SessionLogHealthSnapshot } | undefined
  return () => {
    const ts = now()
    if (cached !== undefined && ts - cached.at < ttlMs) return cached.value
    const value = read()
    cached = { at: ts, value }
    return value
  }
}
