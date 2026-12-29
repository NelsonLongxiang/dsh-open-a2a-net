/**
 * #990: what the load of a session must pass. A session is loaded only for something that came for it; that is refused when
 * the session is in the exclude list or memory is short, and one is loaded at a time (`wakeMaxConcurrent`).
 *
 * Plugin defaults live in config.ts. Zero disables the corresponding numeric guard.
 * @module @nelsonlongxiang/dsh-open-a2a-net/wake-guard
 */

import { readFileSync } from 'node:fs'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { shortSessionId } from './session-short-id.ts'

const MIB = 1024 * 1024
const SHORT_HEX_RE = /^[0-9a-f]{8}$/i
const IMPORT_HEX_RE = /^import-[0-9a-f]{8}$/i
const BLOCKED_HISTORY_CAP = 64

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
/**
 * How many times its size on disk a log takes in V8's heap once its session is loaded. The log is compressed: talk takes about
 * 5 times its size, browser pages took 19 times on a host in use (178 MiB on disk, 3.3 GiB loaded). The guard counts with the most,
 * and, before it refuses a session for that, with what was counted over the log itself (`countLogHeapBytes`).
 */
export const WAKE_LOG_EXPANSION_FACTOR = 20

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
export function estimateWakeHeapExpansionBytes(logSizeBytes: number | undefined): number {
  if (typeof logSizeBytes !== 'number' || !Number.isFinite(logSizeBytes) || logSizeBytes <= 0) return 0
  return Math.round(logSizeBytes * WAKE_LOG_EXPANSION_FACTOR)
}

/** Outcome of a forced V8 garbage collection pass. */
export type GarbageCollectionResult =
  | { readonly ok: true; readonly beforeBytes: number; readonly afterBytes: number; readonly durationMs: number }
  | { readonly ok: false; readonly beforeBytes: number; readonly durationMs: number; readonly error: string }

/**
 * Has V8 give back at once what nobody holds any more: a host with little to do would keep it until it needs much. Everything
 * stands still while V8 goes over what stays, up to half a second for each GiB of it. (The inspector's own request for this is
 * no way: it collects later, not at all once its session is closed, and closing that from its answer hangs the process.)
 */
export function collectGarbage(): GarbageCollectionResult {
  const beforeBytes = process.memoryUsage().heapUsed
  const started = Date.now()
  try {
    // A host started with `--expose-gc` has it.
    let gc = (globalThis as { gc?: () => void }).gc
    if (gc === undefined) {
      // V8 shows it to contexts made while this is set, so only to the one made here.
      setFlagsFromString('--expose-gc')
      try { gc = runInNewContext('gc') as () => void } finally { setFlagsFromString('--no-expose-gc') }
    }
    if (typeof gc !== 'function') {
      return { ok: false, beforeBytes, durationMs: Date.now() - started, error: 'gc is unavailable' }
    }
    gc()
    return { ok: true, beforeBytes, afterBytes: process.memoryUsage().heapUsed, durationMs: Date.now() - started }
  } catch (error) {
    return { ok: false, beforeBytes, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) }
  }
}

export type WakeBlockReason = 'excluded' | 'memory-budget' | 'heap-budget' | 'heap-expansion'

export interface WakeGuardConfig {
  readonly excludeSessions?: readonly string[]
  readonly maxConcurrent?: number
  readonly memoryBudgetMiB?: number
}

export interface WakeSkippedRecord {
  readonly id: string
  readonly reason: WakeBlockReason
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
  | { readonly allow: true }
  | {
    readonly allow: false
    readonly reason: WakeBlockReason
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
  readonly excludedCount: number
  readonly rssMiB: number
  readonly swapMiB?: number
  readonly heapUsedMiB?: number
  readonly heapSizeLimitMiB?: number
  readonly recentBlocked: readonly WakeSkippedRecord[]
}

/** Why a session was not loaded: what `checkWakeAdmission` said. */
export class WakeBlockedError extends Error {
  readonly reason: WakeBlockReason

  constructor(reason: WakeBlockReason, message: string) {
    super(message)
    this.name = 'WakeBlockedError'
    this.reason = reason
  }
}

/**
 * Why a session that sleeps could not be loaded for what was to be said to it: there is too little memory for it now, this host
 * is set never to, it is not there yet, its last reset left it so that nothing is said to it, or loading it failed.
 */
export interface NotWoken { readonly why: 'memory' | 'excluded' | 'loading' | 'reset' | 'failed'; readonly error: string }

/** That of a wake the guard refused. */
export const refusedWake = (reason: WakeBlockReason, detail: string): NotWoken => ({ why: reason === 'excluded' ? 'excluded' : 'memory', error: detail })

/** Recovery guidance shared by all route entrypoints. */
export function wakeRefusalText(reason: WakeBlockReason, detail: string): string {
  const retry = 'Then retry the route once the session is live.'
  if (reason === 'memory-budget') return `${detail}. Let host RSS fall below the budget (including process swap where available) before asking the owner to open the target from DSH Sessions. ${retry}`
  if (reason === 'heap-budget') return `${detail}. Wait for V8 heap usage to fall below the ceiling, or ask the owner to restart the host in a maintenance window to release heap memory. ${retry}`
  if (reason === 'heap-expansion') return `${detail}. Wait until sessions at work on the host have gone to sleep, then retry the route; when this log alone is over the limit, ask the owner for a higher wakeMemoryBudgetMiB or a larger heap for the host.`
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

/** Whether `sessionId` may be loaded, given the exclude list and the headroom of RSS and V8's heap (with its log's estimated expansion). */
export function checkWakeAdmission(input: {
  readonly sessionId: string
  readonly config: WakeGuardConfig
  readonly logSizeBytes?: number
  readonly rssBytes: number
  readonly swapBytes?: number
  readonly heapUsedBytes?: number
  readonly heapSizeLimitBytes?: number
  /** What was counted over the log; without it, the most a log of its size may take. */
  readonly expansionBytes?: number
}): WakeAdmission {
  const { sessionId, config, logSizeBytes, rssBytes, heapUsedBytes, heapSizeLimitBytes, expansionBytes } = input
  if (isSessionWakeExcluded(sessionId, config.excludeSessions)) {
    return {
      allow: false,
      reason: 'excluded',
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
      rssBytes,
      ...(swapBytes !== undefined ? { swapBytes } : {}),
      ...(logSizeBytes !== undefined ? { logSizeBytes } : {}),
      detail: `wake refused: host ${swapBytes === undefined ? 'RSS' : 'RSS + swap'} (${formatMiB(footprint)}) reached wakeMemoryBudgetMiB (${String(budgetMiB)} MiB)`,
    }
  }
  const hasHeapUsed = typeof heapUsedBytes === 'number' && Number.isFinite(heapUsedBytes) && heapUsedBytes >= 0
  if (budgetMiB > 0 && hasHeapUsed) {
    const estimatedExpansionBytes = expansionBytes ?? estimateWakeHeapExpansionBytes(logSizeBytes)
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
        rssBytes,
        heapUsedBytes,
        ...(validHeapLimit !== undefined ? { heapSizeLimitBytes: validHeapLimit } : {}),
        estimatedExpansionBytes,
        ...(logSizeBytes !== undefined ? { logSizeBytes } : {}),
        detail: `wake refused: ${measured} reached ${ceiling}`,
      }
    }
  }
  return { allow: true }
}

interface QueuedWake<T> {
  readonly id: string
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
 * Loads sessions: one flight per session, at most `maxConcurrent` at a time (`0` = unlimited), the others in the order they
 * came. Each is checked again when its turn comes.
 */
export class WakeCoordinator<T> {
  private readonly inFlight = new Map<string, Promise<T>>()
  private readonly held = new Map<string, HeldSlot<T>>()
  private readonly active = new Set<string>()
  private readonly queue: QueuedWake<T>[] = []
  private readonly recentBlocked: WakeSkippedRecord[] = []
  /** Its plugin was unloaded or started anew. */
  disposed = false

  constructor(private readonly deps: {
    readonly config: () => WakeGuardConfig
    readonly readRssBytes: () => number
    readonly readSwapBytes?: () => number | undefined
    readonly readHeapStats?: () => WakeHeapStats
    readonly readLogSizeBytes: (id: string) => number | undefined
    /** What was counted over its log, when it has been. */
    readonly readLogHeapBytes?: (id: string) => number | undefined
    readonly startMaterialize: (id: string) => Promise<T> | undefined
    readonly canStartQueued?: (id: string) => boolean
    /** Gives back the memory of sessions that are not loaded when it is likely to be this share of the heap, and says how much that was. */
    readonly giveBack?: (share: number) => number
    readonly now?: () => number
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

  hasInFlight(id: string): boolean {
    return this.inFlight.has(id)
  }

  /** The host loads it by itself while its wake waits in line: whoever asked has it now, and it takes no more memory. Returns that wake. */
  arrived(id: string, runtime: T): Promise<T> | undefined {
    const at = this.queue.findIndex(wake => wake.id === id)
    if (at < 0 || this.deps.canStartQueued?.(id) === false) return undefined
    this.queue.splice(at, 1)[0]!.resolve(runtime)
    return this.inFlight.get(id)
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

  recordBlocked(id: string, admission: Extract<WakeAdmission, { allow: false }>): WakeSkippedRecord {
    const record: WakeSkippedRecord = {
      id,
      reason: admission.reason,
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
   * #1488: the refusal the session meets whatever the host's memory does: it is in `wakeExcludeSessions`, or its log alone
   * would fill the wake budget. Memory and heap refusals pass as memory frees up, so no memory reading goes in: the exclusion
   * and the log's own replay estimate on an empty heap (#1525) decide.
   */
  lastingRefusal(id: string): Extract<WakeAdmission, { allow: false }> | undefined {
    const config = this.deps.config()
    const heapStats = this.budgeted(config) ? this.deps.readHeapStats?.() : undefined
    const admission = this.admit({
      sessionId: id,
      config,
      rssBytes: 0,
      ...(heapStats !== undefined ? { logSizeBytes: this.deps.readLogSizeBytes(id), heapUsedBytes: 0, heapSizeLimitBytes: heapStats.heapSizeLimit } : {}),
    })
    return admission.allow ? undefined : admission
  }

  /** The size of a log says the most it may take. When that does not fit, what was counted over it decides. */
  private admit(input: Parameters<typeof checkWakeAdmission>[0]): WakeAdmission {
    const admission = checkWakeAdmission(input)
    const expansionBytes = admission.allow ? undefined : this.deps.readLogHeapBytes?.(input.sessionId)
    return expansionBytes === undefined ? admission : checkWakeAdmission({ ...input, expansionBytes })
  }

  private budgeted(config: WakeGuardConfig): boolean {
    return typeof config.memoryBudgetMiB === 'number' && Number.isFinite(config.memoryBudgetMiB) && config.memoryBudgetMiB > 0
  }

  /** What the process will shrink to: for some seconds it still holds what V8 gave back, and that is used again before it grows. */
  private shrinking = { to: 0, until: 0 }

  private readRss(): number {
    const rss = this.deps.readRssBytes()
    return this.now() < this.shrinking.until ? Math.min(rss, this.shrinking.to) : rss
  }

  /** Has what is not in use given back when it is likely to be this share of the heap. */
  giveBack(share: number): void {
    const rss = this.readRss(), freed = this.deps.giveBack?.(share) ?? 0
    if (freed > 0) this.shrinking = { to: rss - freed, until: this.now() + 10_000 }
  }

  /** Whether the session may be loaded now. Before one is refused for want of memory, what is not in use is given back. */
  check(id: string): WakeAdmission {
    const admission = this.judge(id)
    if (admission.allow || admission.reason === 'excluded') return admission
    this.giveBack(0.1)
    return this.judge(id)
  }

  private judge(id: string): WakeAdmission {
    const config = this.deps.config()
    if (!this.budgeted(config) || isSessionWakeExcluded(id, config.excludeSessions)) return checkWakeAdmission({ sessionId: id, config, rssBytes: 0 })
    const rssBytes = this.readRss()
    const swapBytes = validSwapBytes(this.deps.readSwapBytes?.())
    const heapStats = this.deps.readHeapStats?.()
    return this.admit({
      sessionId: id,
      config,
      rssBytes,
      ...(swapBytes !== undefined ? { swapBytes } : {}),
      ...(heapStats !== undefined ? { logSizeBytes: this.deps.readLogSizeBytes(id), heapUsedBytes: heapStats.heapUsed, heapSizeLimitBytes: heapStats.heapSizeLimit } : {}),
    })
  }

  /** Load a session; whoever asks for the same one shares the flight. `undefined` only when the host has no way to load one. */
  enqueue(id: string): Promise<T> | undefined {
    const existing = this.inFlight.get(id)
    if (existing !== undefined) {
      // #1488: joining a slot held across an idle unload is what a waiter is. The runtime is
      // resumed for it once the release settles.
      const hold = this.held.get(id)
      if (hold !== undefined) hold.waiters += 1
      return existing
    }
    if (this.disposed) return Promise.reject(new Error('wake coordinator disposed'))

    // Fast path: when a concurrency slot is immediately free, invoke startMaterialize synchronously so callers
    // observing `undefined` (no wake face composed) preserve exact synchronous no-face semantics.
    if (this.active.size < this.concurrencyLimit() && this.queue.length === 0) {
      const admission = this.check(id)
      if (!admission.allow) {
        this.recordBlocked(id, admission)
        return Promise.reject(new WakeBlockedError(admission.reason, admission.detail))
      }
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

    const queued = new Promise<T>((resolve, reject) => { this.queue.push({ id, resolve, reject }) })
    const tracked = queued.finally(() => {
      if (this.inFlight.get(id) === tracked) this.inFlight.delete(id)
    })
    this.inFlight.set(id, tracked)
    this.pump()
    return tracked
  }

  private pump(): void {
    while (!this.disposed && this.active.size < this.concurrencyLimit() && this.queue.length > 0) {
      const { id, resolve, reject } = this.queue.shift()!
      if (this.deps.canStartQueued?.(id) === false) {
        reject(new Error('session no longer eligible for queued wake'))
        continue
      }
      const admission = this.check(id)
      if (!admission.allow) {
        this.recordBlocked(id, admission)
        reject(new WakeBlockedError(admission.reason, admission.detail))
        continue
      }
      const started = this.deps.startMaterialize(id)
      if (started === undefined) {
        reject(new Error('materializer-unavailable'))
        continue
      }
      this.active.add(id)
      void started.then(resolve, reject).finally(() => {
        this.active.delete(id)
        this.pump()
      })
    }
  }

  dispose(): void {
    this.disposed = true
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
      excludedCount: Array.isArray(cfg.excludeSessions) ? cfg.excludeSessions.filter(s => typeof s === 'string' && s.trim() !== '').length : 0,
      rssMiB: Math.round((rssBytes / MIB) * 10) / 10,
      ...(swapBytes !== undefined ? { swapMiB: Math.round((swapBytes / MIB) * 10) / 10 } : {}),
      ...(heapStats !== undefined ? {
        heapUsedMiB: Math.round((heapStats.heapUsed / MIB) * 10) / 10,
        heapSizeLimitMiB: Math.round((heapStats.heapSizeLimit / MIB) * 10) / 10,
      } : {}),
      recentBlocked: [...this.recentBlocked],
    }
  }
}
