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

export interface MemberSessionResetReading {
  readonly mode: 'read-only'
  readonly enabled: boolean
  readonly thresholds: {
    readonly logMiB: number
    readonly maxAgeHours: number
  }
  readonly capability: InplaceResetCapability
  readonly evaluatedAt: string
  /** Set only when a probe/scan threw; `/__dsh_a2a/state` stays HTTP 200 with degraded empty summary. */
  readonly error?: 'unreadable'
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
  options: { readonly ttlMs?: number; readonly nowMs?: () => number } = {},
): () => MemberSessionResetReading {
  const ttlMs = options.ttlMs ?? MEMBER_SESSION_RESET_CACHE_TTL_MS
  const nowMs = options.nowMs ?? Date.now
  let cached: { readonly at: number; readonly value: MemberSessionResetReading } | undefined
  return () => {
    const now = nowMs()
    if (cached !== undefined && ttlMs > 0 && now - cached.at < ttlMs) return cached.value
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
    cached = { at: now, value }
    return value
  }
}
