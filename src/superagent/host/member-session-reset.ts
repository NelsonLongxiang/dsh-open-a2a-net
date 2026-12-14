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
import { readFileSync } from 'node:fs'

export const MIN_INPLACE_RESET_VERSION = '0.13.8'
export const INPLACE_RESET_SERVICE = 'sessionReset'
export const INPLACE_RESET_PACKAGE = '@local/dsh-session-inplace-reset'
/** Default cache TTL (30s) so 3-second `/__dsh_a2a/state` polling does not rescan disks on every tick. */
export const MEMBER_SESSION_RESET_CACHE_TTL_MS = 30_000
/** Default periodic sweep cadence (5 min) when execution is explicitly opted in (#990 Slice 2). */
export const MEMBER_SESSION_RESET_SWEEP_INTERVAL_MS = 5 * 60_000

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
  readonly status: 'succeeded' | 'degraded'
  readonly stage: ResetExecutionStage
  readonly reason: string | null
  readonly operationId: string | null
  readonly forkId: string | null
  readonly goalPreserved: boolean
  readonly goalRecreated: boolean
  readonly goalId: string | null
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

  const candidates: MemberSessionResetCandidate[] = input.members.map(member => {
    const sizeBytes = typeof member.sizeBytes === 'number' && Number.isFinite(member.sizeBytes) && member.sizeBytes >= 0
      ? Math.trunc(member.sizeBytes)
      : null
    const ageMs = typeof member.createdAtMs === 'number' && Number.isFinite(member.createdAtMs) && member.createdAtMs <= input.nowMs
      ? input.nowMs - member.createdAtMs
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
    goalPreserved: input.goalPreserved,
    goalRecreated: input.goalRecreated,
    goalId: input.goalId,
    at: new Date(input.nowMs).toISOString(),
  }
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
 * 3. Snapshot current active goal before reset (and verify `resolveAgent` + `goals/create` exist before resetting).
 * 4. Call `sessionResetExecute({ sessionId, confirmShortId })` and require `{ ok: true, phase: 'DONE', verified: true, sameId: true }`.
 * 5. If an active goal was snapshotted: cold-rematerialize the session (`resolveAgent`), recreate via `goals/create`,
 *    and read back via `goals.get` to confirm `phase === 'active'`, `objective`, `maxGoalRounds`, and `id`.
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
    extra: { readonly operationId?: string | null; readonly forkId?: string | null; readonly goalPreserved?: boolean; readonly goalRecreated?: boolean; readonly goalId?: string | null } = {},
  ): MemberSessionResetRecord => makeRecord({
    sessionId,
    status: 'degraded',
    stage,
    reason,
    operationId: extra.operationId ?? null,
    forkId: extra.forkId ?? null,
    goalPreserved: extra.goalPreserved ?? false,
    goalRecreated: extra.goalRecreated ?? false,
    goalId: extra.goalId ?? null,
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
    if (createGoal === undefined) return degraded('goal-snapshot', 'goals-create-unavailable', { goalPreserved: true })
    if (typeof deps.resolveAgent !== 'function') return degraded('goal-snapshot', 'session-resolve-unavailable', { goalPreserved: true })
    if (typeof (deps.goalsService as GoalsServiceLike | undefined)?.get !== 'function') {
      return degraded('goal-snapshot', 'goals-readback-unavailable', { goalPreserved: true })
    }
  }

  // 4. Execute in-place reset via `@local/dsh-session-inplace-reset`.
  let operationId: string | null = null
  let forkId: string | null = null
  try {
    const res = await service.sessionResetExecute({ sessionId, confirmShortId })
    operationId = typeof res?.operationId === 'string' && res.operationId !== '' ? res.operationId : null
    forkId = typeof res?.forkId === 'string' && res.forkId !== '' ? res.forkId : null
    if (res?.ok !== true || res?.phase !== 'DONE' || res?.verified !== true || res?.sameId !== true || res?.sessionId !== sessionId) {
      return degraded('session-reset', 'session-reset-unverified', { operationId, forkId, goalPreserved: savedGoal !== null })
    }
    if (typeof res.releaseWarning === 'string' && res.releaseWarning !== '') {
      return degraded('session-reset', 'runtime-not-released', { operationId, forkId, goalPreserved: savedGoal !== null })
    }
  } catch {
    return degraded('session-reset', 'session-reset-failed', { operationId, forkId, goalPreserved: savedGoal !== null })
  }

  // 5. No active goal to restore -> done.
  if (savedGoal === null) {
    return makeRecord({
      sessionId,
      status: 'succeeded',
      stage: 'done',
      reason: null,
      operationId,
      forkId,
      goalPreserved: false,
      goalRecreated: false,
      goalId: null,
      nowMs: now(),
    })
  }

  // 6. Cold-rematerialize the reset session (dsh-session-inplace-reset >= 0.13.8 releases live runtime on commit).
  let postAgent: unknown
  try {
    const resolved = await deps.resolveAgent!(sessionId)
    if (resolved?.error !== undefined) {
      return degraded('session-rematerialize', 'session-rematerialize-failed', { operationId, forkId, goalPreserved: true })
    }
    postAgent = resolved?.agent ?? deps.sessionOf(sessionId)
  } catch {
    return degraded('session-rematerialize', 'session-rematerialize-failed', { operationId, forkId, goalPreserved: true })
  }
  if (postAgent === undefined || postAgent === null) {
    return degraded('session-rematerialize', 'session-rematerialize-empty', { operationId, forkId, goalPreserved: true })
  }

  // 7. Recreate goal via `goals/create`.
  let createdId: string | undefined
  try {
    const created = await createGoal!(postAgent, { objective: savedGoal.objective, maxGoalRounds: savedGoal.maxGoalRounds })
    if (created === null || created === undefined || typeof created !== 'object') {
      return degraded('goal-recreate', 'goal-recreate-empty', { operationId, forkId, goalPreserved: true })
    }
    createdId = extractCreatedGoalId(created)
  } catch {
    return degraded('goal-recreate', 'goal-recreate-failed', { operationId, forkId, goalPreserved: true })
  }

  // 8. Read back goal and verify objective, maxGoalRounds, active phase, and id.
  const postGoalRead = readGoalViewStrict(deps.goalsService, postAgent)
  if (!postGoalRead.ok) {
    return degraded('goal-verify', 'goal-readback-failed', { operationId, forkId, goalPreserved: true, goalId: createdId ?? null })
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
    return degraded('goal-verify', 'goal-verify-mismatch', { operationId, forkId, goalPreserved: true, goalId: createdId ?? null })
  }

  const finalGoalId = typeof verifiedGoal.id === 'string' && verifiedGoal.id !== '' ? verifiedGoal.id : (createdId ?? null)
  return makeRecord({
    sessionId,
    status: 'succeeded',
    stage: 'done',
    reason: null,
    operationId,
    forkId,
    goalPreserved: true,
    goalRecreated: true,
    goalId: finalGoalId,
    nowMs: now(),
  })
}

export interface MemberSessionResetRunnerDeps {
  readonly enabled: () => boolean
  readonly execute: () => boolean
  readonly logMiB: () => number
  readonly maxAgeHours: () => number
  readonly nowMs?: () => number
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
 * #990 Slice 2 runner: executes at most one eligible member-session reset per sweep with single-flight locking.
 * On ANY failure (missing/old plugin, preflight, goal snapshot, reset, rematerialize, goal recreate, or readback),
 * latches degraded state immediately and NEVER retries automatically.
 */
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

  constructor(private readonly deps: MemberSessionResetRunnerDeps) {}

  status(): MemberSessionResetExecutionStatus {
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
    try { this.deps.logger?.warn?.('a2a: member session reset degraded at %s (%s) for %s; automatic execution paused (no retry)', record.stage, record.reason ?? 'unknown', record.sessionId ?? 'host') } catch { /* logging must not throw */ }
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
          goalPreserved: false,
          goalRecreated: false,
          goalId: null,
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
      })
      if (reading.error !== undefined) {
        return this.latchDegraded(makeRecord({
          sessionId: null,
          status: 'degraded',
          stage: 'preflight',
          reason: 'candidate-scan-unreadable',
          operationId: null,
          forkId: null,
          goalPreserved: false,
          goalRecreated: false,
          goalId: null,
          nowMs: now(),
        }))
      }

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
          ...(this.deps.resolveAgent !== undefined ? { resolveAgent: this.deps.resolveAgent } : {}),
          goalsService: this.deps.goalsService(),
          ...(this.deps.createGoal !== undefined ? { createGoal: this.deps.createGoal } : {}),
        })
      } finally {
        this.inFlightSessionId = null
      }

      if (record.status === 'degraded') {
        return this.latchDegraded(record)
      }

      this.attemptsTotal += 1
      this.succeededTotal += 1
      this.lastAttempt = record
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
        goalPreserved: false,
        goalRecreated: false,
        goalId: null,
        nowMs: now(),
      }))
    }
  }
}
