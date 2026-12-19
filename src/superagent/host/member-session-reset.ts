/**
 * #990 plugin-side safety net (Slice 1 — read-only candidate evaluation & capability probe):
 * Evaluates which local long-running superagent `member` sessions exceed configured log-size or age thresholds,
 * are completely idle, have empty queues and no open team workload, and whether the `@local/dsh-session-inplace-reset`
 * plugin (`>= 0.13.8`) is available on this host.
 *
 * Strictly read-only: NEVER executes a reset, NEVER mutates session files, and fails closed whenever the host
 * lacks `@local/dsh-session-inplace-reset >= 0.13.8` or any required idle/queue/goal probe is unreadable.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/member-session-reset
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const MIN_INPLACE_RESET_VERSION = '0.13.8'
export const INPLACE_RESET_SERVICE = 'sessionReset'
export const INPLACE_RESET_PACKAGE = '@local/dsh-session-inplace-reset'
/** Default cache TTL (30s) so 3-second `/__dsh_a2a/state` polling does not rescan disks on every tick. */
export const MEMBER_SESSION_RESET_CACHE_TTL_MS = 30_000
/** Default periodic sweep cadence (5 min) when execution is explicitly opted in (#990 Slice 2). */
export const MEMBER_SESSION_RESET_SWEEP_INTERVAL_MS = 5 * 60_000
/** Minimum per-session cooldown after a successful reset when `maxAgeHours` is 0 (log-size-only mode). */
export const MEMBER_SESSION_RESET_MIN_COOLDOWN_MS = 3_600_000

const STRICT_SEMVER = /^(\d+)\.(\d+)\.(\d+)$/
const MIB = 1024 * 1024
const HOUR_MS = 3_600_000

export type InplaceResetUnavailableReason =
  | 'service-absent'
  | 'service-incomplete'
  | 'version-unknown'
  | 'version-too-old'

export type InplaceResetCapability =
  | {
      readonly available: true
      readonly service: typeof INPLACE_RESET_SERVICE
      readonly version: string
      readonly minVersion: string
    }
  | {
      readonly available: false
      readonly service: typeof INPLACE_RESET_SERVICE
      readonly version: string | null
      readonly minVersion: string
      readonly reason: InplaceResetUnavailableReason
    }

export type MemberGoalPhase = 'none' | 'active' | 'paused' | 'blocked' | 'complete' | 'unknown'
export type ResetThresholdKind = 'log-size' | 'age'

export interface MemberSessionResetWorkload {
  readonly sessionId: string
  readonly teamId: string
  readonly teamCanvas: string
  readonly openTickets: number
  readonly pendingOutbox: number
  readonly pendingDecisions: number
  readonly executorBackgroundJobs: boolean
}

export interface MemberSessionResetProbe extends MemberSessionResetWorkload {
  readonly loaded: boolean
  readonly archived: boolean
  readonly sizeBytes: number | null
  readonly createdAtMs: number | null
  readonly busy: boolean | undefined
  readonly shellJobsQuiet: boolean | undefined
  readonly queues: { readonly queued: number; readonly steered: number } | undefined
  /** `0` when none queued or cast queue plugin absent; positive count when queued; `undefined` when mounted but unreadable. */
  readonly castQueued: number | undefined
  readonly materializing: boolean
  readonly goalPhase: MemberGoalPhase
  /** Epoch ms of the most recent successful in-place reset for this session (persisted across restarts). */
  readonly lastResetAtMs?: number | null
  /** True when this session has been latched degraded after a failed reset attempt. */
  readonly degraded?: boolean
}

export interface MemberSessionResetCandidate {
  readonly sessionId: string
  readonly teamId: string
  readonly teamCanvas: string
  readonly loaded: boolean
  readonly archived: boolean
  readonly sizeBytes: number | null
  readonly ageHours: number | null
  readonly exceededThresholds: readonly ResetThresholdKind[]
  readonly idle: boolean
  readonly queuesEmpty: boolean
  readonly goalPhase: MemberGoalPhase
  readonly eligible: boolean
  readonly blockedReasons: readonly string[]
}

export type ResetExecutionStage =
  | 'capability'
  | 'preflight'
  | 'goal-snapshot'
  | 'session-reset'
  | 'session-rematerialize'
  | 'goal-recreate'
  | 'goal-verify'
  | 'done'

export interface MemberGoalSnapshot {
  readonly id?: string
  readonly objective: string
  readonly maxGoalRounds: number
  readonly phase: 'active'
}

export interface MemberSessionResetRecord {
  readonly sessionId: string | null
  readonly status: 'succeeded' | 'degraded' | 'skipped'
  readonly stage: ResetExecutionStage
  readonly reason: string | null
  readonly operationId: string | null
  readonly forkId: string | null
  /** True when an active goal snapshot was captured in memory before reset (NOT persisted to disk; on post-reset restore failure, recover manually from `forkId`). */
  readonly goalSnapshotTaken: boolean
  readonly goalRecreated: boolean
  readonly goalId: string | null
  /** Present when post-reset goal restoration fails after an in-memory snapshot was taken, pointing operators to the backup `forkId`. */
  readonly recoveryHint: string | null
  readonly at: string
}

export interface MemberSessionResetExecutionStatus {
  readonly degraded: boolean
  readonly degradedStage: ResetExecutionStage | null
  readonly degradedReason: string | null
  readonly inFlightSessionId: string | null
  readonly attemptsTotal: number
  readonly succeededTotal: number
  readonly failedTotal: number
  readonly lastAttempt: MemberSessionResetRecord | null
  readonly degradedSessions: readonly string[]
  readonly lastResetAtBySession: Readonly<Record<string, string>>
}

export interface MemberSessionResetReading {
  readonly mode: 'read-only' | 'execute'
  readonly enabled: boolean
  readonly thresholds: {
    readonly logMiB: number
    readonly maxAgeHours: number
  }
  readonly capability: InplaceResetCapability
  readonly evaluatedAt: string
  /** Set only when a probe/scan threw; `/__dsh_a2a/state` stays HTTP 200 with degraded empty summary. */
  readonly error?: 'unreadable'
  /** Present only when Slice 2 execution is explicitly opted in (`superagentMemberSessionResetExecute: true`). */
  readonly execution?: MemberSessionResetExecutionStatus
  readonly summary: {
    readonly totalMembers: number
    readonly overThreshold: number
    readonly idleAndEmpty: number
    readonly eligible: number
  }
  readonly candidates: readonly MemberSessionResetCandidate[]
}

export interface MemberSessionResetEvalInput {
  readonly enabled: boolean
  readonly logMiB: number
  readonly maxAgeHours: number
  readonly capability: InplaceResetCapability
  readonly nowMs: number
  readonly members: readonly MemberSessionResetProbe[]
}

/** Parse strict `MAJOR.MINOR.PATCH` semver (rejecting prereleases and arbitrary strings fail-closed). */
export function parseStrictSemver(raw: unknown): { readonly major: number; readonly minor: number; readonly patch: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const match = STRICT_SEMVER.exec(raw.trim())
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  return { major, minor, patch }
}

/** Strict `MAJOR.MINOR.PATCH` >= comparison; unparseable versions return `false` (fail-closed). */
export function isVersionAtLeast(version: unknown, minVersion = MIN_INPLACE_RESET_VERSION): boolean {
  const actual = parseStrictSemver(version)
  const required = parseStrictSemver(minVersion)
  if (actual === undefined || required === undefined) return false
  if (actual.major !== required.major) return actual.major > required.major
  if (actual.minor !== required.minor) return actual.minor > required.minor
  return actual.patch >= required.patch
}

/** Safely read the `version` field from the first readable `package.json` candidate path; never throws. */
export function readInstalledPackageVersion(candidatePaths: readonly string[]): string | undefined {
  for (const path of candidatePaths) {
    if (typeof path !== 'string' || path === '') continue
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown } | null
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.version === 'string' && parsed.version.trim() !== '') {
        return parsed.version.trim()
      }
    } catch { /* missing or unreadable candidate: continue to next path */ }
  }
  return undefined
}

/**
 * Fail-closed capability & version probe for `@local/dsh-session-inplace-reset` (`>= 0.13.8`).
 * Requires both the live Cordis `sessionReset` service methods and a verified strict semver `>= minVersion`.
 */
export function probeInplaceResetCapability(input: {
  readonly service: unknown
  readonly packageVersion?: unknown
  readonly minVersion?: string
}): InplaceResetCapability {
  const minVersion = input.minVersion ?? MIN_INPLACE_RESET_VERSION
  const svc = input.service as {
    version?: unknown
    sessionResetExecute?: unknown
    sessionResetDryRun?: unknown
    sessionResetRecoveryStatus?: unknown
  } | null | undefined

  if (svc === null || svc === undefined || typeof svc !== 'object') {
    return { available: false, service: INPLACE_RESET_SERVICE, version: null, minVersion, reason: 'service-absent' }
  }
  if (
    typeof svc.sessionResetExecute !== 'function'
    || typeof svc.sessionResetDryRun !== 'function'
    || typeof svc.sessionResetRecoveryStatus !== 'function'
  ) {
    return { available: false, service: INPLACE_RESET_SERVICE, version: null, minVersion, reason: 'service-incomplete' }
  }
  const rawVersion = typeof svc.version === 'string' && svc.version.trim() !== '' ? svc.version.trim() : input.packageVersion
  const parsed = parseStrictSemver(rawVersion)
  if (parsed === undefined) {
    return { available: false, service: INPLACE_RESET_SERVICE, version: null, minVersion, reason: 'version-unknown' }
  }
  const version = `${String(parsed.major)}.${String(parsed.minor)}.${String(parsed.patch)}`
  if (!isVersionAtLeast(version, minVersion)) {
    return { available: false, service: INPLACE_RESET_SERVICE, version, minVersion, reason: 'version-too-old' }
  }
  return { available: true, service: INPLACE_RESET_SERVICE, version, minVersion }
}

function roundHours(ms: number): number {
  return Math.round((Math.max(0, ms) / HOUR_MS) * 100) / 100
}

/**
 * Pure read-only candidate evaluation for periodic member session in-place reset (#990 Slice 1).
 * Never executes a reset and never emits session/goal text.
 */
export function evaluateMemberSessionResetCandidates(input: MemberSessionResetEvalInput): MemberSessionResetReading {
  const logMiB = Number.isFinite(input.logMiB) && input.logMiB > 0 ? input.logMiB : 0
  const maxAgeHours = Number.isFinite(input.maxAgeHours) && input.maxAgeHours > 0 ? input.maxAgeHours : 0
  const thresholdsConfigured = logMiB > 0 || maxAgeHours > 0
  const logThresholdBytes = logMiB * MIB
  const maxAgeMs = maxAgeHours * HOUR_MS
  const cooldownMs = maxAgeHours > 0 ? maxAgeMs : MEMBER_SESSION_RESET_MIN_COOLDOWN_MS

  const candidates: MemberSessionResetCandidate[] = input.members.map(member => {
    const sizeBytes = typeof member.sizeBytes === 'number' && Number.isFinite(member.sizeBytes) && member.sizeBytes >= 0
      ? Math.trunc(member.sizeBytes)
      : null
    const createdAtMs = typeof member.createdAtMs === 'number' && Number.isFinite(member.createdAtMs)
      ? member.createdAtMs
      : null
    const lastResetAtMs = typeof member.lastResetAtMs === 'number' && Number.isFinite(member.lastResetAtMs) && member.lastResetAtMs >= 0
      ? member.lastResetAtMs
      : null
    const ageOriginMs = lastResetAtMs !== null
      ? (createdAtMs !== null ? Math.max(createdAtMs, lastResetAtMs) : lastResetAtMs)
      : createdAtMs
    const ageMs = ageOriginMs !== null && ageOriginMs <= input.nowMs
      ? input.nowMs - ageOriginMs
      : null
    const ageHours = ageMs === null ? null : roundHours(ageMs)

    const exceededThresholds: ResetThresholdKind[] = []
    if (logMiB > 0 && sizeBytes !== null && sizeBytes >= logThresholdBytes) exceededThresholds.push('log-size')
    if (maxAgeHours > 0 && ageMs !== null && ageMs >= maxAgeMs) exceededThresholds.push('age')

    const blocked: string[] = []
    if (!input.enabled) blocked.push('disabled')
    if (!thresholdsConfigured) blocked.push('thresholds-disabled')
    if (!input.capability.available) blocked.push(`capability-unavailable:${input.capability.reason}`)
    if (!member.loaded) blocked.push('not-loaded')
    if (member.archived) blocked.push('archived')
    if (member.degraded === true) blocked.push('degraded')
    if (lastResetAtMs !== null && (input.nowMs < lastResetAtMs || input.nowMs - lastResetAtMs < cooldownMs)) {
      blocked.push('cooldown')
    }
    if (thresholdsConfigured && exceededThresholds.length === 0) blocked.push('below-threshold')

    // Idle gates (fail-closed on unknown busy or unreadable jobs)
    if (member.busy === true) blocked.push('busy')
    else if (member.busy === undefined) blocked.push('busy-unknown')
    if (member.shellJobsQuiet === false) blocked.push('active-shell-jobs')
    else if (member.shellJobsQuiet === undefined) blocked.push('shell-jobs-unknown')
    if (member.executorBackgroundJobs) blocked.push('executor-background-jobs')
    if (member.materializing) blocked.push('materializing')

    const idle = member.busy === false
      && member.shellJobsQuiet === true
      && !member.executorBackgroundJobs
      && !member.materializing

    // Queue & team ledger gates (fail-closed on unreadable queues)
    if (member.queues === undefined) blocked.push('queue-unknown')
    else if (member.queues.queued > 0 || member.queues.steered > 0) blocked.push('queue-non-empty')
    if (member.castQueued === undefined) blocked.push('cast-queue-unreadable')
    else if (member.castQueued > 0) blocked.push('cast-queue-non-empty')
    if (member.openTickets > 0) blocked.push('open-tickets')
    if (member.pendingOutbox > 0) blocked.push('pending-outbox')
    if (member.pendingDecisions > 0) blocked.push('pending-decisions')

    const queuesEmpty = member.queues !== undefined
      && member.queues.queued === 0
      && member.queues.steered === 0
      && member.castQueued === 0
      && member.openTickets === 0
      && member.pendingOutbox === 0
      && member.pendingDecisions === 0

    // Goal phase gate: only none/active/complete are eligible in Phase 1; paused/blocked/unknown fail closed.
    if (member.goalPhase === 'paused') blocked.push('goal-paused')
    else if (member.goalPhase === 'blocked') blocked.push('goal-blocked')
    else if (member.goalPhase === 'unknown') blocked.push('goal-unknown')

    const eligible = blocked.length === 0 && exceededThresholds.length > 0

    return {
      sessionId: member.sessionId,
      teamId: member.teamId,
      teamCanvas: member.teamCanvas,
      loaded: member.loaded,
      archived: member.archived,
      sizeBytes,
      ageHours,
      exceededThresholds,
      idle,
      queuesEmpty,
      goalPhase: member.goalPhase,
      eligible,
      blockedReasons: blocked,
    }
  })

  candidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
    if ((a.exceededThresholds.length > 0) !== (b.exceededThresholds.length > 0)) {
      return a.exceededThresholds.length > 0 ? -1 : 1
    }
    const sizeDiff = (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1)
    if (sizeDiff !== 0) return sizeDiff
    const ageDiff = (b.ageHours ?? -1) - (a.ageHours ?? -1)
    if (ageDiff !== 0) return ageDiff
    return a.sessionId.localeCompare(b.sessionId)
  })

  return {
    mode: 'read-only',
    enabled: input.enabled,
    thresholds: { logMiB, maxAgeHours },
    capability: input.capability,
    evaluatedAt: new Date(input.nowMs).toISOString(),
    summary: {
      totalMembers: candidates.length,
      overThreshold: candidates.filter(c => c.exceededThresholds.length > 0).length,
      idleAndEmpty: candidates.filter(c => c.idle && c.queuesEmpty).length,
      eligible: candidates.filter(c => c.eligible).length,
    },
    candidates,
  }
}

export interface CollectMemberSessionResetDeps {
  readonly enabled: boolean
  readonly logMiB: number
  readonly maxAgeHours: number
  readonly nowMs?: () => number
  readonly service: unknown
  readonly packageVersionPaths: readonly string[]
  readonly workloads: () => readonly MemberSessionResetWorkload[]
  readonly logSizes: () => ReadonlyMap<string, number>
  readonly sessionOf: (sessionId: string) => unknown
  readonly archived: (sessionId: string) => boolean
  readonly materializing: (sessionId: string) => boolean
  readonly seatQueues: (sessionId: string) => { readonly queued: number; readonly steered: number } | undefined
  readonly jobsService: unknown
  readonly castQueueService: unknown
  readonly goalsService: unknown
  /** Optional persisted last-reset epoch ms lookup per session (for cooldown & effective age). */
  readonly lastResetAt?: (sessionId: string) => number | undefined
  /** Optional persisted degraded-session lookup (excludes failed sessions from eligibility). */
  readonly degradedSession?: (sessionId: string) => boolean
}

function readShellJobsQuiet(jobsService: unknown, sessionId: string): boolean | undefined {
  if (jobsService === null || jobsService === undefined) return true
  const list = (jobsService as { list?: (caller: string) => readonly { owner?: string; status?: string }[] }).list
  if (typeof list !== 'function') return true
  try {
    return !(list.call(jobsService, sessionId) ?? []).some(
      job => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping'),
    )
  } catch {
    return undefined
  }
}

function readCastQueued(castQueueService: unknown, sessionId: string): number | undefined {
  if (castQueueService === null || castQueueService === undefined) return 0
  const list = (castQueueService as { castQueue?: (filter: object) => { ok?: boolean; items?: unknown[] } }).castQueue
  if (typeof list !== 'function') return 0
  try {
    const out = list.call(castQueueService, { sessionId, state: 'queued', limit: 1 })
    if (out?.ok !== true || !Array.isArray(out.items)) return undefined
    return out.items.length
  } catch {
    return undefined
  }
}

function readGoalPhase(goalsService: unknown, agent: unknown): MemberGoalPhase {
  if (goalsService === null || goalsService === undefined) return 'none'
  const get = (goalsService as { get?: (a: unknown) => { phase?: unknown } | undefined }).get
  if (typeof get !== 'function') return 'none'
  if (agent === undefined) return 'unknown'
  try {
    const view = get.call(goalsService, agent)
    if (view === undefined || view === null) return 'none'
    const phase = view.phase
    if (phase === 'active' || phase === 'paused' || phase === 'blocked' || phase === 'complete') return phase
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

function readAgentBusy(agent: unknown): boolean | undefined {
  if (agent === undefined || agent === null || typeof agent !== 'object') return undefined
  try {
    const status = (agent as { status?: unknown }).status
    if (status === 'running') return true
    if (typeof status === 'string' && status !== '') return false
    return undefined
  } catch {
    return undefined
  }
}

function readAgentCreatedAtMs(agent: unknown): number | null {
  if (agent === undefined || agent === null || typeof agent !== 'object') return null
  try {
    const created = (agent as { session?: { header?: { createdAt?: unknown } } }).session?.header?.createdAt
    if (typeof created === 'number' && Number.isFinite(created)) return created
    if (typeof created === 'string') {
      const parsed = Date.parse(created)
      if (Number.isFinite(parsed)) return parsed
    }
    return null
  } catch {
    return null
  }
}

/** Collect live read-only probes from host services and evaluate reset candidates (zero side effects, never throws). */
export function collectMemberSessionResetReading(deps: CollectMemberSessionResetDeps): MemberSessionResetReading {
  const nowMs = (() => {
    try { return (deps.nowMs ?? Date.now)() } catch { return Date.now() }
  })()
  const logMiB = Number.isFinite(deps.logMiB) && deps.logMiB > 0 ? deps.logMiB : 0
  const maxAgeHours = Number.isFinite(deps.maxAgeHours) && deps.maxAgeHours > 0 ? deps.maxAgeHours : 0
  const evaluatedAt = new Date(nowMs).toISOString()
  let capability: InplaceResetCapability
  try {
    capability = probeInplaceResetCapability({
      service: deps.service,
      packageVersion: readInstalledPackageVersion(deps.packageVersionPaths),
    })
  } catch {
    capability = { available: false, service: INPLACE_RESET_SERVICE, version: null, minVersion: MIN_INPLACE_RESET_VERSION, reason: 'service-absent' }
  }

  // Default-off fast path: never call workloads(), logSizes(), or per-session probes when disabled.
  if (deps.enabled !== true) {
    return {
      mode: 'read-only',
      enabled: false,
      thresholds: { logMiB, maxAgeHours },
      capability,
      evaluatedAt,
      summary: { totalMembers: 0, overThreshold: 0, idleAndEmpty: 0, eligible: 0 },
      candidates: [],
    }
  }

  try {
    const workloads = deps.workloads()
    const logSizes = workloads.length > 0 ? deps.logSizes() : new Map<string, number>()
    const members: MemberSessionResetProbe[] = workloads.map(row => {
      const agent = deps.sessionOf(row.sessionId)
      const loaded = agent !== undefined
      return {
        ...row,
        loaded,
        archived: deps.archived(row.sessionId),
        sizeBytes: logSizes.get(row.sessionId) ?? null,
        createdAtMs: readAgentCreatedAtMs(agent),
        busy: loaded ? readAgentBusy(agent) : undefined,
        shellJobsQuiet: loaded ? readShellJobsQuiet(deps.jobsService, row.sessionId) : undefined,
        queues: loaded ? deps.seatQueues(row.sessionId) : undefined,
        castQueued: readCastQueued(deps.castQueueService, row.sessionId),
        materializing: deps.materializing(row.sessionId),
        goalPhase: loaded ? readGoalPhase(deps.goalsService, agent) : 'unknown',
        ...(deps.lastResetAt !== undefined ? { lastResetAtMs: deps.lastResetAt(row.sessionId) ?? null } : {}),
        ...(deps.degradedSession !== undefined ? { degraded: deps.degradedSession(row.sessionId) === true } : {}),
      }
    })
    return evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB,
      maxAgeHours,
      capability,
      nowMs,
      members,
    })
  } catch {
    return {
      mode: 'read-only',
      enabled: true,
      thresholds: { logMiB, maxAgeHours },
      capability,
      evaluatedAt,
      error: 'unreadable',
      summary: { totalMembers: 0, overThreshold: 0, idleAndEmpty: 0, eligible: 0 },
      candidates: [],
    }
  }
}

/**
 * Memoizes member-session reset readings for `ttlMs` (default 30s) so frequent `/__dsh_a2a/state` polling
 * does not repeat synchronous directory/stat scans on every tick. Never throws.
 */
export function createCachedMemberSessionResetReader(
  read: () => MemberSessionResetReading,
  options: { readonly ttlMs?: number; readonly nowMs?: () => number; readonly version?: () => number } = {},
): () => MemberSessionResetReading {
  const ttlMs = options.ttlMs ?? MEMBER_SESSION_RESET_CACHE_TTL_MS
  const nowMs = options.nowMs ?? Date.now
  const version = options.version
  let cached: { readonly at: number; readonly ver: number | undefined; readonly value: MemberSessionResetReading } | undefined
  return () => {
    const now = nowMs()
    const ver = version?.()
    if (cached !== undefined && cached.ver === ver && ttlMs > 0 && now - cached.at < ttlMs) return cached.value
    let value: MemberSessionResetReading
    try {
      value = read()
    } catch {
      value = {
        mode: 'read-only',
        enabled: false,
        thresholds: { logMiB: 0, maxAgeHours: 0 },
        capability: { available: false, service: INPLACE_RESET_SERVICE, version: null, minVersion: MIN_INPLACE_RESET_VERSION, reason: 'service-absent' },
        evaluatedAt: new Date(now).toISOString(),
        error: 'unreadable',
        summary: { totalMembers: 0, overThreshold: 0, idleAndEmpty: 0, eligible: 0 },
        candidates: [],
      }
    }
    cached = { at: now, ver, value }
    return value
  }
}

export interface InplaceResetServiceLike {
  readonly version?: unknown
  readonly sessionResetDryRun: (sessionId: string) => Promise<{
    readonly ok?: unknown
    readonly canReset?: unknown
    readonly blockedReason?: unknown
  }> | {
    readonly ok?: unknown
    readonly canReset?: unknown
    readonly blockedReason?: unknown
  }
  readonly sessionResetRecoveryStatus: (sessionId: string) => Promise<{
    readonly operations?: unknown
    readonly issues?: unknown
  }> | {
    readonly operations?: unknown
    readonly issues?: unknown
  }
  readonly sessionResetExecute: (request: { readonly sessionId: string; readonly confirmShortId: string }) => Promise<{
    readonly ok?: unknown
    readonly phase?: unknown
    readonly verified?: unknown
    readonly sameId?: unknown
    readonly sessionId?: unknown
    readonly operationId?: unknown
    readonly forkId?: unknown
    readonly releaseWarning?: unknown
  }> | {
    readonly ok?: unknown
    readonly phase?: unknown
    readonly verified?: unknown
    readonly sameId?: unknown
    readonly sessionId?: unknown
    readonly operationId?: unknown
    readonly forkId?: unknown
    readonly releaseWarning?: unknown
  }
}

export interface GoalViewLike {
  readonly id?: unknown
  readonly revision?: unknown
  readonly objective?: unknown
  readonly phase?: unknown
  readonly maxGoalRounds?: unknown
}

export interface GoalsServiceLike {
  readonly get?: (agent: unknown) => GoalViewLike | undefined
  readonly create?: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds: number }) => unknown
  readonly remoteExportCreate?: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds: number }) => unknown
}

export interface ExecuteMemberSessionResetDeps {
  readonly nowMs?: () => number
  readonly service: unknown
  readonly packageVersionPaths: readonly string[]
  readonly sessionOf: (sessionId: string) => unknown
  readonly archived?: (sessionId: string) => boolean
  readonly materializing?: (sessionId: string) => boolean
  readonly seatQueues?: (sessionId: string) => { readonly queued: number; readonly steered: number } | undefined
  readonly jobsService?: unknown
  readonly castQueueService?: unknown
  readonly resolveAgent?: (sessionId: string) => Promise<{ readonly agent?: unknown; readonly error?: { readonly message?: string } }>
  readonly goalsService: unknown
  /** Optional explicit `goals/create` invoker; defaults to `goalsService.remoteExportCreate` then `goalsService.create`. */
  readonly createGoal?: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds: number }) => Promise<unknown> | unknown
}

function makeRecord(input: Omit<MemberSessionResetRecord, 'at'> & { readonly nowMs: number }): MemberSessionResetRecord {
  return {
    sessionId: input.sessionId,
    status: input.status,
    stage: input.stage,
    reason: input.reason,
    operationId: input.operationId,
    forkId: input.forkId,
    goalSnapshotTaken: input.goalSnapshotTaken,
    goalRecreated: input.goalRecreated,
    goalId: input.goalId,
    recoveryHint: input.recoveryHint,
    at: new Date(input.nowMs).toISOString(),
  }
}

function goalRecoveryHint(forkId: string | null): string {
  return forkId !== null
    ? `in-memory goal snapshot was not restored; recover manually from backup fork ${forkId}`
    : 'in-memory goal snapshot was not restored; inspect session backup manually'
}

function extractCreatedGoalId(created: unknown): string | undefined {
  if (created === null || typeof created !== 'object') return undefined
  const obj = created as { readonly id?: unknown; readonly ref?: { readonly id?: unknown } }
  if (typeof obj.ref?.id === 'string' && obj.ref.id !== '') return obj.ref.id
  if (typeof obj.id === 'string' && obj.id !== '') return obj.id
  return undefined
}

function resolveGoalCreator(
  deps: Pick<ExecuteMemberSessionResetDeps, 'goalsService' | 'createGoal'>,
): ((agent: unknown, request: { readonly objective: string; readonly maxGoalRounds: number }) => Promise<unknown> | unknown) | undefined {
  if (typeof deps.createGoal === 'function') return deps.createGoal
  if (deps.goalsService === null || deps.goalsService === undefined || typeof deps.goalsService !== 'object') return undefined
  const svc = deps.goalsService as GoalsServiceLike
  if (typeof svc.remoteExportCreate === 'function') {
    return (agent, request) => svc.remoteExportCreate!.call(svc, agent, request)
  }
  if (typeof svc.create === 'function') {
    return (agent, request) => svc.create!.call(svc, agent, request)
  }
  return undefined
}

function readGoalViewStrict(goalsService: unknown, agent: unknown): { readonly ok: true; readonly view: GoalViewLike | undefined } | { readonly ok: false } {
  if (goalsService === null || goalsService === undefined || typeof goalsService !== 'object') return { ok: true, view: undefined }
  const get = (goalsService as GoalsServiceLike).get
  if (typeof get !== 'function') return { ok: true, view: undefined }
  try {
    const view = get.call(goalsService, agent)
    return { ok: true, view: view ?? undefined }
  } catch {
    return { ok: false }
  }
}

/**
 * #990 Slice 2: execute ONE in-place reset for an already-eligible member session candidate.
 *
 * Strict fail-stop contract (ZERO retries):
 * 1. Probe `@local/dsh-session-inplace-reset >= 0.13.8` (`sessionReset` service + version gate).
 * 2. Preflight `sessionResetRecoveryStatus` + `sessionResetDryRun`.
 * 3. Snapshot current active goal in memory before reset (and verify `resolveAgent` + `goals/create` + `goals.get` exist).
 * 4. Re-check live session idle/queue state synchronously immediately before calling `sessionResetExecute`
 *    (aborting cleanly as `skipped` without degrading if the session became busy during async preflight).
 * 5. Call `sessionResetExecute({ sessionId, confirmShortId })` and require `{ ok: true, phase: 'DONE', verified: true, sameId: true, sessionId }`.
 * 6. If an active goal was snapshotted: cold-rematerialize the session (`resolveAgent`), recreate via `goals/create`,
 *    and read back via `goals.get` to confirm `phase === 'active'`, `objective`, `maxGoalRounds`, and `id`.
 *    Note: the goal snapshot lives only in memory; if any post-reset step fails, `recoveryHint` points operators to `forkId`.
 * Any failure at any step stops in place and returns `status: 'degraded'` (never throws, never retries).
 */
export async function executeMemberSessionReset(
  sessionId: string,
  deps: ExecuteMemberSessionResetDeps,
): Promise<MemberSessionResetRecord> {
  const now = (): number => {
    try { return (deps.nowMs ?? Date.now)() } catch { return Date.now() }
  }
  const degraded = (
    stage: ResetExecutionStage,
    reason: string,
    extra: {
      readonly operationId?: string | null
      readonly forkId?: string | null
      readonly goalSnapshotTaken?: boolean
      readonly goalRecreated?: boolean
      readonly goalId?: string | null
      readonly recoveryHint?: string | null
    } = {},
  ): MemberSessionResetRecord => makeRecord({
    sessionId,
    status: 'degraded',
    stage,
    reason,
    operationId: extra.operationId ?? null,
    forkId: extra.forkId ?? null,
    goalSnapshotTaken: extra.goalSnapshotTaken ?? false,
    goalRecreated: extra.goalRecreated ?? false,
    goalId: extra.goalId ?? null,
    recoveryHint: extra.recoveryHint ?? null,
    nowMs: now(),
  })
  const skipped = (reason: string, goalSnapshotTaken = false): MemberSessionResetRecord => makeRecord({
    sessionId,
    status: 'skipped',
    stage: 'preflight',
    reason,
    operationId: null,
    forkId: null,
    goalSnapshotTaken,
    goalRecreated: false,
    goalId: null,
    recoveryHint: null,
    nowMs: now(),
  })

  // 1. Capability & version gate (fail-closed, never bypass plugin).
  let capability: InplaceResetCapability
  try {
    capability = probeInplaceResetCapability({
      service: deps.service,
      packageVersion: readInstalledPackageVersion(deps.packageVersionPaths),
    })
  } catch {
    return degraded('capability', 'service-absent')
  }
  if (!capability.available) return degraded('capability', capability.reason)
  const service = deps.service as InplaceResetServiceLike

  // Validate sessionId shape before slicing confirmShortId (`session-<8hex>...`).
  if (!sessionId.startsWith('session-') || sessionId.length < 16) {
    return degraded('preflight', 'invalid-session-id')
  }
  const confirmShortId = sessionId.slice(8, 16)

  // 2. Plugin preflight: recovery status + dry-run must both be clear.
  try {
    const recovery = await service.sessionResetRecoveryStatus(sessionId)
    const ops = Array.isArray(recovery?.operations) ? recovery.operations.length : 1
    const issues = Array.isArray(recovery?.issues) ? recovery.issues.length : 1
    if (ops > 0 || issues > 0) return degraded('preflight', 'pending-recovery')
  } catch {
    return degraded('preflight', 'recovery-status-failed')
  }
  try {
    const dryRun = await service.sessionResetDryRun(sessionId)
    if (dryRun?.ok !== true || dryRun?.canReset !== true) {
      return degraded('preflight', 'dry-run-blocked')
    }
  } catch {
    return degraded('preflight', 'dry-run-failed')
  }

  // 3. Snapshot current goal BEFORE touching the session.
  const preAgent = (() => {
    try { return deps.sessionOf(sessionId) } catch { return undefined }
  })()
  if (preAgent === undefined) return degraded('goal-snapshot', 'session-not-loaded')

  const preGoalRead = readGoalViewStrict(deps.goalsService, preAgent)
  if (!preGoalRead.ok) return degraded('goal-snapshot', 'goal-read-failed')

  let savedGoal: MemberGoalSnapshot | null = null
  if (preGoalRead.view !== undefined) {
    const phase = preGoalRead.view.phase
    if (phase === 'active') {
      const objective = typeof preGoalRead.view.objective === 'string' ? preGoalRead.view.objective.trim() : ''
      const maxGoalRounds = preGoalRead.view.maxGoalRounds
      if (objective === '' || typeof maxGoalRounds !== 'number' || !Number.isSafeInteger(maxGoalRounds) || maxGoalRounds < 1) {
        return degraded('goal-snapshot', 'goal-snapshot-invalid')
      }
      savedGoal = {
        ...(typeof preGoalRead.view.id === 'string' && preGoalRead.view.id !== '' ? { id: preGoalRead.view.id } : {}),
        objective,
        maxGoalRounds,
        phase: 'active',
      }
    } else if (phase !== 'complete') {
      return degraded('goal-snapshot', 'goal-phase-ineligible')
    }
  }

  const createGoal = savedGoal !== null ? resolveGoalCreator(deps) : undefined
  if (savedGoal !== null) {
    if (createGoal === undefined) return degraded('goal-snapshot', 'goals-create-unavailable', { goalSnapshotTaken: true })
    if (typeof deps.resolveAgent !== 'function') return degraded('goal-snapshot', 'session-resolve-unavailable', { goalSnapshotTaken: true })
    if (typeof (deps.goalsService as GoalsServiceLike | undefined)?.get !== 'function') {
      return degraded('goal-snapshot', 'goals-readback-unavailable', { goalSnapshotTaken: true })
    }
  }

  // 4. Synchronous pre-execute idle & queue re-check (closes TOCTOU gap after async recovery/dry-run awaits).
  const liveAgent = (() => {
    try { return deps.sessionOf(sessionId) } catch { return undefined }
  })()
  if (liveAgent === undefined) return skipped('session-not-loaded', savedGoal !== null)
  if (readAgentBusy(liveAgent) !== false) return skipped('session-became-busy', savedGoal !== null)
  if (deps.archived !== undefined) {
    try { if (deps.archived(sessionId) === true) return skipped('session-archived', savedGoal !== null) } catch { return skipped('session-archived', savedGoal !== null) }
  }
  if (deps.materializing !== undefined) {
    try { if (deps.materializing(sessionId) === true) return skipped('session-materializing', savedGoal !== null) } catch { return skipped('session-materializing', savedGoal !== null) }
  }
  if (deps.seatQueues !== undefined) {
    let queues: { readonly queued: number; readonly steered: number } | undefined
    try { queues = deps.seatQueues(sessionId) } catch { queues = undefined }
    if (queues === undefined || queues.queued > 0 || queues.steered > 0) {
      return skipped('queue-became-non-empty', savedGoal !== null)
    }
  }
  if (deps.jobsService !== undefined && readShellJobsQuiet(deps.jobsService, sessionId) !== true) {
    return skipped('active-shell-jobs', savedGoal !== null)
  }
  if (deps.castQueueService !== undefined) {
    const castQueued = readCastQueued(deps.castQueueService, sessionId)
    if (castQueued === undefined || castQueued > 0) {
      return skipped('cast-queue-non-empty', savedGoal !== null)
    }
  }

  // 5. Execute in-place reset via `@local/dsh-session-inplace-reset`.
  let operationId: string | null = null
  let forkId: string | null = null
  try {
    const res = await service.sessionResetExecute({ sessionId, confirmShortId })
    operationId = typeof res?.operationId === 'string' && res.operationId !== '' ? res.operationId : null
    forkId = typeof res?.forkId === 'string' && res.forkId !== '' ? res.forkId : null
    if (res?.ok !== true || res?.phase !== 'DONE' || res?.verified !== true || res?.sameId !== true || res?.sessionId !== sessionId) {
      return degraded('session-reset', 'session-reset-unverified', { operationId, forkId, goalSnapshotTaken: savedGoal !== null })
    }
    if (typeof res.releaseWarning === 'string' && res.releaseWarning !== '') {
      return degraded('session-reset', 'runtime-not-released', { operationId, forkId, goalSnapshotTaken: savedGoal !== null })
    }
  } catch {
    return degraded('session-reset', 'session-reset-failed', { operationId, forkId, goalSnapshotTaken: savedGoal !== null })
  }

  // 6. No active goal to restore -> done.
  if (savedGoal === null) {
    return makeRecord({
      sessionId,
      status: 'succeeded',
      stage: 'done',
      reason: null,
      operationId,
      forkId,
      goalSnapshotTaken: false,
      goalRecreated: false,
      goalId: null,
      recoveryHint: null,
      nowMs: now(),
    })
  }

  // 7. Cold-rematerialize the reset session (dsh-session-inplace-reset >= 0.13.8 releases live runtime on commit).
  const hint = goalRecoveryHint(forkId)
  let postAgent: unknown
  try {
    const resolved = await deps.resolveAgent!(sessionId)
    if (resolved?.error !== undefined) {
      return degraded('session-rematerialize', 'session-rematerialize-failed', { operationId, forkId, goalSnapshotTaken: true, recoveryHint: hint })
    }
    postAgent = resolved?.agent ?? deps.sessionOf(sessionId)
  } catch {
    return degraded('session-rematerialize', 'session-rematerialize-failed', { operationId, forkId, goalSnapshotTaken: true, recoveryHint: hint })
  }
  if (postAgent === undefined || postAgent === null) {
    return degraded('session-rematerialize', 'session-rematerialize-empty', { operationId, forkId, goalSnapshotTaken: true, recoveryHint: hint })
  }

  // 8. Recreate goal via `goals/create`.
  let createdId: string | undefined
  try {
    const created = await createGoal!(postAgent, { objective: savedGoal.objective, maxGoalRounds: savedGoal.maxGoalRounds })
    if (created === null || created === undefined || typeof created !== 'object') {
      return degraded('goal-recreate', 'goal-recreate-empty', { operationId, forkId, goalSnapshotTaken: true, recoveryHint: hint })
    }
    createdId = extractCreatedGoalId(created)
  } catch {
    return degraded('goal-recreate', 'goal-recreate-failed', { operationId, forkId, goalSnapshotTaken: true, recoveryHint: hint })
  }

  // 9. Read back goal and verify objective, maxGoalRounds, active phase, and id.
  const postGoalRead = readGoalViewStrict(deps.goalsService, postAgent)
  if (!postGoalRead.ok) {
    return degraded('goal-verify', 'goal-readback-failed', { operationId, forkId, goalSnapshotTaken: true, goalId: createdId ?? null, recoveryHint: hint })
  }
  const verifiedGoal = postGoalRead.view
  if (
    verifiedGoal === undefined
    || verifiedGoal.phase !== 'active'
    || typeof verifiedGoal.objective !== 'string'
    || verifiedGoal.objective.trim() !== savedGoal.objective
    || verifiedGoal.maxGoalRounds !== savedGoal.maxGoalRounds
    || (createdId !== undefined && verifiedGoal.id !== createdId)
  ) {
    return degraded('goal-verify', 'goal-verify-mismatch', { operationId, forkId, goalSnapshotTaken: true, goalId: createdId ?? null, recoveryHint: hint })
  }

  const finalGoalId = typeof verifiedGoal.id === 'string' && verifiedGoal.id !== '' ? verifiedGoal.id : (createdId ?? null)
  return makeRecord({
    sessionId,
    status: 'succeeded',
    stage: 'done',
    reason: null,
    operationId,
    forkId,
    goalSnapshotTaken: true,
    goalRecreated: true,
    goalId: finalGoalId,
    recoveryHint: null,
    nowMs: now(),
  })
}

export interface MemberSessionResetPersistedState {
  readonly version: 1
  readonly degraded: boolean
  readonly degradedStage: ResetExecutionStage | null
  readonly degradedReason: string | null
  readonly attemptsTotal: number
  readonly succeededTotal: number
  readonly failedTotal: number
  readonly lastAttempt: MemberSessionResetRecord | null
  readonly degradedSessions: readonly string[]
  readonly lastResetAtBySession: Readonly<Record<string, number>>
}

const VALID_RESET_STAGES: ReadonlySet<string> = new Set<ResetExecutionStage>([
  'capability',
  'preflight',
  'goal-snapshot',
  'session-reset',
  'session-rematerialize',
  'goal-recreate',
  'goal-verify',
  'done',
])

function isValidPersistedRecord(raw: unknown): raw is MemberSessionResetRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false
  const r = raw as Record<string, unknown>
  return (r.sessionId === null || typeof r.sessionId === 'string')
    && (r.status === 'succeeded' || r.status === 'degraded' || r.status === 'skipped')
    && typeof r.stage === 'string' && VALID_RESET_STAGES.has(r.stage)
    && (r.reason === null || typeof r.reason === 'string')
    && (r.operationId === null || typeof r.operationId === 'string')
    && (r.forkId === null || typeof r.forkId === 'string')
    && typeof r.goalSnapshotTaken === 'boolean'
    && typeof r.goalRecreated === 'boolean'
    && (r.goalId === null || typeof r.goalId === 'string')
    && (r.recoveryHint === null || typeof r.recoveryHint === 'string')
    && typeof r.at === 'string'
}

function parsePersistedState(raw: unknown): MemberSessionResetPersistedState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const s = raw as Record<string, unknown>
  if (s.version !== 1) return undefined
  if (typeof s.degraded !== 'boolean') return undefined
  if (s.degradedStage !== null && (typeof s.degradedStage !== 'string' || !VALID_RESET_STAGES.has(s.degradedStage))) return undefined
  if (s.degradedReason !== null && typeof s.degradedReason !== 'string') return undefined
  if (typeof s.attemptsTotal !== 'number' || !Number.isSafeInteger(s.attemptsTotal) || s.attemptsTotal < 0) return undefined
  if (typeof s.succeededTotal !== 'number' || !Number.isSafeInteger(s.succeededTotal) || s.succeededTotal < 0) return undefined
  if (typeof s.failedTotal !== 'number' || !Number.isSafeInteger(s.failedTotal) || s.failedTotal < 0) return undefined
  if (s.lastAttempt !== null && !isValidPersistedRecord(s.lastAttempt)) return undefined
  if (!Array.isArray(s.degradedSessions) || !s.degradedSessions.every(x => typeof x === 'string' && x !== '')) return undefined
  if (s.lastResetAtBySession === null || typeof s.lastResetAtBySession !== 'object' || Array.isArray(s.lastResetAtBySession)) return undefined
  const lastResetAtBySession: Record<string, number> = {}
  for (const [k, v] of Object.entries(s.lastResetAtBySession as Record<string, unknown>)) {
    if (k === '' || typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined
    lastResetAtBySession[k] = v
  }
  return {
    version: 1,
    degraded: s.degraded,
    degradedStage: s.degradedStage as ResetExecutionStage | null,
    degradedReason: s.degradedReason,
    attemptsTotal: s.attemptsTotal,
    succeededTotal: s.succeededTotal,
    failedTotal: s.failedTotal,
    lastAttempt: s.lastAttempt === null ? null : { ...s.lastAttempt },
    degradedSessions: [...s.degradedSessions],
    lastResetAtBySession,
  }
}

export interface MemberSessionResetRunnerDeps {
  readonly enabled: () => boolean
  readonly execute: () => boolean
  readonly logMiB: () => number
  readonly maxAgeHours: () => number
  readonly nowMs?: () => number
  /** Optional JSON file path to persist per-session cooldown timestamps and degraded latch across restarts. */
  readonly statePath?: string
  readonly service: () => unknown
  readonly packageVersionPaths: () => readonly string[]
  readonly workloads: () => readonly MemberSessionResetWorkload[]
  readonly logSizes: () => ReadonlyMap<string, number>
  readonly sessionOf: (sessionId: string) => unknown
  readonly archived: (sessionId: string) => boolean
  readonly materializing: (sessionId: string) => boolean
  readonly seatQueues: (sessionId: string) => { readonly queued: number; readonly steered: number } | undefined
  readonly jobsService: () => unknown
  readonly castQueueService: () => unknown
  readonly goalsService: () => unknown
  readonly resolveAgent?: (sessionId: string) => Promise<{ readonly agent?: unknown; readonly error?: { readonly message?: string } }>
  readonly createGoal?: (agent: unknown, request: { readonly objective: string; readonly maxGoalRounds: number }) => Promise<unknown> | unknown
  readonly logger?: { readonly info?: (msg: string, ...args: unknown[]) => void; readonly warn?: (msg: string, ...args: unknown[]) => void }
  readonly onAttempt?: (record: MemberSessionResetRecord) => void
}

export type MemberSessionResetSweepResult =
  | { readonly ran: false; readonly outcome: 'skipped' | 'idle' | 'degraded-stopped'; readonly reason: string }
  | { readonly ran: true; readonly outcome: 'succeeded' | 'degraded'; readonly record: MemberSessionResetRecord }

/**
 * #990 Slice 2 runner: executes at most one eligible member-session reset per sweep with single-flight locking,
 * per-session cooldown tracking, and persistent state across process restarts.
 * On ANY failure (missing/old plugin, preflight, goal snapshot, reset, rematerialize, goal recreate, readback,
 * or corrupt/unwritable state file), latches degraded state immediately and NEVER retries automatically.
 */
/** #990 P5: upper bound on per-session reset history entries kept in memory and persisted state. */
export const RESET_SESSION_HISTORY_CAP = 512

export class MemberSessionResetRunner {
  private inFlightSessionId: string | null = null
  private degraded = false
  private degradedStage: ResetExecutionStage | null = null
  private degradedReason: string | null = null
  private attemptsTotal = 0
  private succeededTotal = 0
  private failedTotal = 0
  private lastAttempt: MemberSessionResetRecord | null = null
  private readonly degradedSessions = new Set<string>()
  private readonly lastResetAtBySession = new Map<string, number>()

  constructor(private readonly deps: MemberSessionResetRunnerDeps) {
    this.loadPersistedState()
  }

  lastResetAtOf(sessionId: string): number | undefined {
    return this.lastResetAtBySession.get(sessionId)
  }

  isSessionDegraded(sessionId: string): boolean {
    return this.degradedSessions.has(sessionId)
  }

  /** #990 P5: read-only sizes of per-session tracking structures. */
  inMemoryCacheSizes(): { readonly degradedSessions: number; readonly lastResetAtBySession: number } {
    return {
      degradedSessions: this.degradedSessions.size,
      lastResetAtBySession: this.lastResetAtBySession.size,
    }
  }

  /**
   * #990 P5: prune archived or excess retired sessions from `lastResetAtBySession` and `degradedSessions`
   * without ever evicting active non-archived sessions still present in `keepSessions`. An archived session leaves the
   * degraded latch too: should it be restored from the workspace archive, its next reset is tried once more. Above
   * {@link RESET_SESSION_HISTORY_CAP}, the oldest resets (and the first latched) of the other sessions go first.
   */
  pruneRetiredSessions(keepSessions?: ReadonlySet<string>): { readonly degradedRemoved: number; readonly lastResetRemoved: number } {
    let degradedRemoved = 0
    let lastResetRemoved = 0
    const isArchived = (id: string): boolean => {
      try { return this.deps.archived(id) === true } catch { return false }
    }
    for (const id of [...this.lastResetAtBySession.keys()]) {
      if (isArchived(id)) {
        this.lastResetAtBySession.delete(id)
        lastResetRemoved += 1
      }
    }
    for (const id of [...this.degradedSessions]) {
      if (isArchived(id)) {
        this.degradedSessions.delete(id)
        degradedRemoved += 1
      }
    }
    if (this.lastResetAtBySession.size > RESET_SESSION_HISTORY_CAP) {
      const candidates = [...this.lastResetAtBySession.entries()]
        .filter(([id]) => !(keepSessions?.has(id) ?? false))
        .sort((a, b) => a[1] - b[1])
      for (const [id] of candidates) {
        if (this.lastResetAtBySession.size <= RESET_SESSION_HISTORY_CAP) break
        this.lastResetAtBySession.delete(id)
        lastResetRemoved += 1
      }
    }
    if (this.degradedSessions.size > RESET_SESSION_HISTORY_CAP) {
      for (const id of [...this.degradedSessions]) {
        if (this.degradedSessions.size <= RESET_SESSION_HISTORY_CAP) break
        if (keepSessions?.has(id)) continue
        this.degradedSessions.delete(id)
        degradedRemoved += 1
      }
    }
    if (degradedRemoved > 0 || lastResetRemoved > 0) {
      this.persistState()
    }
    return { degradedRemoved, lastResetRemoved }
  }

  private loadPersistedState(): void {
    const path = this.deps.statePath
    if (path === undefined || path === '') return
    try {
      if (!existsSync(path)) return
      const parsed = parsePersistedState(JSON.parse(readFileSync(path, 'utf8')))
      if (parsed === undefined) {
        this.degraded = true
        this.degradedStage = 'preflight'
        this.degradedReason = 'state-file-corrupt'
        try { this.deps.logger?.warn?.('a2a: member session reset state file %s is corrupt; latching degraded (fail-closed)', path) } catch { /* ignore */ }
        return
      }
      this.degraded = parsed.degraded
      this.degradedStage = parsed.degradedStage
      this.degradedReason = parsed.degradedReason
      this.attemptsTotal = parsed.attemptsTotal
      this.succeededTotal = parsed.succeededTotal
      this.failedTotal = parsed.failedTotal
      this.lastAttempt = parsed.lastAttempt === null ? null : { ...parsed.lastAttempt }
      for (const id of parsed.degradedSessions) this.degradedSessions.add(id)
      for (const [id, ts] of Object.entries(parsed.lastResetAtBySession)) this.lastResetAtBySession.set(id, ts)
    } catch {
      this.degraded = true
      this.degradedStage = 'preflight'
      this.degradedReason = 'state-file-corrupt'
      try { this.deps.logger?.warn?.('a2a: failed to read member session reset state file %s; latching degraded (fail-closed)', path) } catch { /* ignore */ }
    }
  }

  private persistState(): boolean {
    const path = this.deps.statePath
    if (path === undefined || path === '') return true
    const lastResetObj: Record<string, number> = {}
    for (const [id, ts] of [...this.lastResetAtBySession.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lastResetObj[id] = ts
    }
    const payload: MemberSessionResetPersistedState = {
      version: 1,
      degraded: this.degraded,
      degradedStage: this.degradedStage,
      degradedReason: this.degradedReason,
      attemptsTotal: this.attemptsTotal,
      succeededTotal: this.succeededTotal,
      failedTotal: this.failedTotal,
      lastAttempt: this.lastAttempt === null ? null : { ...this.lastAttempt },
      degradedSessions: [...this.degradedSessions].sort(),
      lastResetAtBySession: lastResetObj,
    }
    const tmp = `${path}.tmp.${String(process.pid)}.${String(Date.now())}`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, path)
      return true
    } catch {
      try { rmSync(tmp, { force: true }) } catch { /* ignore cleanup failure */ }
      try { this.deps.logger?.warn?.('a2a: failed to persist member session reset state to %s', path) } catch { /* ignore */ }
      return false
    }
  }

  status(): MemberSessionResetExecutionStatus {
    const lastResetIso: Record<string, string> = {}
    for (const [id, ts] of [...this.lastResetAtBySession.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lastResetIso[id] = new Date(ts).toISOString()
    }
    return {
      degraded: this.degraded,
      degradedStage: this.degradedStage,
      degradedReason: this.degradedReason,
      inFlightSessionId: this.inFlightSessionId,
      attemptsTotal: this.attemptsTotal,
      succeededTotal: this.succeededTotal,
      failedTotal: this.failedTotal,
      lastAttempt: this.lastAttempt === null ? null : { ...this.lastAttempt },
      degradedSessions: [...this.degradedSessions].sort(),
      lastResetAtBySession: lastResetIso,
    }
  }

  private latchDegraded(record: MemberSessionResetRecord): MemberSessionResetSweepResult {
    this.degraded = true
    this.degradedStage = record.stage
    this.degradedReason = record.reason
    this.attemptsTotal += 1
    this.failedTotal += 1
    this.lastAttempt = record
    if (record.sessionId !== null) this.degradedSessions.add(record.sessionId)
    this.persistState()
    try {
      const hintSuffix = record.recoveryHint !== null ? ` (${record.recoveryHint})` : ''
      this.deps.logger?.warn?.(
        'a2a: member session reset degraded at %s (%s) for %s; automatic execution paused (no retry)%s',
        record.stage,
        record.reason ?? 'unknown',
        record.sessionId ?? 'host',
        hintSuffix,
      )
    } catch { /* logging must not throw */ }
    try { this.deps.onAttempt?.(record) } catch { /* callback must not throw */ }
    return { ran: true, outcome: 'degraded', record }
  }

  async runOnce(): Promise<MemberSessionResetSweepResult> {
    const now = (): number => {
      try { return (this.deps.nowMs ?? Date.now)() } catch { return Date.now() }
    }
    try {
      if (this.deps.enabled() !== true || this.deps.execute() !== true) {
        return { ran: false, outcome: 'skipped', reason: 'disabled' }
      }
      if (this.degraded) {
        return { ran: false, outcome: 'degraded-stopped', reason: this.degradedReason ?? 'degraded' }
      }
      if (this.inFlightSessionId !== null) {
        return { ran: false, outcome: 'skipped', reason: 'in-flight' }
      }

      const service = this.deps.service()
      const packageVersionPaths = this.deps.packageVersionPaths()
      const capability = probeInplaceResetCapability({
        service,
        packageVersion: readInstalledPackageVersion(packageVersionPaths),
      })
      if (!capability.available) {
        return this.latchDegraded(makeRecord({
          sessionId: null,
          status: 'degraded',
          stage: 'capability',
          reason: capability.reason,
          operationId: null,
          forkId: null,
          goalSnapshotTaken: false,
          goalRecreated: false,
          goalId: null,
          recoveryHint: null,
          nowMs: now(),
        }))
      }

      const reading = collectMemberSessionResetReading({
        enabled: true,
        logMiB: this.deps.logMiB(),
        maxAgeHours: this.deps.maxAgeHours(),
        ...(this.deps.nowMs !== undefined ? { nowMs: this.deps.nowMs } : {}),
        service,
        packageVersionPaths,
        workloads: this.deps.workloads,
        logSizes: this.deps.logSizes,
        sessionOf: this.deps.sessionOf,
        archived: this.deps.archived,
        materializing: this.deps.materializing,
        seatQueues: this.deps.seatQueues,
        jobsService: this.deps.jobsService(),
        castQueueService: this.deps.castQueueService(),
        goalsService: this.deps.goalsService(),
        lastResetAt: id => this.lastResetAtBySession.get(id),
        degradedSession: id => this.degradedSessions.has(id),
      })
      if (reading.error !== undefined) {
        return this.latchDegraded(makeRecord({
          sessionId: null,
          status: 'degraded',
          stage: 'preflight',
          reason: 'candidate-scan-unreadable',
          operationId: null,
          forkId: null,
          goalSnapshotTaken: false,
          goalRecreated: false,
          goalId: null,
          recoveryHint: null,
          nowMs: now(),
        }))
      }

      const activeSessions = new Set(reading.candidates.map(c => c.sessionId))
      this.pruneRetiredSessions(activeSessions)

      const target = reading.candidates.find(c => c.eligible && !this.degradedSessions.has(c.sessionId))
      if (target === undefined) {
        return { ran: false, outcome: 'idle', reason: 'no-eligible-candidates' }
      }

      this.inFlightSessionId = target.sessionId
      let record: MemberSessionResetRecord
      try {
        record = await executeMemberSessionReset(target.sessionId, {
          ...(this.deps.nowMs !== undefined ? { nowMs: this.deps.nowMs } : {}),
          service,
          packageVersionPaths,
          sessionOf: this.deps.sessionOf,
          archived: this.deps.archived,
          materializing: this.deps.materializing,
          seatQueues: this.deps.seatQueues,
          jobsService: this.deps.jobsService(),
          castQueueService: this.deps.castQueueService(),
          ...(this.deps.resolveAgent !== undefined ? { resolveAgent: this.deps.resolveAgent } : {}),
          goalsService: this.deps.goalsService(),
          ...(this.deps.createGoal !== undefined ? { createGoal: this.deps.createGoal } : {}),
        })
      } finally {
        this.inFlightSessionId = null
      }

      if (record.status === 'skipped') {
        return { ran: false, outcome: 'skipped', reason: record.reason ?? 'session-became-busy' }
      }
      if (record.status === 'degraded') {
        return this.latchDegraded(record)
      }

      const resetAtMs = Date.parse(record.at)
      this.lastResetAtBySession.delete(target.sessionId)
      this.lastResetAtBySession.set(target.sessionId, Number.isFinite(resetAtMs) ? resetAtMs : now())
      this.pruneRetiredSessions(activeSessions)
      this.attemptsTotal += 1
      this.succeededTotal += 1
      this.lastAttempt = record
      if (!this.persistState()) {
        this.degraded = true
        this.degradedStage = 'done'
        this.degradedReason = 'state-persist-failed'
        this.failedTotal += 1
        this.degradedSessions.add(target.sessionId)
        const failRecord: MemberSessionResetRecord = {
          ...record,
          status: 'degraded',
          stage: 'done',
          reason: 'state-persist-failed',
        }
        this.lastAttempt = failRecord
        try { this.deps.onAttempt?.(failRecord) } catch { /* callback must not throw */ }
        return { ran: true, outcome: 'degraded', record: failRecord }
      }
      try { this.deps.logger?.info?.('a2a: member session %s reset in place (op=%s, goalRecreated=%s)', target.sessionId, record.operationId ?? '-', String(record.goalRecreated)) } catch { /* logging must not throw */ }
      try { this.deps.onAttempt?.(record) } catch { /* callback must not throw */ }
      return { ran: true, outcome: 'succeeded', record }
    } catch {
      this.inFlightSessionId = null
      return this.latchDegraded(makeRecord({
        sessionId: null,
        status: 'degraded',
        stage: 'preflight',
        reason: 'unexpected-error',
        operationId: null,
        forkId: null,
        goalSnapshotTaken: false,
        goalRecreated: false,
        goalId: null,
        recoveryHint: null,
        nowMs: now(),
      }))
    }
  }
}
