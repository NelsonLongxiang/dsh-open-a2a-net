// @vitest-environment node
/**
 * #990 Slice 1: unit tests for `@local/dsh-session-inplace-reset >= 0.13.8` capability/version probing
 * and strictly read-only member session reset candidate evaluation.
 */
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  collectMemberSessionResetReading,
  createCachedMemberSessionResetReader,
  evaluateMemberSessionResetCandidates,
  isVersionAtLeast,
  MEMBER_SESSION_RESET_CACHE_TTL_MS,
  MIN_INPLACE_RESET_VERSION,
  parseStrictSemver,
  probeInplaceResetCapability,
  readInstalledPackageVersion,
  type InplaceResetCapability,
  type MemberSessionResetProbe,
} from '../../src/superagent/host/member-session-reset.ts'
import { registerAdminFaces } from '../../src/faces/admin.ts'
import { LayoutStore } from '../../src/layout-store.ts'
import { TaskLedger } from '../../src/task-ledger.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const MIB = 1024 * 1024
const HOUR_MS = 3_600_000
const NOW_MS = Date.parse('2026-12-14T18:00:00.000Z')

function fullResetService(extra: Record<string, unknown> = {}) {
  return {
    sessionResetDryRun: vi.fn(),
    sessionResetExecute: vi.fn(),
    sessionResetRecoveryStatus: vi.fn(),
    ...extra,
  }
}

const CAP_OK: InplaceResetCapability = {
  available: true,
  service: 'sessionReset',
  version: '0.13.8',
  minVersion: MIN_INPLACE_RESET_VERSION,
}

function probe(over: Partial<MemberSessionResetProbe> = {}): MemberSessionResetProbe {
  return {
    sessionId: 'session-1111222233334444',
    teamId: '',
    teamCanvas: 'ops',
    openTickets: 0,
    pendingOutbox: 0,
    pendingDecisions: 0,
    executorBackgroundJobs: false,
    loaded: true,
    archived: false,
    sizeBytes: 60 * MIB,
    createdAtMs: NOW_MS - 30 * HOUR_MS,
    busy: false,
    shellJobsQuiet: true,
    queues: { queued: 0, steered: 0 },
    castQueued: 0,
    materializing: false,
    goalPhase: 'active',
    ...over,
  }
}

describe('#990 Slice 1: dsh-session-inplace-reset capability & version gate', () => {
  it('parses strict semver and enforces >= 0.13.8 fail-closed', () => {
    expect(parseStrictSemver('0.13.8')).toEqual({ major: 0, minor: 13, patch: 8 })
    expect(parseStrictSemver('0.13.8-rc.1')).toBeUndefined()
    expect(parseStrictSemver('v0.13.8')).toBeUndefined()
    expect(parseStrictSemver('')).toBeUndefined()
    expect(parseStrictSemver(null)).toBeUndefined()

    expect(isVersionAtLeast('0.13.7')).toBe(false)
    expect(isVersionAtLeast('0.12.99')).toBe(false)
    expect(isVersionAtLeast('0.13.8-beta.1')).toBe(false)
    expect(isVersionAtLeast('0.13.8')).toBe(true)
    expect(isVersionAtLeast('0.13.9')).toBe(true)
    expect(isVersionAtLeast('0.14.0')).toBe(true)
    expect(isVersionAtLeast('1.0.0')).toBe(true)
  })

  it('fails closed when service is absent, incomplete, version unknown, or version < 0.13.8', () => {
    expect(probeInplaceResetCapability({ service: undefined, packageVersion: '0.13.8' })).toEqual({
      available: false,
      service: 'sessionReset',
      version: null,
      minVersion: '0.13.8',
      reason: 'service-absent',
    })
    expect(probeInplaceResetCapability({ service: { sessionResetExecute: vi.fn() }, packageVersion: '0.13.8' })).toEqual({
      available: false,
      service: 'sessionReset',
      version: null,
      minVersion: '0.13.8',
      reason: 'service-incomplete',
    })
    // R4: missing sessionResetRecoveryStatus alone still fails closed as service-incomplete.
    expect(probeInplaceResetCapability({
      service: { sessionResetExecute: vi.fn(), sessionResetDryRun: vi.fn() },
      packageVersion: '0.13.8',
    })).toEqual({
      available: false,
      service: 'sessionReset',
      version: null,
      minVersion: '0.13.8',
      reason: 'service-incomplete',
    })
    expect(probeInplaceResetCapability({ service: fullResetService(), packageVersion: undefined })).toEqual({
      available: false,
      service: 'sessionReset',
      version: null,
      minVersion: '0.13.8',
      reason: 'version-unknown',
    })
    expect(probeInplaceResetCapability({ service: fullResetService(), packageVersion: '0.13.7' })).toEqual({
      available: false,
      service: 'sessionReset',
      version: '0.13.7',
      minVersion: '0.13.8',
      reason: 'version-too-old',
    })
    expect(probeInplaceResetCapability({ service: fullResetService(), packageVersion: '0.13.8' })).toEqual({
      available: true,
      service: 'sessionReset',
      version: '0.13.8',
      minVersion: '0.13.8',
    })
    expect(probeInplaceResetCapability({ service: fullResetService({ version: '0.14.1' }), packageVersion: '0.13.5' })).toEqual({
      available: true,
      service: 'sessionReset',
      version: '0.14.1',
      minVersion: '0.13.8',
    })
  })

  it('readInstalledPackageVersion ignores missing/corrupt files and reads valid package.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-pkg-ver-'))
    const corrupt = join(dir, 'corrupt.json')
    const valid = join(dir, 'package.json')
    writeFileSync(corrupt, '{bad-json')
    writeFileSync(valid, JSON.stringify({ name: '@local/dsh-session-inplace-reset', version: '0.13.8' }))
    expect(readInstalledPackageVersion([join(dir, 'missing.json'), corrupt, valid])).toBe('0.13.8')
    expect(readInstalledPackageVersion([join(dir, 'missing.json'), corrupt])).toBeUndefined()
  })
})

describe('#990 Slice 1: read-only member session reset candidate evaluation', () => {
  it('stays closed when disabled, thresholds are 0, or plugin capability is unavailable', () => {
    const disabled = evaluateMemberSessionResetCandidates({
      enabled: false,
      logMiB: 50,
      maxAgeHours: 24,
      capability: CAP_OK,
      nowMs: NOW_MS,
      members: [probe()],
    })
    expect(disabled.mode).toBe('read-only')
    expect(disabled.summary).toEqual({ totalMembers: 1, overThreshold: 1, idleAndEmpty: 1, eligible: 0 })
    expect(disabled.candidates[0]).toMatchObject({ eligible: false, blockedReasons: ['disabled'] })

    const noThresholds = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 0,
      maxAgeHours: 0,
      capability: CAP_OK,
      nowMs: NOW_MS,
      members: [probe()],
    })
    expect(noThresholds.summary.eligible).toBe(0)
    expect(noThresholds.candidates[0]?.blockedReasons).toContain('thresholds-disabled')

    const tooOld = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 0,
      capability: { available: false, service: 'sessionReset', version: '0.13.5', minVersion: '0.13.8', reason: 'version-too-old' },
      nowMs: NOW_MS,
      members: [probe()],
    })
    expect(tooOld.summary.eligible).toBe(0)
    expect(tooOld.candidates[0]?.blockedReasons).toEqual(['capability-unavailable:version-too-old'])
  })

  it('triggers on log-size OR age threshold and marks idle, empty-queue members with active/none/complete goals eligible', () => {
    const out = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      capability: CAP_OK,
      nowMs: NOW_MS,
      members: [
        probe({ sessionId: 'session-size-only', sizeBytes: 55 * MIB, createdAtMs: NOW_MS - 2 * HOUR_MS, goalPhase: 'none' }),
        probe({ sessionId: 'session-age-only', sizeBytes: 5 * MIB, createdAtMs: NOW_MS - 26 * HOUR_MS, goalPhase: 'complete' }),
        probe({ sessionId: 'session-both', sizeBytes: 80 * MIB, createdAtMs: NOW_MS - 48 * HOUR_MS, goalPhase: 'active' }),
        probe({ sessionId: 'session-below', sizeBytes: 10 * MIB, createdAtMs: NOW_MS - 4 * HOUR_MS }),
      ],
    })
    expect(out.summary).toEqual({ totalMembers: 4, overThreshold: 3, idleAndEmpty: 4, eligible: 3 })
    expect(out.candidates.map(c => c.sessionId)).toEqual([
      'session-both',
      'session-size-only',
      'session-age-only',
      'session-below',
    ])
    expect(out.candidates[0]).toMatchObject({ exceededThresholds: ['log-size', 'age'], eligible: true, blockedReasons: [] })
    expect(out.candidates[1]).toMatchObject({ exceededThresholds: ['log-size'], eligible: true, blockedReasons: [] })
    expect(out.candidates[2]).toMatchObject({ exceededThresholds: ['age'], eligible: true, blockedReasons: [] })
    expect(out.candidates[3]).toMatchObject({ exceededThresholds: [], eligible: false, blockedReasons: ['below-threshold'] })

    // R8 & R9: exact threshold equality (>=) triggers; 1 byte / 1 ms below does not.
    const boundary = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      capability: CAP_OK,
      nowMs: NOW_MS,
      members: [
        probe({ sessionId: 'session-exact-size', sizeBytes: 50 * MIB, createdAtMs: NOW_MS - 1_000 }),
        probe({ sessionId: 'session-just-under-size', sizeBytes: 50 * MIB - 1, createdAtMs: NOW_MS - 1_000 }),
        probe({ sessionId: 'session-exact-age', sizeBytes: 1, createdAtMs: NOW_MS - 24 * HOUR_MS }),
        probe({ sessionId: 'session-just-under-age', sizeBytes: 1, createdAtMs: NOW_MS - (24 * HOUR_MS - 1) }),
      ],
    })
    expect(boundary.candidates.find(c => c.sessionId === 'session-exact-size')).toMatchObject({ exceededThresholds: ['log-size'], eligible: true })
    expect(boundary.candidates.find(c => c.sessionId === 'session-just-under-size')).toMatchObject({ exceededThresholds: [], eligible: false })
    expect(boundary.candidates.find(c => c.sessionId === 'session-exact-age')).toMatchObject({ exceededThresholds: ['age'], eligible: true })
    expect(boundary.candidates.find(c => c.sessionId === 'session-just-under-age')).toMatchObject({ exceededThresholds: [], eligible: false })
  })

  it('enforces every idle, queue, workload, archive, loaded, and goal-phase fail-closed gate', () => {
    const cases: Array<[string, Partial<MemberSessionResetProbe>, string]> = [
      ['not-loaded', { loaded: false }, 'not-loaded'],
      ['archived', { archived: true }, 'archived'],
      ['busy', { busy: true }, 'busy'],
      ['busy-unknown', { busy: undefined }, 'busy-unknown'],
      ['shell-jobs', { shellJobsQuiet: false }, 'active-shell-jobs'],
      ['shell-unknown', { shellJobsQuiet: undefined }, 'shell-jobs-unknown'],
      ['exec-bg', { executorBackgroundJobs: true }, 'executor-background-jobs'],
      ['materializing', { materializing: true }, 'materializing'],
      ['queued', { queues: { queued: 1, steered: 0 } }, 'queue-non-empty'],
      ['steered', { queues: { queued: 0, steered: 1 } }, 'queue-non-empty'],
      ['queue-unknown', { queues: undefined }, 'queue-unknown'],
      ['cast-queued', { castQueued: 2 }, 'cast-queue-non-empty'],
      ['cast-unreadable', { castQueued: undefined }, 'cast-queue-unreadable'],
      ['open-tickets', { openTickets: 1 }, 'open-tickets'],
      ['pending-outbox', { pendingOutbox: 1 }, 'pending-outbox'],
      ['pending-decisions', { pendingDecisions: 1 }, 'pending-decisions'],
      ['goal-paused', { goalPhase: 'paused' }, 'goal-paused'],
      ['goal-blocked', { goalPhase: 'blocked' }, 'goal-blocked'],
      ['goal-unknown', { goalPhase: 'unknown' }, 'goal-unknown'],
    ]
    const out = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      capability: CAP_OK,
      nowMs: NOW_MS,
      members: cases.map(([id, over]) => probe({ sessionId: `session-${id}`, ...over })),
    })
    expect(out.summary.eligible).toBe(0)
    for (const [id, , reason] of cases) {
      const row = out.candidates.find(c => c.sessionId === `session-${id}`)
      expect(row?.eligible, id).toBe(false)
      expect(row?.blockedReasons, id).toContain(reason)
    }
  })

  it('collectMemberSessionResetReading never invokes reset execution and never leaks goal text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh990-collect-'))
    const pkgPath = join(dir, 'package.json')
    writeFileSync(pkgPath, JSON.stringify({ name: '@local/dsh-session-inplace-reset', version: '0.13.8' }))
    const svc = fullResetService()
    const goalSecret = 'CONFIDENTIAL_GOAL_OBJECTIVE_SHOULD_NOT_LEAK'
    const fakeAgent = {
      status: 'idle',
      session: { header: { createdAt: NOW_MS - 36 * HOUR_MS } },
    }
    const reading = collectMemberSessionResetReading({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      nowMs: () => NOW_MS,
      service: svc,
      packageVersionPaths: [pkgPath],
      workloads: () => [{
        sessionId: 'session-aaaa1111bbbb2222',
        teamId: '',
        teamCanvas: 'core',
        openTickets: 0,
        pendingOutbox: 0,
        pendingDecisions: 0,
        executorBackgroundJobs: false,
      }],
      logSizes: () => new Map([['session-aaaa1111bbbb2222', 64 * MIB]]),
      sessionOf: id => (id === 'session-aaaa1111bbbb2222' ? fakeAgent : undefined),
      archived: () => false,
      materializing: () => false,
      seatQueues: () => ({ queued: 0, steered: 0 }),
      jobsService: { list: () => [] },
      castQueueService: { castQueue: () => ({ ok: true, items: [] }) },
      goalsService: { get: () => ({ phase: 'active', objective: goalSecret }) },
    })

    expect(reading.mode).toBe('read-only')
    expect(reading.capability).toEqual({ available: true, service: 'sessionReset', version: '0.13.8', minVersion: '0.13.8' })
    expect(reading.summary).toEqual({ totalMembers: 1, overThreshold: 1, idleAndEmpty: 1, eligible: 1 })
    expect(reading.candidates[0]).toMatchObject({
      sessionId: 'session-aaaa1111bbbb2222',
      exceededThresholds: ['log-size', 'age'],
      idle: true,
      queuesEmpty: true,
      goalPhase: 'active',
      eligible: true,
      blockedReasons: [],
    })
    // Strictly read-only: none of the reset plugin's methods are called, and no goal text leaks into state.
    expect(svc.sessionResetExecute).not.toHaveBeenCalled()
    expect(svc.sessionResetDryRun).not.toHaveBeenCalled()
    expect(svc.sessionResetRecoveryStatus).not.toHaveBeenCalled()
    expect(JSON.stringify(reading)).not.toContain(goalSecret)
  })

  it('performs ZERO workloads/logSizes/session scans when disabled (enabled: false)', () => {
    const workloads = vi.fn(() => { throw new Error('must not be called when disabled') })
    const logSizes = vi.fn(() => { throw new Error('must not scan disk when disabled') })
    const sessionOf = vi.fn(() => undefined)
    const seatQueues = vi.fn(() => undefined)
    const reading = collectMemberSessionResetReading({
      enabled: false,
      logMiB: 50,
      maxAgeHours: 24,
      nowMs: () => NOW_MS,
      service: undefined,
      packageVersionPaths: [],
      workloads,
      logSizes,
      sessionOf,
      archived: () => false,
      materializing: () => false,
      seatQueues,
      jobsService: undefined,
      castQueueService: undefined,
      goalsService: undefined,
    })
    expect(reading).toMatchObject({
      mode: 'read-only',
      enabled: false,
      thresholds: { logMiB: 50, maxAgeHours: 24 },
      summary: { totalMembers: 0, overThreshold: 0, idleAndEmpty: 0, eligible: 0 },
      candidates: [],
    })
    expect(workloads).not.toHaveBeenCalled()
    expect(logSizes).not.toHaveBeenCalled()
    expect(sessionOf).not.toHaveBeenCalled()
    expect(seatQueues).not.toHaveBeenCalled()
  })

  it('caches/throttles repeated state polls via createCachedMemberSessionResetReader and isolates reader throws', () => {
    let clock = NOW_MS
    const read = vi.fn(() => collectMemberSessionResetReading({
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      nowMs: () => clock,
      service: undefined,
      packageVersionPaths: [],
      workloads: () => [],
      logSizes: () => new Map(),
      sessionOf: () => undefined,
      archived: () => false,
      materializing: () => false,
      seatQueues: () => undefined,
      jobsService: undefined,
      castQueueService: undefined,
      goalsService: undefined,
    }))
    const cached = createCachedMemberSessionResetReader(read, { ttlMs: MEMBER_SESSION_RESET_CACHE_TTL_MS, nowMs: () => clock })
    const first = cached()
    clock += 3_000
    const second = cached()
    clock += 20_000
    const third = cached()
    expect(read).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
    expect(third).toBe(first)
    clock += MEMBER_SESSION_RESET_CACHE_TTL_MS
    cached()
    expect(read).toHaveBeenCalledTimes(2)

    const throwingReader = createCachedMemberSessionResetReader(() => { throw new Error('unexpected') }, { nowMs: () => clock })
    expect(throwingReader()).toMatchObject({ mode: 'read-only', error: 'unreadable' })
  })

  it('degrades to error: unreadable when workloads or logSizes throws, and /__dsh_a2a/state stays HTTP 200', async () => {
    const baseDeps = {
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      nowMs: () => NOW_MS,
      service: undefined,
      packageVersionPaths: [],
      sessionOf: () => undefined,
      archived: () => false,
      materializing: () => false,
      seatQueues: () => undefined,
      jobsService: undefined,
      castQueueService: undefined,
      goalsService: undefined,
    }
    const workloadErr = collectMemberSessionResetReading({
      ...baseDeps,
      workloads: () => { throw new Error('store unavailable') },
      logSizes: () => new Map(),
    })
    expect(workloadErr).toMatchObject({ mode: 'read-only', enabled: true, error: 'unreadable', candidates: [] })

    const enoentErr = collectMemberSessionResetReading({
      ...baseDeps,
      workloads: () => [{
        sessionId: 'session-1', teamId: '', teamCanvas: 'ops',
        openTickets: 0, pendingOutbox: 0, pendingDecisions: 0, executorBackgroundJobs: false,
      }],
      logSizes: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    })
    expect(enoentErr).toMatchObject({ mode: 'read-only', enabled: true, error: 'unreadable', candidates: [] })

    // Real admin /__dsh_a2a/state handler stays HTTP 200 even if memberSessionReset callback throws.
    const routes = new Map<string, (req: unknown, res: unknown) => void>()
    const home = mkdtempSync(join(tmpdir(), 'gh990-admin-state-'))
    registerAdminFaces(
      { register: (row: { path: string; handler: (req: unknown, res: unknown) => void }) => { routes.set(row.path, row.handler); return () => {} } } as never,
      {
        ctx: { effect: (fn: () => unknown) => fn(), get: () => undefined, on: () => () => {} },
        config: { team: 'zone', peers: [], delegates: [], announce: false, isolated: false, sessionNodes: true, settlementAuth: 'observe', stateColdRowsTtlMs: 5_000 },
        logger: { info: () => {}, warn: () => {} },
        home,
        session: 'test-host',
        lanIp: '127.0.0.1',
        PLUGIN_VERSION: '0.8.10',
        indexUrl: import.meta.url,
        controlRoute: (fn: (req: unknown, res: unknown) => void) => fn,
        controlTrustedWithoutKey: () => true,
        readJsonBody: (_req: unknown, _res: unknown, use: (b: unknown) => void) => { use({}) },
        peerStore: { list: () => [] },
        peerLinkState: () => ({}),
        originClaimHeaders: () => ({}),
        refreshRemoteRows: async () => [],
        joinedSessions: { has: () => false, list: () => [], add: () => {}, remove: () => {}, isCorrupt: () => false },
        exposureStore: { get: () => undefined, list: () => [] },
        cliDeposits: { directoryRows: () => [], mailStats: () => ({ handles: 0, queued: 0, dropped: 0, truncated: 0 }) },
        canvasStore: { onChange: () => () => {}, hasTeam: () => false, list: () => [], teams: () => [] },
        layoutStore: new LayoutStore(join(home, 'canvas-layout.json')),
        taskLedger: new TaskLedger(join(home, 'tasks.json')),
        authorizationView: () => [],
        idempotencyStore: { size: () => 0, stats: () => ({}) },
        inFlightRoutes: [],
        recentActivity: [],
        teamAuditRing: [],
        reportRing: [],
        sessionNodes: new Map(),
        liveRoots: new Map(),
        mountSessionNode: () => {},
        coldJoinedIds: () => [],
        prewarmStatus: { state: 'idle', failed: [] },
        reconcileStatus: { rows: [] },
        id8: (s: string) => s.slice(0, 8),
        sessionLabelOf: (s: string) => s,
        sessionTeamOf: () => '',
        ownCanvasHandleOf: () => '',
        localSessionOfHandle: () => undefined,
        canvasTeamsOfSession: () => [],
        nodeMetadataOf: () => ({}),
        canvasTeamOf: () => undefined,
        archivedSessionFilter: () => () => false,
        pruneArchivedJoins: () => {},
        pruneCanvasMemberships: () => {},
        canvasMigrationState: () => ({}),
        a2aDirPrivacy: () => ({}),
        cardCache: new Map(),
        remoteRowsCache: { rows: [] },
        legacyInboundCount: 0,
        unboundInboundCount: 0,
        boundMissInboundCount: 0,
        boundMissRecent: [],
        claimRejectsInboundCount: 0,
        claimRejectsRecent: [],
        ownCardUrl: 'http://127.0.0.1:3080',
        ownCanvasFingerprint: '11223344',
        ownerSeatNames: {},
        ownerTeamScopeInfo: false,
        ownerTeamScopeRouting: false,
        ownerAnnounceRestartPending: false,
        memberSessionReset: () => { throw new Error('collector crashed') },
      } as never,
    )
    const stateRes = await new Promise<{ status: number; body: Record<string, unknown> }>(resolve => {
      let status = 0
      routes.get('/__dsh_a2a/state')!({ method: 'GET', url: '/__dsh_a2a/state', headers: {} }, {
        writeHead: (s: number) => { status = s },
        end: (text: string) => { resolve({ status, body: JSON.parse(text) as Record<string, unknown> }) },
      })
    })
    expect(stateRes.status).toBe(200)
    expect(stateRes.body.memberSessionReset).toEqual({ mode: 'read-only', error: 'unreadable' })
  })

  it('kills collector helper fail-closed branches (R20-R24): jobs throw/stopping, castQueue ok:false, unloaded goal, empty status', () => {
    const workload = (id: string) => ({
      sessionId: id, teamId: '', teamCanvas: 'ops',
      openTickets: 0, pendingOutbox: 0, pendingDecisions: 0, executorBackgroundJobs: false,
    })
    const agent = (status: unknown) => ({ status, session: { header: { createdAt: NOW_MS - 48 * HOUR_MS } } })
    const logSizes = () => new Map([
      ['s-jobs-throw', 60 * MIB],
      ['s-jobs-stop', 60 * MIB],
      ['s-cast-fail', 60 * MIB],
      ['s-unloaded', 60 * MIB],
      ['s-empty-status', 60 * MIB],
    ])
    const base = {
      enabled: true,
      logMiB: 50,
      maxAgeHours: 24,
      nowMs: () => NOW_MS,
      service: fullResetService({ version: '0.13.8' }),
      packageVersionPaths: [],
      logSizes,
      archived: () => false,
      materializing: () => false,
      seatQueues: () => ({ queued: 0, steered: 0 }),
      goalsService: { get: () => ({ phase: 'active' }) },
    }

    // R20: jobs.list throws -> shell-jobs-unknown
    const r20 = collectMemberSessionResetReading({
      ...base,
      workloads: () => [workload('s-jobs-throw')],
      sessionOf: () => agent('idle'),
      jobsService: { list: () => { throw new Error('jobs unreadable') } },
      castQueueService: { castQueue: () => ({ ok: true, items: [] }) },
    })
    expect(r20.candidates[0]?.blockedReasons).toContain('shell-jobs-unknown')
    expect(r20.candidates[0]?.eligible).toBe(false)

    // R21: job in 'stopping' status counts as active shell job
    const r21 = collectMemberSessionResetReading({
      ...base,
      workloads: () => [workload('s-jobs-stop')],
      sessionOf: () => agent('idle'),
      jobsService: { list: () => [{ owner: 's-jobs-stop', status: 'stopping' }] },
      castQueueService: { castQueue: () => ({ ok: true, items: [] }) },
    })
    expect(r21.candidates[0]?.blockedReasons).toContain('active-shell-jobs')
    expect(r21.candidates[0]?.eligible).toBe(false)

    // R22: castQueue returns { ok: false } -> cast-queue-unreadable
    const r22 = collectMemberSessionResetReading({
      ...base,
      workloads: () => [workload('s-cast-fail')],
      sessionOf: () => agent('idle'),
      jobsService: { list: () => [] },
      castQueueService: { castQueue: () => ({ ok: false }) },
    })
    expect(r22.candidates[0]?.blockedReasons).toContain('cast-queue-unreadable')
    expect(r22.candidates[0]?.eligible).toBe(false)

    // R23: unloaded session -> goalPhase: 'unknown' and goal-unknown
    const r23 = collectMemberSessionResetReading({
      ...base,
      workloads: () => [workload('s-unloaded')],
      sessionOf: () => undefined,
      jobsService: { list: () => [] },
      castQueueService: { castQueue: () => ({ ok: true, items: [] }) },
    })
    expect(r23.candidates[0]?.goalPhase).toBe('unknown')
    expect(r23.candidates[0]?.blockedReasons).toContain('goal-unknown')
    expect(r23.candidates[0]?.blockedReasons).toContain('not-loaded')

    // R24: empty status string -> busy-unknown
    const r24 = collectMemberSessionResetReading({
      ...base,
      workloads: () => [workload('s-empty-status')],
      sessionOf: () => agent(''),
      jobsService: { list: () => [] },
      castQueueService: { castQueue: () => ({ ok: true, items: [] }) },
    })
    expect(r24.candidates[0]?.blockedReasons).toContain('busy-unknown')
    expect(r24.candidates[0]?.eligible).toBe(false)
  })

  it('SuperagentHost.localMemberResetWorkloads excludes router, observers, and remote members (W1/W2)', () => {
    const home = mkdtempSync(join(tmpdir(), 'gh990-workloads-'))
    const presetOf = (id: string) =>
      id === 'session-router'
        ? 'superagent-router'
        : id === 'session-obs'
          ? 'superagent-observer'
          : 'superagent-member'
    const host = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team'
        ? { local: ['session-router', 'session-obs', 'session-m1', 'session-m2'], remote: [{ ref: 'peer/remote-m3@11223344', home: 'http://peer.example:3080' }] }
        : undefined,
      home,
      logger: { info: () => {}, warn: () => {} },
      presetOf,
      sessionLoaded: () => true,
      bootSettled: () => true,
      deliverToSession: () => true,
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
    } as never)
    expect(host.saveSettings({ canvas: 'team', router: 'session-router' }, () => true, presetOf)).toMatchObject({ ok: true })
    const rows = host.localMemberResetWorkloads('')
    expect(rows.map(r => r.sessionId)).toEqual(['session-m1', 'session-m2'])
    expect(rows.every(r => r.openTickets === 0 && r.pendingOutbox === 0 && r.pendingDecisions === 0)).toBe(true)
  })
})
