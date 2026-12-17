/**
 * #990: wake admission guards, global concurrency serialization, and RSS memory budget
 * across `wakeJoinedOnBoot`, `wakeReconcile`, and on-demand route wakes (`wakeColdTeam`).
 *
 * Plugin defaults live in config.ts. Zero disables the corresponding numeric guard.
 * @module @nelsonlongxiang/dsh-open-a2a-net/wake-guard
 */

const MIB = 1024 * 1024
const SHORT_HEX_RE = /^[0-9a-f]{8}$/i
const BLOCKED_HISTORY_CAP = 64
const DEFAULT_MEMORY_RETRY_MS = 5_000

export type WakePath = 'boot' | 'reconcile' | 'route'
export type WakeBlockReason = 'excluded' | 'log-too-large' | 'memory-budget'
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
  if (reason === 'memory-budget') return `${detail}. Let host RSS fall below the budget before asking the owner to open the target from DSH Sessions. ${retry}`
  if (reason === 'log-too-large') return `${detail}. Ask the owner to rotate the log or, if the host has enough memory for full replay, open the target from DSH Sessions. ${retry}`
  return `${detail}. Ask the owner to open the target from DSH Sessions. ${retry}`
}

const shortId = (sessionId: string): string => sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase()
const formatMiB = (bytes: number): string => `${(bytes / MIB).toFixed(1)} MiB`

/**
 * Whether `sessionId` matches the configured per-session wake exclude list.
 * Accepts either the exact full session ID or an exact 8-hex short ID prefix (`id8`).
 */
export function isSessionWakeExcluded(sessionId: string, excludeSessions: readonly string[] | undefined): boolean {
  if (excludeSessions === undefined || excludeSessions.length === 0) return false
  const short = shortId(sessionId)
  for (const raw of excludeSessions) {
    if (typeof raw !== 'string') continue
    const entry = raw.trim()
    if (entry === '') continue
    if (entry === sessionId) return true
    if (SHORT_HEX_RE.test(entry) && short === entry.toLowerCase()) return true
  }
  return false
}

/**
 * Evaluate whether `sessionId` may be woken on `path` given exclude list, RSS memory budget, and log-size cap.
 */
export function checkWakeAdmission(input: {
  readonly sessionId: string
  readonly path: WakePath
  readonly config: WakeGuardConfig
  readonly logSizeBytes?: number
  readonly rssBytes: number
}): WakeAdmission {
  const { sessionId, path, config, logSizeBytes, rssBytes } = input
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
  if (budgetMiB > 0 && rssBytes >= budgetMiB * MIB) {
    return {
      allow: false,
      reason: 'memory-budget',
      action: 'defer',
      rssBytes,
      detail: `wake deferred: host RSS (${formatMiB(rssBytes)}) reached wakeMemoryBudgetMiB (${String(budgetMiB)} MiB)`,
    }
  }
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
    // Under `defer`, reconcile deprioritizes oversized sessions behind normal ones, and on-demand routes may wake
    // them (serialized through concurrency=1) once RSS passed the budget check above.
    return { allow: true, deferredOversized: true, logSizeBytes }
  }
  return { allow: true, ...(logSizeBytes !== undefined ? { logSizeBytes } : {}) }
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
 * Global single-flight wake coordinator enforcing an optional concurrency cap (`0` = unlimited;
 * `>= 1` caps concurrent materializations), foreground-over-background ordering, and pre-launch memory-budget
 * admission re-checks (holding queued requests until RSS recovers instead of dropping them).
 */
export class WakeCoordinator<T> {
  private readonly inFlight = new Map<string, Promise<T>>()
  private readonly active = new Set<string>()
  private readonly queue: QueuedWake<T>[] = []
  private readonly recentBlocked: WakeSkippedRecord[] = []
  private budgetRetryTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(private readonly deps: {
    readonly config: () => WakeGuardConfig
    readonly readRssBytes: () => number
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
    }
    this.recentBlocked.push(record)
    if (this.recentBlocked.length > BLOCKED_HISTORY_CAP) {
      this.recentBlocked.splice(0, this.recentBlocked.length - BLOCKED_HISTORY_CAP)
    }
    return record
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
    if (budgetMiB > 0 && rssBytes >= budgetMiB * MIB) {
      return checkWakeAdmission({ sessionId: id, path, config, rssBytes })
    }
    const maxLogMiB = typeof config.maxLogMiB === 'number' && Number.isFinite(config.maxLogMiB) && config.maxLogMiB > 0
      ? config.maxLogMiB
      : 0
    return checkWakeAdmission({
      sessionId: id,
      path,
      config,
      ...(maxLogMiB > 0 ? { logSizeBytes: this.deps.readLogSizeBytes(id) } : {}),
      rssBytes,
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
    return path !== 'route' && admission.action === 'defer' && this.deps.config().overLimitPolicy === 'queue'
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
        const legacyBudgetHold = admission.reason === 'memory-budget' && this.deps.config().overLimitPolicy !== 'queue'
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
      queuedBlocked: this.queue.flatMap(entry => entry.blocked === undefined ? [] : [entry.blocked]),
      recentBlocked: [...this.recentBlocked],
    }
  }
}
