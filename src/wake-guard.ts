/**
 * #990: wake admission guards, global concurrency serialization, and RSS memory budget
 * across `wakeJoinedOnBoot`, `wakeReconcile`, and on-demand route wakes (`wakeColdTeam`).
 *
 * Plugin defaults live in config.ts. Zero disables the corresponding numeric guard.
 * @module @nelsonlongxiang/dsh-open-a2a-net/wake-guard
 */

import { readFileSync } from 'node:fs'
import { shortSessionId } from './session-short-id.ts'

const MIB = 1024 * 1024
const SHORT_HEX_RE = /^[0-9a-f]{8}$/i
const IMPORT_HEX_RE = /^import-[0-9a-f]{8}$/i
const BLOCKED_HISTORY_CAP = 64
const DEFAULT_MEMORY_RETRY_MS = 5_000

/** Linux process swap is outside RSS. Unknown or unsupported readings stay undefined. */
export function readProcessSwapBytes(platform: NodeJS.Platform = process.platform, readStatus: () => string = () => readFileSync('/proc/self/status', 'utf8')): number | undefined {
  if (platform !== 'linux') return undefined
  try {
    const match = /^VmSwap:[ \t]*(\d+)[ \t]+kB[ \t]*$/m.exec(readStatus())
    if (match === null) return undefined
    const bytes = Number(match[1]) * 1024
    return Number.isSafeInteger(bytes) ? bytes : undefined
  } catch { return undefined }
}

function validSwapBytes(bytes: number | undefined): number | undefined {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined
}

/** A periodic diagnostic independent of whether any cold wake is requested. */
export function heapPressureWarning(sample: { rss: number; heapUsed: number; heapSizeLimit: number; swapBytes?: number }): string | undefined {
  if (!(sample.heapSizeLimit > 0 && sample.heapUsed >= 0.6 * sample.heapSizeLimit)) return undefined
  const swap = validSwapBytes(sample.swapBytes)
  return `V8 heap pressure: heapUsed=${formatMiB(sample.heapUsed)}, heapLimit=${formatMiB(sample.heapSizeLimit)}, rss=${formatMiB(sample.rss)}, swap=${swap === undefined ? 'unknown' : formatMiB(swap)}`
}

/** #990 P1: default wake memory budget never exceeds 75% of V8's heap_size_limit. */
export const WAKE_HEAP_BUDGET_RATIO = 0.75
/** #990 P1: hard V8 heap headroom ceiling (heapUsed + estimated wake expansion) before OOM. */
export const WAKE_HEAP_HEADROOM_RATIO = 0.85
/** #990 P1: conservative on-disk log -> V8 heap expansion multiplier (zstd + V8 objects + 2x cold-resume overlap). */
export const WAKE_LOG_EXPANSION_FACTOR = 8

/**
 * #990 P1: default wake memory budget in MiB, clamped to both 40% of host RAM and 75% of V8 `heap_size_limit`.
 * Prevents 16–32 GiB hosts from defaulting to 6.5–13 GiB budgets far above V8's ~4.2 GiB heap limit.
 */
export function computeDefaultWakeMemoryBudgetMiB(totalMemBytes: number, heapSizeLimitBytes: number): number {
  const ramCap = Number.isFinite(totalMemBytes) && totalMemBytes > 0
    ? Math.floor((totalMemBytes * 0.4) / MIB)
    : 0
  const heapCap = Number.isFinite(heapSizeLimitBytes) && heapSizeLimitBytes > 0
    ? Math.floor((heapSizeLimitBytes * WAKE_HEAP_BUDGET_RATIO) / MIB)
    : 0
  if (ramCap > 0 && heapCap > 0) return Math.max(1, Math.min(ramCap, heapCap))
  return Math.max(1, heapCap || ramCap)
}

/** #990 P1: estimate V8 heap expansion bytes for waking a session whose on-disk log is `logSizeBytes`. */
export function estimateWakeHeapExpansionBytes(
  logSizeBytes: number | undefined,
  expansionFactor: number = WAKE_LOG_EXPANSION_FACTOR,
): number {
  if (typeof logSizeBytes !== 'number' || !Number.isFinite(logSizeBytes) || logSizeBytes <= 0) return 0
  const factor = Number.isFinite(expansionFactor) && expansionFactor > 0 ? expansionFactor : WAKE_LOG_EXPANSION_FACTOR
  return Math.round(logSizeBytes * factor)
}

export type WakePath = 'boot' | 'reconcile' | 'route'
export type WakeBlockReason = 'excluded' | 'log-too-large' | 'memory-budget' | 'heap-budget' | 'heap-expansion'

/** Only current host-wide pressure may pause the whole drain. */
export function isGlobalWakeBudgetBlock(reason: WakeBlockReason): boolean {
  return reason === 'memory-budget' || reason === 'heap-budget'
}

/** A projected session-specific refusal must finish its flight, even under queue policy. */
export function canQueueBlockedWake(admission: Extract<WakeAdmission, { allow: false }>): boolean {
  return admission.action === 'defer' && admission.reason !== 'heap-expansion'
}
export type WakeOverLimitPolicy = 'queue' | 'skip' | 'defer'
export type WakePriority = 'foreground' | 'background'

export interface WakeGuardConfig {
  readonly excludeSessions?: readonly string[]
  readonly maxLogMiB?: number
  readonly overLimitPolicy?: WakeOverLimitPolicy
  readonly maxConcurrent?: number
  readonly memoryBudgetMiB?: number
}

export interface WakeSkippedRecord {
  readonly id: string
  readonly path: WakePath
  readonly reason: WakeBlockReason
  readonly action: 'skip' | 'defer'
  readonly detail: string
  readonly at: number
  readonly logSizeBytes?: number
  readonly rssBytes?: number
  readonly swapBytes?: number
  readonly heapUsedBytes?: number
  readonly heapSizeLimitBytes?: number
  readonly estimatedExpansionBytes?: number
}

export type WakeAdmission =
  | { readonly allow: true; readonly deferredOversized?: boolean; readonly logSizeBytes?: number }
  | {
    readonly allow: false
    readonly reason: WakeBlockReason
    readonly action: 'skip' | 'defer'
    readonly detail: string
    readonly logSizeBytes?: number
    readonly rssBytes?: number
    readonly swapBytes?: number
    readonly heapUsedBytes?: number
    readonly heapSizeLimitBytes?: number
    readonly estimatedExpansionBytes?: number
  }

export interface WakeHeapStats {
  readonly heapUsed: number
  readonly heapSizeLimit: number
}

export interface WakeGuardSnapshot {
  readonly maxConcurrent: number
  readonly active: number
  readonly queued: number
  readonly activeIds: readonly string[]
  readonly queuedIds: readonly string[]
  readonly memoryBudgetMiB: number
  readonly maxLogMiB: number
  readonly overLimitPolicy: WakeOverLimitPolicy
  readonly excludedCount: number
  readonly rssMiB: number
  readonly swapMiB?: number
  readonly heapUsedMiB?: number
  readonly heapSizeLimitMiB?: number
  readonly queuedBlocked: readonly WakeSkippedRecord[]
  readonly recentBlocked: readonly WakeSkippedRecord[]
}

/** Error thrown when a queued wake is blocked by memory budget or admission upon dequeue. */
export class WakeBlockedError extends Error {
  readonly reason: WakeBlockReason
  readonly action: 'skip' | 'defer'

  constructor(reason: WakeBlockReason, action: 'skip' | 'defer', message: string) {
    super(message)
    this.name = 'WakeBlockedError'
    this.reason = reason
    this.action = action
  }
}

/** Recovery guidance shared by all route entrypoints. */
export function wakeRefusalText(reason: WakeBlockReason, detail: string): string {
  const retry = 'Then retry the route once the session is live.'
  if (reason === 'memory-budget') return `${detail}. Let host RSS fall below the budget (including process swap where available) before asking the owner to open the target from DSH Sessions. ${retry}`
  if (reason === 'heap-budget') return `${detail}. Wait for V8 heap usage to fall below the ceiling, or ask the owner to restart the host in a maintenance window to release heap memory. ${retry}`
  if (reason === 'log-too-large' || reason === 'heap-expansion') return `${detail}. Ask the owner to rotate the log or, if the host has enough memory for full replay, open the target from DSH Sessions. ${retry}`
  return `${detail}. Ask the owner to open the target from DSH Sessions. ${retry}`
}

/**
 * The short ids a session answers to in `wakeExcludeSessions` (#1410): the first 8 characters after `session-`, or of an
 * id without it such as a bare UUID, as the plugin shows a session (`id8`); with a separator among them there is none an
 * entry can name (#1552). An imported session (`import-<hex>`, with or without `session-`) answers to the first 8 hex
 * after `import-`, alone or as `import-<8hex>`. An entry matches one of these only when it is 8 hex or `import-<8hex>`,
 * compared without case.
 */
function wakeExcludeShortIds(sessionId: string): readonly string[] {
  const shown = shortSessionId(sessionId).toLowerCase()
  if (shown.startsWith('import-')) return [shown.slice('import-'.length), shown]
  return shown === '' ? [] : [shown]
}
const formatMiB = (bytes: number): string => `${(bytes / MIB).toFixed(1)} MiB`

/**
 * Whether `sessionId` matches the configured per-session wake exclude list: the exact full session ID, an 8-hex short ID
 * or `import-<8hex>`. The wake guard and the team's health (`isWakeExcludedSession` in config.ts) both answer from here,
 * so a member the health counts as excluded is not woken either (#1540).
 */
export function isSessionWakeExcluded(sessionId: string, excludeSessions: readonly string[] | undefined): boolean {
  if (excludeSessions === undefined || excludeSessions.length === 0) return false
  const shorts = wakeExcludeShortIds(sessionId)
  for (const raw of excludeSessions) {
    if (typeof raw !== 'string') continue
    const entry = raw.trim()
    if (entry === '') continue
    if (entry === sessionId) return true
    if ((SHORT_HEX_RE.test(entry) || IMPORT_HEX_RE.test(entry)) && shorts.includes(entry.toLowerCase())) return true
  }
  return false
}

/**
 * Evaluate whether `sessionId` may be woken on `path` given exclude list, RSS + V8 heap headroom
 * (including estimated log expansion), and log-size cap.
 */
export function checkWakeAdmission(input: {
  readonly sessionId: string
  readonly path: WakePath
  readonly config: WakeGuardConfig
  readonly logSizeBytes?: number
  readonly rssBytes: number
  readonly swapBytes?: number
  readonly heapUsedBytes?: number
  readonly heapSizeLimitBytes?: number
  readonly expansionFactor?: number
}): WakeAdmission {
  const { sessionId, path, config, logSizeBytes, rssBytes, heapUsedBytes, heapSizeLimitBytes, expansionFactor } = input
  if (isSessionWakeExcluded(sessionId, config.excludeSessions)) {
    return {
      allow: false,
      reason: 'excluded',
      action: 'skip',
      detail: `session "${sessionId}" is excluded from automatic/route wake by wakeExcludeSessions`,
    }
  }
  const budgetMiB = typeof config.memoryBudgetMiB === 'number' && Number.isFinite(config.memoryBudgetMiB) && config.memoryBudgetMiB > 0
    ? config.memoryBudgetMiB
    : 0
  const swapBytes = validSwapBytes(input.swapBytes)
  const footprint = rssBytes + (swapBytes ?? 0)
  if (budgetMiB > 0 && footprint >= budgetMiB * MIB) {
    return {
      allow: false,
      reason: 'memory-budget',
      action: 'defer',
      rssBytes,
      ...(swapBytes !== undefined ? { swapBytes } : {}),
      ...(logSizeBytes !== undefined ? { logSizeBytes } : {}),
      detail: `wake deferred: host ${swapBytes === undefined ? 'RSS' : 'RSS + swap'} (${formatMiB(footprint)}) reached wakeMemoryBudgetMiB (${String(budgetMiB)} MiB)`,
    }
  }
  let deferredOversized = false
  const maxLogMiB = typeof config.maxLogMiB === 'number' && Number.isFinite(config.maxLogMiB) && config.maxLogMiB > 0
    ? config.maxLogMiB
    : 0
  if (maxLogMiB > 0 && logSizeBytes !== undefined && logSizeBytes > maxLogMiB * MIB) {
    const policy = config.overLimitPolicy ?? 'skip'
    if (policy === 'queue') {
      return {
        allow: false,
        reason: 'log-too-large',
        action: 'defer',
        logSizeBytes,
        detail: `session "${sessionId}" exceeds wakeMaxLogMiB (${String(maxLogMiB)} MiB) with a ${formatMiB(logSizeBytes)} log`,
      }
    }
    if (policy === 'skip') {
      return {
        allow: false,
        reason: 'log-too-large',
        action: 'skip',
        logSizeBytes,
        detail: `session "${sessionId}" wake skipped: log size ${formatMiB(logSizeBytes)} exceeds wakeMaxLogMiB (${String(maxLogMiB)} MiB)`,
      }
    }
    if (path === 'boot') {
      return {
        allow: false,
        reason: 'log-too-large',
        action: 'defer',
        logSizeBytes,
        detail: `session "${sessionId}" boot wake deferred: log size ${formatMiB(logSizeBytes)} exceeds wakeMaxLogMiB (${String(maxLogMiB)} MiB)`,
      }
    }
    // Under defer, a large log may wake on demand or after reconcile cooldown,
    // but only after passing the heap checks below.
    deferredOversized = true
  }
  const hasHeapUsed = typeof heapUsedBytes === 'number' && Number.isFinite(heapUsedBytes) && heapUsedBytes >= 0
  if (budgetMiB > 0 && hasHeapUsed) {
    const estimatedExpansionBytes = estimateWakeHeapExpansionBytes(logSizeBytes, expansionFactor)
    const projectedHeapBytes = heapUsedBytes + estimatedExpansionBytes
    const validHeapLimit = typeof heapSizeLimitBytes === 'number' && Number.isFinite(heapSizeLimitBytes) && heapSizeLimitBytes > 0
      ? heapSizeLimitBytes
      : undefined
    const budgetBytes = budgetMiB * MIB
    const heapCeilingBytes = validHeapLimit === undefined ? undefined : Math.floor(validHeapLimit * WAKE_HEAP_HEADROOM_RATIO)
    const reachedHeapCeiling = (bytes: number) => heapCeilingBytes !== undefined && heapCeilingBytes > 0 && bytes >= heapCeilingBytes
    const currentPressure = heapUsedBytes >= budgetBytes || reachedHeapCeiling(heapUsedBytes)
    if (currentPressure || projectedHeapBytes >= budgetBytes || reachedHeapCeiling(projectedHeapBytes)) {
      const measuredBytes = currentPressure ? heapUsedBytes : projectedHeapBytes
      const ceiling = reachedHeapCeiling(measuredBytes)
        ? `${Math.round(WAKE_HEAP_HEADROOM_RATIO * 100)}% of V8 heap_size_limit (${formatMiB(validHeapLimit!)}; wakeMemoryBudgetMiB=${budgetMiB} MiB)`
        : `wakeMemoryBudgetMiB (${budgetMiB} MiB)`
      const measured = currentPressure
        ? `V8 heap usage (${formatMiB(heapUsedBytes)})`
        : `projected V8 heap (${formatMiB(heapUsedBytes)} used + ${formatMiB(estimatedExpansionBytes)} est. wake expansion = ${formatMiB(projectedHeapBytes)})`
      return {
        allow: false,
        reason: currentPressure ? 'heap-budget' : 'heap-expansion',
        action: !currentPressure && (config.overLimitPolicy ?? 'skip') === 'skip' ? 'skip' : 'defer',
        rssBytes,
        heapUsedBytes,
        ...(validHeapLimit !== undefined ? { heapSizeLimitBytes: validHeapLimit } : {}),
        estimatedExpansionBytes,
        ...(logSizeBytes !== undefined ? { logSizeBytes } : {}),
        detail: `wake refused: ${measured} reached ${ceiling}`,
      }
    }
  }
  return { allow: true, ...(deferredOversized ? { deferredOversized: true } : {}), ...(logSizeBytes !== undefined ? { logSizeBytes } : {}) }
}

interface QueuedWake<T> {
  readonly id: string
  path: WakePath
  priority: WakePriority
  blocked?: WakeSkippedRecord
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

/**
 * #1488: the slot held across an idle unload. A wake that joins it counts itself in `waiters`;
 * that count is the only thing that decides whether the held runtime is resumed after the release.
 */
interface HeldSlot<T> {
  waiters: number
  gate: Promise<boolean>
  settle: (released: boolean) => void
  tracked: Promise<T | undefined>
}

/**
 * Global single-flight wake coordinator enforcing an optional concurrency cap (`0` = unlimited;
 * `>= 1` caps concurrent materializations), foreground-over-background ordering, and pre-launch memory-budget
 * admission re-checks (holding queued requests until RSS recovers instead of dropping them).
 */
export class WakeCoordinator<T> {
  private readonly inFlight = new Map<string, Promise<T>>()
  private readonly held = new Map<string, HeldSlot<T>>()
  private readonly active = new Set<string>()
  private readonly queue: QueuedWake<T>[] = []
  private readonly recentBlocked: WakeSkippedRecord[] = []
  private budgetRetryTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(private readonly deps: {
    readonly config: () => WakeGuardConfig
    readonly readRssBytes: () => number
    readonly readSwapBytes?: () => number | undefined
    readonly readHeapStats?: () => WakeHeapStats
    readonly readLogSizeBytes: (id: string) => number | undefined
    readonly startMaterialize: (id: string) => Promise<T> | undefined
    readonly canStartQueued?: (id: string, path: WakePath) => boolean
    readonly now?: () => number
    readonly memoryRetryMs?: number
  }) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private configuredMaxConcurrent(): number {
    const raw = this.deps.config().maxConcurrent
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 0
  }

  private concurrencyLimit(): number {
    const cap = this.configuredMaxConcurrent()
    return cap === 0 ? Number.POSITIVE_INFINITY : cap
  }

  private armBudgetRetry(): void {
    if (this.disposed || this.budgetRetryTimer !== undefined) return
    const delayMs = typeof this.deps.memoryRetryMs === 'number' && Number.isFinite(this.deps.memoryRetryMs) && this.deps.memoryRetryMs > 0
      ? Math.floor(this.deps.memoryRetryMs)
      : DEFAULT_MEMORY_RETRY_MS
    this.budgetRetryTimer = setTimeout(() => {
      this.budgetRetryTimer = undefined
      this.pump()
    }, delayMs)
    this.budgetRetryTimer.unref?.()
  }

  private clearBudgetRetry(): void {
    if (this.budgetRetryTimer !== undefined) {
      clearTimeout(this.budgetRetryTimer)
      this.budgetRetryTimer = undefined
    }
  }

  /** Re-check memory budget / concurrency and resume any held queued wakes. */
  poke(): void {
    this.pump()
  }

  hasInFlight(id: string): boolean {
    return this.inFlight.has(id)
  }

  /**
   * #1512: why a queued wake for `id` that something asked for is held: its own recorded hold, or, under `skip` and
   * `defer`, the host-wide memory hold of a wake ahead of it, where the drain stops. Undefined when none is held, and for
   * one the host queued by itself (at its start, or to reconcile): nothing waits for that.
   */
  heldReason(id: string): WakeBlockReason | undefined {
    const legacy = this.deps.config().overLimitPolicy !== 'queue'
    let ahead: WakeBlockReason | undefined
    for (const entry of this.queue) {
      if (entry.id === id) return entry.priority === 'foreground' ? entry.blocked?.reason ?? ahead : undefined
      if (legacy && entry.blocked !== undefined && isGlobalWakeBudgetBlock(entry.blocked.reason)) ahead ??= entry.blocked.reason
    }
    return undefined
  }

  /**
   * #1488: run `release` while every wake for `id` waits on it. The host keeps answering
   * `agents.get(id)` with the disposing agent until teardown ends and drops its inbox, so a wake
   * that resolved meanwhile would take the turn down with it. Same-id wakes share this flight
   * instead of starting their own `startMaterialize`.
   *
   * `after` — the resume — runs **only when at least one wake actually waited** on this hold: a
   * waiter needs a live runtime, so it is resumed for its sake. With nobody waiting the runtime stays
   * released. Resuming unconditionally would reload the whole history right after the unload, give
   * the memory back, and append a session event that restarts the idle clock — the unload would
   * achieve nothing. Returns whether anyone waited. Same-id work already in flight is refused: the
   * caller must have checked `hasInFlight(id)` first.
   */
  async holdDuring(id: string, release: () => Promise<boolean>, after: (released: boolean) => Promise<T>): Promise<boolean> {
    if (this.inFlight.has(id)) throw new Error(`wake for ${id} already in flight`)
    if (this.disposed) throw new Error('wake coordinator disposed')
    // The hold record: `enqueue` joining this id finds it and counts itself as a waiter, and that
    // is the only thing that decides whether a resume happens — no promise-timing race.
    const hold: HeldSlot<T> = { waiters: 0, settle: () => {}, gate: undefined!, tracked: undefined! }
    hold.gate = new Promise<boolean>((resolve) => { hold.settle = resolve })
    const flight = hold.gate.then((released) => {
      if (hold.waiters === 0) {
        // Nobody waited, so nothing is resumed: give the slot up now. A wake that comes from here on
        // starts its own flight instead of joining one that resolves to no runtime.
        if (this.held.get(id) === hold) this.held.delete(id)
        if (this.inFlight.get(id) === tracked) this.inFlight.delete(id)
        return undefined
      }
      return after(released)
    })
    const tracked: Promise<T | undefined> = flight.finally(() => {
      if (this.held.get(id) === hold) this.held.delete(id)
      if (this.inFlight.get(id) === tracked) this.inFlight.delete(id)
      this.pump()
    })
    hold.tracked = tracked
    this.held.set(id, hold)
    this.inFlight.set(id, tracked as Promise<T>)
    try {
      hold.settle(await release())
    } catch (error) {
      // Nothing was released: the runtime is as it was, so waiters take it as it is.
      hold.settle(false)
      await tracked.catch(() => {})
      throw error
    }
    await tracked
    return hold.waiters > 0
  }

  recordBlocked(id: string, path: WakePath, admission: Extract<WakeAdmission, { allow: false }>): WakeSkippedRecord {
    const record: WakeSkippedRecord = {
      id,
      path,
      reason: admission.reason,
      action: admission.action,
      detail: admission.detail,
      at: this.now(),
      ...(admission.logSizeBytes !== undefined ? { logSizeBytes: admission.logSizeBytes } : {}),
      ...(admission.rssBytes !== undefined ? { rssBytes: admission.rssBytes } : {}),
      ...(admission.swapBytes !== undefined ? { swapBytes: admission.swapBytes } : {}),
      ...(admission.heapUsedBytes !== undefined ? { heapUsedBytes: admission.heapUsedBytes } : {}),
      ...(admission.heapSizeLimitBytes !== undefined ? { heapSizeLimitBytes: admission.heapSizeLimitBytes } : {}),
      ...(admission.estimatedExpansionBytes !== undefined ? { estimatedExpansionBytes: admission.estimatedExpansionBytes } : {}),
    }
    this.recentBlocked.push(record)
    if (this.recentBlocked.length > BLOCKED_HISTORY_CAP) {
      this.recentBlocked.splice(0, this.recentBlocked.length - BLOCKED_HISTORY_CAP)
    }
    return record
  }

  /**
   * #1488: the refusal a wake on `path` meets whatever the host's memory does: the session is in
   * `wakeExcludeSessions`, or its log is over `wakeMaxLogMiB` under a policy that refuses that path.
   * Memory and heap refusals pass as memory frees up, so no memory reading goes in: the exclusion and
   * the log size decide alone, with the log's own replay estimate on an empty heap (#1525): no memory freed later lets
   * a session wake whose log alone reaches the wake budget.
   */
  lastingRefusal(id: string, path: WakePath): Extract<WakeAdmission, { allow: false }> | undefined {
    const config = this.deps.config()
    const maxLogMiB = typeof config.maxLogMiB === 'number' && Number.isFinite(config.maxLogMiB) && config.maxLogMiB > 0
      ? config.maxLogMiB
      : 0
    const budgetMiB = typeof config.memoryBudgetMiB === 'number' && Number.isFinite(config.memoryBudgetMiB) && config.memoryBudgetMiB > 0
      ? config.memoryBudgetMiB
      : 0
    const heapStats = budgetMiB > 0 ? this.deps.readHeapStats?.() : undefined
    const admission = checkWakeAdmission({
      sessionId: id,
      path,
      config,
      ...(maxLogMiB > 0 || heapStats !== undefined ? { logSizeBytes: this.deps.readLogSizeBytes(id) } : {}),
      rssBytes: 0,
      ...(heapStats !== undefined ? { heapUsedBytes: 0, heapSizeLimitBytes: heapStats.heapSizeLimit } : {}),
    })
    return admission.allow ? undefined : admission
  }

  check(id: string, path: WakePath): WakeAdmission {
    const config = this.deps.config()
    if (isSessionWakeExcluded(id, config.excludeSessions)) {
      return checkWakeAdmission({ sessionId: id, path, config, rssBytes: 0 })
    }
    const budgetMiB = typeof config.memoryBudgetMiB === 'number' && Number.isFinite(config.memoryBudgetMiB) && config.memoryBudgetMiB > 0
      ? config.memoryBudgetMiB
      : 0
    const rssBytes = budgetMiB > 0 ? this.deps.readRssBytes() : 0
    const swapBytes = budgetMiB > 0 ? validSwapBytes(this.deps.readSwapBytes?.()) : undefined
    if (budgetMiB > 0 && rssBytes + (swapBytes ?? 0) >= budgetMiB * MIB) {
      return checkWakeAdmission({ sessionId: id, path, config, rssBytes, ...(swapBytes !== undefined ? { swapBytes } : {}) })
    }
    const heapStats = budgetMiB > 0 ? this.deps.readHeapStats?.() : undefined
    const maxLogMiB = typeof config.maxLogMiB === 'number' && Number.isFinite(config.maxLogMiB) && config.maxLogMiB > 0
      ? config.maxLogMiB
      : 0
    const needLogSize = maxLogMiB > 0 || (budgetMiB > 0 && heapStats !== undefined)
    return checkWakeAdmission({
      sessionId: id,
      path,
      config,
      ...(needLogSize ? { logSizeBytes: this.deps.readLogSizeBytes(id) } : {}),
      rssBytes,
      ...(swapBytes !== undefined ? { swapBytes } : {}),
      ...(heapStats !== undefined ? { heapUsedBytes: heapStats.heapUsed, heapSizeLimitBytes: heapStats.heapSizeLimit } : {}),
    })
  }

  /**
   * Enqueue a session wake. Same-id callers share the single in-flight promise (promoting a queued background
   * entry to foreground when a route arrives for it). Returns `undefined` only when no wake face is composed
   * and an immediate launch attempt finds no materializer.
   */
  enqueue(id: string, path: WakePath, priority: WakePriority): Promise<T> | undefined {
    const existing = this.inFlight.get(id)
    if (existing !== undefined) {
      // #1488: joining a slot held across an idle unload is what a waiter is. The runtime is
      // resumed for it once the release settles.
      const hold = this.held.get(id)
      if (hold !== undefined) hold.waiters += 1
      if (priority === 'foreground') {
        const idx = this.queue.findIndex(item => item.id === id)
        if (idx >= 0 && this.queue[idx]!.priority !== 'foreground') {
          const [entry] = this.queue.splice(idx, 1)
          entry!.priority = 'foreground'
          if (this.deps.config().overLimitPolicy === 'queue') entry!.path = path
          const insertAt = this.queue.findIndex(item => item.priority !== 'foreground')
          if (insertAt < 0) this.queue.push(entry!)
          else this.queue.splice(insertAt, 0, entry!)
        }
      }
      return existing
    }
    if (this.disposed) return Promise.reject(new Error('wake coordinator disposed'))

    // Fast path: when a concurrency slot is immediately free, invoke startMaterialize synchronously so callers
    // observing `undefined` (no wake face composed) preserve exact synchronous no-face semantics.
    if (this.active.size < this.concurrencyLimit() && this.queue.length === 0) {
      const admission = this.check(id, path)
      if (admission.allow) {
        const started = this.deps.startMaterialize(id)
        if (started === undefined) return undefined
        this.active.add(id)
        const flight = started.finally(() => {
          this.active.delete(id)
          if (this.inFlight.get(id) === flight) this.inFlight.delete(id)
          this.pump()
        })
        this.inFlight.set(id, flight)
        return flight
      }
      if (!this.hold(path, admission)) {
        this.recordBlocked(id, path, admission)
        return Promise.reject(new WakeBlockedError(admission.reason, admission.action, admission.detail))
      }
    }

    let resolveWake!: (value: T) => void
    let rejectWake!: (error: unknown) => void
    const promise = new Promise<T>((resolve, reject) => {
      resolveWake = resolve
      rejectWake = reject
    })
    const entry: QueuedWake<T> = { id, path, priority, resolve: resolveWake, reject: rejectWake }
    if (priority === 'foreground') {
      const insertAt = this.queue.findIndex(item => item.priority !== 'foreground')
      if (insertAt < 0) this.queue.push(entry)
      else this.queue.splice(insertAt, 0, entry)
    } else {
      this.queue.push(entry)
    }
    const tracked = promise.finally(() => {
      if (this.inFlight.get(id) === tracked) this.inFlight.delete(id)
    })
    this.inFlight.set(id, tracked)
    this.pump()
    return tracked
  }

  private hold(path: WakePath, admission: Extract<WakeAdmission, { allow: false }>): boolean {
    return path !== 'route' && canQueueBlockedWake(admission) && this.deps.config().overLimitPolicy === 'queue'
  }

  private pump(): void {
    if (this.disposed) return
    let index = 0
    while (this.active.size < this.concurrencyLimit() && index < this.queue.length) {
      const entry = this.queue[index]!
      if (this.deps.canStartQueued?.(entry.id, entry.path) === false) {
        this.queue.splice(index, 1)
        entry.reject(new Error('session no longer eligible for queued wake'))
        continue
      }
      const admission = this.check(entry.id, entry.path)
      if (!admission.allow) {
        const legacyBudgetHold = isGlobalWakeBudgetBlock(admission.reason) && this.deps.config().overLimitPolicy !== 'queue'
        if (this.hold(entry.path, admission) || legacyBudgetHold) {
          if (entry.blocked?.reason !== admission.reason || entry.blocked.path !== entry.path) {
            entry.blocked = this.recordBlocked(entry.id, entry.path, admission)
          }
          this.armBudgetRetry()
          if (legacyBudgetHold) return
          index += 1
          continue
        }
        this.queue.splice(index, 1)
        this.recordBlocked(entry.id, entry.path, admission)
        entry.reject(new WakeBlockedError(admission.reason, admission.action, admission.detail))
        continue
      }
      this.queue.splice(index, 1)
      const started = this.deps.startMaterialize(entry.id)
      if (started === undefined) {
        entry.reject(new Error('materializer-unavailable'))
        continue
      }
      this.active.add(entry.id)
      void started.then(entry.resolve, entry.reject).finally(() => {
        this.active.delete(entry.id)
        this.pump()
      })
    }
    if (this.queue.length === 0) this.clearBudgetRetry()
  }


  dispose(): void {
    this.disposed = true
    this.clearBudgetRetry()
    while (this.queue.length > 0) {
      const item = this.queue.shift()!
      item.reject(new Error('wake coordinator disposed'))
    }
  }

  snapshot(): WakeGuardSnapshot {
    const cfg = this.deps.config()
    const rssBytes = this.deps.readRssBytes()
    const swapBytes = validSwapBytes(this.deps.readSwapBytes?.())
    const heapStats = this.deps.readHeapStats?.()
    return {
      maxConcurrent: this.configuredMaxConcurrent(),
      active: this.active.size,
      queued: this.queue.length,
      activeIds: [...this.active],
      queuedIds: this.queue.map(q => q.id),
      memoryBudgetMiB: typeof cfg.memoryBudgetMiB === 'number' && Number.isFinite(cfg.memoryBudgetMiB) && cfg.memoryBudgetMiB > 0 ? cfg.memoryBudgetMiB : 0,
      maxLogMiB: typeof cfg.maxLogMiB === 'number' && Number.isFinite(cfg.maxLogMiB) && cfg.maxLogMiB > 0 ? cfg.maxLogMiB : 0,
      overLimitPolicy: cfg.overLimitPolicy ?? 'skip',
      excludedCount: Array.isArray(cfg.excludeSessions) ? cfg.excludeSessions.filter(s => typeof s === 'string' && s.trim() !== '').length : 0,
      rssMiB: Math.round((rssBytes / MIB) * 10) / 10,
      ...(swapBytes !== undefined ? { swapMiB: Math.round((swapBytes / MIB) * 10) / 10 } : {}),
      ...(heapStats !== undefined ? {
        heapUsedMiB: Math.round((heapStats.heapUsed / MIB) * 10) / 10,
        heapSizeLimitMiB: Math.round((heapStats.heapSizeLimit / MIB) * 10) / 10,
      } : {}),
      queuedBlocked: this.queue.flatMap(entry => entry.blocked === undefined ? [] : [entry.blocked]),
      recentBlocked: [...this.recentBlocked],
    }
  }
}
