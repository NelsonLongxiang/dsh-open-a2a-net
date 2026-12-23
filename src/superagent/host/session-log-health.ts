/**
 * #990 plugin-side OOM mitigation: read-only session log size health snapshot & oversized alerts.
 *
 * Strictly read-only (`statSync` metadata only, never reads or decompresses session log bodies):
 * - Summarizes on-disk compressed session log footprint (`totalSessions`, `totalLogMiB`, `loadedLogMiB`,
 *   `oversizedCount`, `totalOversized`, top-N largest sessions,
 *   plus host `rssMiB` and `heapUsedMiB`) for `/__dsh_a2a/state`, `SuperagentHost.state()`,
 *   `NodeOps.status()`, and `a2a-net user node status`.
 * - Raises `session-log-oversized` when an active/loaded/unarchived team router or member session exceeds
 *   `sessionLogWarnMiB`, and `session-log-total-oversized` when combined loaded session logs reach `sessionLogTotalWarnMiB` (catching
 *   multi-session accumulation like .88 where 4×33–42 MiB sessions sum to ~147 MiB without any single session
 *   crossing 50 MiB).
 * - Suppresses `member-not-loaded` / `router-not-loaded` alerts for sessions that are archived.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/session-log-health
 */

import type { HealthProblem } from './health-reminders.ts'
import { shortSessionId } from '../../session-short-id.ts'
import { WAKE_LOG_EXPANSION_FACTOR } from '../../wake-guard.ts'

const MIB = 1024 * 1024

/** Default per-session compressed log warning threshold in MiB (matches #990 incident profile: >50 MiB sessions). */
export const DEFAULT_SESSION_LOG_WARN_MIB = 50
/** Default combined loaded-session compressed log warning threshold in MiB (catches multi-session accumulation, e.g. .88 4×35 MiB = 147 MiB). */
export const DEFAULT_SESSION_LOG_TOTAL_WARN_MIB = 100
/** Default cache TTL so frequent `/__dsh_a2a/state` polling does not re-stat session directories on every tick. */
export const SESSION_LOG_HEALTH_CACHE_TTL_MS = 30_000
/** Maximum number of largest sessions included in `top`. */
export const SESSION_LOG_TOP_CAP = 5
/** Maximum number of oversized sessions included in `oversized`. */
export const SESSION_LOG_OVERSIZED_CAP = 32
/** How many times its size on disk a log takes in V8's heap, from talk to browser pages; the most is what the wake guard counts with. */
export const ESTIMATED_HEAP_MULTIPLIER_MIN = 5
export const ESTIMATED_HEAP_MULTIPLIER_MAX = WAKE_LOG_EXPANSION_FACTOR
const ESTIMATED_HEAP_MULTIPLIERS = `${String(ESTIMATED_HEAP_MULTIPLIER_MIN)}×–${String(ESTIMATED_HEAP_MULTIPLIER_MAX)}×`
/** Cold (unloaded) logs untouched for at least 7 days are treated as dormant and do not emit `cold` alerts. */
export const STALE_COLD_SESSION_MS = 7 * 24 * 3_600_000

export type SessionLogOversizedReason = 'loaded' | 'cold'

export interface SessionLogDiskEntry {
  readonly id: string
  readonly sizeBytes: number
  readonly mtimeMs?: number
}

export interface SessionLogEntry {
  readonly id: string
  readonly sizeBytes: number
  readonly sizeMiB: number
  readonly estimatedHeapMinMiB: number
  readonly estimatedHeapMaxMiB: number
  /** Conservative upper-bound estimated V8 heap footprint in MiB: the log's size times `ESTIMATED_HEAP_MULTIPLIER_MAX`. */
  readonly estimatedHeapMiB: number
  readonly mtimeMs?: number
  readonly loaded: boolean
  readonly archived: boolean
  readonly staleCold: boolean
  readonly oversized: boolean
}

export interface SessionLogHealthReading {
  readonly checkedAt: string
  readonly warnMiB: number
  readonly totalWarnMiB: number
  readonly totalSessions: number
  readonly loadedSessions: number
  readonly totalLogBytes: number
  readonly totalLogMiB: number
  readonly loadedLogBytes: number
  readonly loadedLogMiB: number
  readonly loadedEstimatedHeapMinMiB: number
  readonly loadedEstimatedHeapMaxMiB: number
  readonly totalOversized: boolean
  readonly oversizedCount: number
  readonly rssMiB: number
  readonly heapUsedMiB: number
  readonly top: readonly SessionLogEntry[]
  readonly topLoaded: readonly SessionLogEntry[]
  readonly oversized: readonly SessionLogEntry[]
}

export interface SessionLogHealthSnapshot {
  readonly reading: SessionLogHealthReading
  readonly sizeOf: (id: string) => SessionLogEntry | undefined
}

export interface SessionLogHealthInput {
  readonly entries: readonly SessionLogDiskEntry[]
  readonly isLoaded: (id: string) => boolean
  readonly isArchived?: (id: string) => boolean
  readonly warnMiB: number
  readonly totalWarnMiB?: number
  readonly staleColdMs?: number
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
  const totalWarnMiB = positiveMiB(input.totalWarnMiB ?? DEFAULT_SESSION_LOG_TOTAL_WARN_MIB)
  const warnBytes = warnMiB > 0 ? warnMiB * MIB : Number.POSITIVE_INFINITY
  const totalWarnBytes = totalWarnMiB > 0 ? totalWarnMiB * MIB : Number.POSITIVE_INFINITY
  const staleColdMs = input.staleColdMs !== undefined && Number.isFinite(input.staleColdMs) && input.staleColdMs >= 0
    ? input.staleColdMs
    : STALE_COLD_SESSION_MS
  const topCap = Math.max(0, Math.floor(input.topCap ?? SESSION_LOG_TOP_CAP))
  const oversizedCap = Math.max(0, Math.floor(input.oversizedCap ?? SESSION_LOG_OVERSIZED_CAP))
  const mem = input.memoryUsage ?? process.memoryUsage()
  const nowMs = input.nowMs ?? Date.now()

  const byId = new Map<string, SessionLogEntry>()
  const all: SessionLogEntry[] = []
  let totalLogBytes = 0
  let loadedLogBytes = 0
  let loadedSessions = 0
  let oversizedCount = 0

  for (const raw of input.entries) {
    if (typeof raw.id !== 'string' || raw.id === '') continue
    const sizeBytes = Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0 ? Math.floor(raw.sizeBytes) : 0
    if (byId.has(raw.id)) continue
    const mtimeMs = typeof raw.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : undefined
    const loaded = input.isLoaded(raw.id)
    const archived = input.isArchived?.(raw.id) === true
    const staleCold = !loaded && (archived || (mtimeMs !== undefined && staleColdMs > 0 && nowMs - mtimeMs >= staleColdMs))
    const oversized = warnMiB > 0 && sizeBytes >= warnBytes && (loaded || (!archived && !staleCold))
    const sizeMiB = round1(sizeBytes / MIB)
    const estimatedHeapMinMiB = Math.round((sizeBytes / MIB) * ESTIMATED_HEAP_MULTIPLIER_MIN)
    const estimatedHeapMaxMiB = Math.round((sizeBytes / MIB) * ESTIMATED_HEAP_MULTIPLIER_MAX)
    const entry: SessionLogEntry = {
      id: raw.id,
      sizeBytes,
      sizeMiB,
      estimatedHeapMinMiB,
      estimatedHeapMaxMiB,
      estimatedHeapMiB: estimatedHeapMaxMiB,
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      loaded,
      archived,
      staleCold,
      oversized,
    }
    byId.set(raw.id, entry)
    all.push(entry)
    totalLogBytes += sizeBytes
    if (loaded) {
      loadedSessions += 1
      loadedLogBytes += sizeBytes
    }
    if (oversized) oversizedCount += 1
  }

  all.sort((a, b) => (b.sizeBytes !== a.sizeBytes ? b.sizeBytes - a.sizeBytes : a.id.localeCompare(b.id)))
  const top = all.slice(0, topCap)
  const topLoaded = all.filter(entry => entry.loaded).slice(0, topCap)
  const oversized = all.filter(entry => entry.oversized).slice(0, oversizedCap)
  const totalOversized = totalWarnMiB > 0 && loadedLogBytes >= totalWarnBytes

  const reading: SessionLogHealthReading = {
    checkedAt: new Date(nowMs).toISOString(),
    warnMiB,
    totalWarnMiB,
    totalSessions: all.length,
    loadedSessions,
    totalLogBytes,
    totalLogMiB: round1(totalLogBytes / MIB),
    loadedLogBytes,
    loadedLogMiB: round1(loadedLogBytes / MIB),
    loadedEstimatedHeapMinMiB: Math.round((loadedLogBytes / MIB) * ESTIMATED_HEAP_MULTIPLIER_MIN),
    loadedEstimatedHeapMaxMiB: Math.round((loadedLogBytes / MIB) * ESTIMATED_HEAP_MULTIPLIER_MAX),
    totalOversized,
    oversizedCount,
    rssMiB: round1(mem.rss / MIB),
    heapUsedMiB: round1(mem.heapUsed / MIB),
    top,
    topLoaded,
    oversized,
  }
  return { reading, sizeOf: id => byId.get(id) }
}

/** Human-readable detail for one `session-log-oversized` health problem (no internal paths or secrets). */
export function sessionLogOversizedDetail(
  entry: SessionLogEntry,
  reading: Pick<SessionLogHealthReading, 'warnMiB'>,
  reason: SessionLogOversizedReason,
): string {
  const size = `${entry.sizeMiB.toFixed(1)} MiB`
  const est = `~${String(entry.estimatedHeapMinMiB)}–${String(entry.estimatedHeapMaxMiB)} MiB（按 ${ESTIMATED_HEAP_MULTIPLIERS}，上沿 ${String(entry.estimatedHeapMaxMiB)} MiB）`
  if (reason === 'loaded') {
    return `压缩日志 ${size}（预估堆占 ${est}）已达告警阈值 ${String(reading.warnMiB)} MiB 且当前常驻内存；建议空闲时通过原地重置/轮换或交接新会话释放堆占用`
  }
  return `压缩日志 ${size}（预估载入堆占 ${est}）已达告警阈值 ${String(reading.warnMiB)} MiB（当前未加载）；有事叫醒它时要整份载入，建议先轮换日志`
}

/** Human-readable detail for host-wide `session-log-total-oversized` health problem. */
export function sessionLogTotalOversizedDetail(reading: SessionLogHealthReading): string {
  const est = `~${String(reading.loadedEstimatedHeapMinMiB)}–${String(reading.loadedEstimatedHeapMaxMiB)} MiB（按 ${ESTIMATED_HEAP_MULTIPLIERS}）`
  const contributors = reading.topLoaded
    .slice(0, 3)
    .map(e => `${shortSessionId(e.id)}:${e.sizeMiB.toFixed(1)}MiB`)
    .join(', ')
  return `当前已加载 ${String(reading.loadedSessions)} 个会话压缩日志合计 ${reading.loadedLogMiB.toFixed(1)} MiB（预估堆占 ${est}，宿主 RSS ${reading.rssMiB.toFixed(0)} MiB）≥ 总量告警阈值 ${String(reading.totalWarnMiB)} MiB${contributors !== '' ? `；主要贡献：${contributors}` : ''}；建议分批轮换或交接最大的长活会话`
}

/**
 * Derive `session-log-oversized` and `session-log-total-oversized` health problems for a team's router and members,
 * plus the set of unloaded sessions whose `member-not-loaded` / `router-not-loaded` alert should be suppressed
 * because they are archived.
 */
export function sessionLogHealthProblems(input: {
  readonly router?: string
  readonly members: readonly string[]
  readonly loaded: (id: string) => boolean
  readonly excluded: (id: string) => boolean
  readonly archived?: (id: string) => boolean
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
    const isLoaded = input.loaded(id)
    const isExcluded = input.excluded(id)
    const entry = sizeOf(id)
    const isArchived = input.archived?.(id) === true || entry?.archived === true
    if (!isLoaded && isArchived) {
      // Archived cold sessions must never advise operators to "open that session" or raise cold-log alerts.
      suppressNotLoaded.add(id)
      continue
    }
    if (entry === undefined) continue
    if (reading.warnMiB > 0 && entry.sizeBytes >= reading.warnMiB * MIB) {
      if (!isLoaded && (isExcluded || entry.staleCold)) continue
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

  if (reading.totalOversized) {
    problems.push({
      code: 'session-log-total-oversized',
      count: Math.round(reading.loadedLogMiB),
      detail: sessionLogTotalOversizedDetail(reading),
    })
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
