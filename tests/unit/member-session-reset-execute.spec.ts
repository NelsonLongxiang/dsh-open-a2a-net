// @vitest-environment node
/**
 * #990 Slice 2: in-place member session reset execution over Slice 1 candidate evaluation.
 * Covers:
 * 1. Success path (snapshot active goal -> sessionResetExecute -> rematerialize -> goals/create -> readback verify;
 *    and no-goal / complete-goal sessions without invoking goals/create).
 * 2. Goal recreation & readback failure paths (pre-reset snapshot failure, post-reset rematerialize failure,
 *    goals/create throw/empty, readback mismatch/throw) -> stop in place, mark degraded, NEVER retry.
 * 3. Plugin absent / incomplete / version-too-old -> fail-closed degraded, zero session touches, NEVER retry.
 * 4. Default-off gate, ineligible candidate skipping, preflight/reset failures, and single-flight lock.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  createCachedMemberSessionResetReader,
  evaluateMemberSessionResetCandidates,
  executeMemberSessionReset,
  MEMBER_SESSION_RESET_MIN_COOLDOWN_MS,
  MemberSessionResetRunner,
  RESET_SESSION_HISTORY_CAP,
  type GoalsServiceLike,
  type InplaceResetServiceLike,
  type MemberSessionResetRunnerDeps,
  type MemberSessionResetWorkload,
} from '../../src/superagent/host/member-session-reset.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
function makeTempDir(): string {
  const base = join(REPO_ROOT, 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'gh990-reset-exec-'))
}

const NOW = Date.parse('2026-12-14T20:00:00.000Z')
const HOUR_MS = 3_600_000
const SESSION_ID = 'session-12345678-aaaa-bbbb-cccc-000000000001'
const SHORT_ID = '12345678'
const MIB = 1024 * 1024

interface FakeAgent {
  readonly id: string
  readonly generation: number
  readonly status: 'idle' | 'running'
  readonly session: { readonly header: { readonly createdAt: number } }
}

function makeAgent(generation = 1, status: 'idle' | 'running' = 'idle'): FakeAgent {
  return { id: SESSION_ID, generation, status, session: { header: { createdAt: NOW - 48 * 3_600_000 } } }
}

function makeWorkload(over: Partial<MemberSessionResetWorkload> = {}): MemberSessionResetWorkload {
  return {
    sessionId: SESSION_ID,
    teamId: 'primary',
    teamCanvas: 'team-a',
    openTickets: 0,
    pendingOutbox: 0,
    pendingDecisions: 0,
    executorBackgroundJobs: false,
    ...over,
  }
}

function makeHarness(opts: {
  readonly enabled?: boolean
  readonly execute?: boolean
  readonly logMiB?: number
  readonly maxAgeHours?: number
  readonly logBytes?: number
  readonly nowMs?: () => number
  readonly statePath?: string
  readonly service?: unknown
  readonly initialGoal?: { readonly id?: string; readonly objective: string; readonly maxGoalRounds: number; readonly phase: string } | undefined
  readonly goalCreateMode?: 'remoteExportCreate' | 'create' | 'throw' | 'empty' | 'missing'
  readonly readbackOverride?: ((agent: FakeAgent) => unknown) | 'throw' | 'mismatch-objective' | 'mismatch-rounds' | 'mismatch-phase' | 'mismatch-id' | 'empty'
  readonly resolveOverride?: 'ok' | 'error' | 'empty' | 'throw' | 'missing'
  readonly resetOverride?: 'ok' | 'throw' | 'unverified' | 'release-warning' | 'same-id-false' | 'wrong-session-id'
  readonly dryRunOverride?: 'ok' | 'blocked' | 'throw' | 'turn-busy' | 'enqueue-message'
  readonly recoveryOverride?: 'clear' | 'pending' | 'throw' | 'missing-operations' | 'missing-issues'
  readonly workloads?: readonly MemberSessionResetWorkload[]
  readonly busy?: boolean
} = {}) {
  let liveAgent: FakeAgent | undefined = makeAgent(1, opts.busy ? 'running' : 'idle')
  let queuedCount = 0
  const goalByAgent = new WeakMap<FakeAgent, Record<string, unknown>>()
  if (opts.initialGoal !== undefined && liveAgent !== undefined) {
    goalByAgent.set(liveAgent, { id: 'goal-old-1', revision: 1, ...opts.initialGoal })
  }

  const events: string[] = []
  const sessionResetDryRun = vi.fn(async (id: string) => {
    events.push(`dryRun:${id}`)
    if (opts.dryRunOverride === 'throw') throw new Error('dry run crash')
    if (opts.dryRunOverride === 'blocked') return { ok: true, canReset: false, blockedReason: 'busy' }
    if (opts.dryRunOverride === 'turn-busy' && liveAgent !== undefined) {
      liveAgent = { ...liveAgent, status: 'running' }
    }
    if (opts.dryRunOverride === 'enqueue-message') {
      queuedCount = 1
    }
    return { ok: true, canReset: true }
  })
  const sessionResetRecoveryStatus = vi.fn(async (id: string) => {
    events.push(`recovery:${id}`)
    if (opts.recoveryOverride === 'throw') throw new Error('recovery crash')
    if (opts.recoveryOverride === 'pending') return { operations: [{ id: 'op-pending' }], issues: [] }
    if (opts.recoveryOverride === 'missing-operations') return { issues: [] }
    if (opts.recoveryOverride === 'missing-issues') return { operations: [] }
    return { operations: [], issues: [] }
  })
  const sessionResetExecute = vi.fn(async (req: { readonly sessionId: string; readonly confirmShortId: string }) => {
    events.push(`execute:${req.sessionId}:${req.confirmShortId}`)
    if (opts.resetOverride === 'throw') throw new Error('disk full')
    if (opts.resetOverride === 'unverified') return { ok: true, phase: 'DONE', verified: false, sameId: true, sessionId: req.sessionId }
    if (opts.resetOverride === 'same-id-false') {
      return { ok: true, phase: 'DONE', verified: true, sameId: false, sessionId: req.sessionId, operationId: 'op-e1', forkId: 'fork-e1' }
    }
    if (opts.resetOverride === 'wrong-session-id') {
      return { ok: true, phase: 'DONE', verified: true, sameId: true, sessionId: 'session-99999999-other-session-id', operationId: 'op-e9', forkId: 'fork-e9' }
    }
    // Simulate dsh-session-inplace-reset >= 0.13.8 releasing the live runtime on commit (goals cleared in fresh log).
    liveAgent = undefined
    return {
      ok: true,
      phase: 'DONE',
      verified: true,
      sameId: true,
      sessionId: req.sessionId,
      operationId: 'op-reset-001',
      forkId: 'session-fork-backup-001',
      ...(opts.resetOverride === 'release-warning' ? { releaseWarning: 'runtime not released' } : {}),
    }
  })

  const defaultService: InplaceResetServiceLike = {
    version: '0.13.8',
    sessionResetDryRun,
    sessionResetRecoveryStatus,
    sessionResetExecute,
  }

  const goalGet = vi.fn((agent: unknown) => {
    const a = agent as FakeAgent
    events.push(`goals.get:gen${String(a.generation)}`)
    if (a.generation >= 2 && opts.readbackOverride !== undefined) {
      if (opts.readbackOverride === 'throw') throw new Error('projection corrupt')
      if (opts.readbackOverride === 'empty') return undefined
      if (typeof opts.readbackOverride === 'function') return opts.readbackOverride(a)
      const stored = goalByAgent.get(a) ?? {}
      if (opts.readbackOverride === 'mismatch-objective') return { ...stored, objective: 'different objective' }
      if (opts.readbackOverride === 'mismatch-rounds') return { ...stored, maxGoalRounds: 999 }
      if (opts.readbackOverride === 'mismatch-phase') return { ...stored, phase: 'paused' }
      if (opts.readbackOverride === 'mismatch-id') return { ...stored, id: 'goal-wrong-id' }
    }
    return goalByAgent.get(a) as Record<string, unknown> | undefined
  })

  const goalCreateSpy = vi.fn((agent: unknown, req: { readonly objective: string; readonly maxGoalRounds: number }) => {
    const a = agent as FakeAgent
    events.push(`goals/create:gen${String(a.generation)}:${req.objective}:${String(req.maxGoalRounds)}`)
    if (opts.goalCreateMode === 'throw') throw new Error('goals/create failed')
    if (opts.goalCreateMode === 'empty') return undefined
    const view = { id: 'goal-new-2', revision: 1, objective: req.objective, maxGoalRounds: req.maxGoalRounds, phase: 'active' }
    goalByAgent.set(a, view)
    return opts.goalCreateMode === 'create' ? view : { ref: { id: view.id, revision: view.revision } }
  })

  const goalsService: GoalsServiceLike = {
    get: goalGet,
    ...(opts.goalCreateMode === 'missing'
      ? {}
      : opts.goalCreateMode === 'create'
        ? { create: goalCreateSpy }
        : { remoteExportCreate: goalCreateSpy }),
  }

  const resolveAgent = opts.resolveOverride === 'missing'
    ? undefined
    : vi.fn(async (id: string) => {
        events.push(`resolveAgent:${id}`)
        if (opts.resolveOverride === 'throw') throw new Error('resolve crash')
        if (opts.resolveOverride === 'error') return { error: { message: 'replay failed' } }
        if (opts.resolveOverride === 'empty') return {}
        liveAgent = makeAgent(2, 'idle')
        return { agent: liveAgent }
      })

  const onAttempt = vi.fn()
  const logger = { info: vi.fn(), warn: vi.fn() }
  const runnerDeps: MemberSessionResetRunnerDeps = {
    enabled: () => opts.enabled ?? true,
    execute: () => opts.execute ?? true,
    logMiB: () => opts.logMiB ?? 20,
    maxAgeHours: () => opts.maxAgeHours ?? 24,
    nowMs: opts.nowMs ?? (() => NOW),
    ...(opts.statePath !== undefined ? { statePath: opts.statePath } : {}),
    service: () => ('service' in opts ? opts.service : defaultService),
    packageVersionPaths: () => [],
    workloads: () => opts.workloads ?? [makeWorkload()],
    logSizes: () => new Map([[SESSION_ID, opts.logBytes ?? 30 * MIB]]),
    sessionOf: id => (id === SESSION_ID ? liveAgent : undefined),
    archived: () => false,
    materializing: () => false,
    seatQueues: () => ({ queued: queuedCount, steered: 0 }),
    jobsService: () => ({ list: () => [] }),
    castQueueService: () => undefined,
    goalsService: () => goalsService,
    ...(resolveAgent !== undefined ? { resolveAgent } : {}),
    logger,
    onAttempt,
  }

  return {
    runner: new MemberSessionResetRunner(runnerDeps),
    runnerDeps,
    events,
    sessionResetDryRun,
    sessionResetRecoveryStatus,
    sessionResetExecute,
    goalGet,
    goalCreateSpy,
    resolveAgent,
    onAttempt,
    logger,
    getLiveAgent: () => liveAgent,
  }
}

describe('#990 Slice 2: member session in-place reset execution', () => {
  it('succeeds end-to-end: snapshots active goal, executes sessionReset, rematerializes, calls goals/create, and verifies readback', async () => {
    const h = makeHarness({
      initialGoal: { id: 'goal-old-1', objective: 'Keep backlog green', maxGoalRounds: 128, phase: 'active' },
    })

    const res = await h.runner.runOnce()
    expect(res).toMatchObject({
      ran: true,
      outcome: 'succeeded',
      record: {
        sessionId: SESSION_ID,
        status: 'succeeded',
        stage: 'done',
        reason: null,
        operationId: 'op-reset-001',
        forkId: 'session-fork-backup-001',
        goalSnapshotTaken: true,
        goalRecreated: true,
        goalId: 'goal-new-2',
        recoveryHint: null,
      },
    })
    expect(h.sessionResetExecute).toHaveBeenCalledWith({ sessionId: SESSION_ID, confirmShortId: SHORT_ID })
    expect(h.goalCreateSpy).toHaveBeenCalledTimes(1)
    expect(h.goalCreateSpy).toHaveBeenCalledWith(h.getLiveAgent(), { objective: 'Keep backlog green', maxGoalRounds: 128 })
    expect(h.events).toEqual([
      'goals.get:gen1',
      `recovery:${SESSION_ID}`,
      `dryRun:${SESSION_ID}`,
      'goals.get:gen1',
      `execute:${SESSION_ID}:${SHORT_ID}`,
      `resolveAgent:${SESSION_ID}`,
      'goals/create:gen2:Keep backlog green:128',
      'goals.get:gen2',
    ])
    expect(h.runner.status()).toMatchObject({
      degraded: false,
      degradedStage: null,
      degradedReason: null,
      attemptsTotal: 1,
      succeededTotal: 1,
      failedTotal: 0,
      degradedSessions: [],
      lastResetAtBySession: { [SESSION_ID]: new Date(NOW).toISOString() },
    })
    expect(h.onAttempt).toHaveBeenCalledTimes(1)

    // Subsequent sweep immediately after success must NOT re-reset the same session (cooldown blocks loop).
    expect(await h.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(h.sessionResetExecute).toHaveBeenCalledTimes(1)
    expect(h.goalCreateSpy).toHaveBeenCalledTimes(1)
  })

  it('succeeds via direct goals.create when remoteExportCreate is absent, and succeeds without goals/create when session has no active goal', async () => {
    const direct = makeHarness({
      initialGoal: { objective: 'Monitor PRs', maxGoalRounds: 64, phase: 'active' },
      goalCreateMode: 'create',
    })
    const directRes = await direct.runner.runOnce()
    expect(directRes).toMatchObject({ ran: true, outcome: 'succeeded', record: { goalRecreated: true, goalId: 'goal-new-2' } })

    const noGoal = makeHarness({ initialGoal: undefined })
    const noGoalRes = await noGoal.runner.runOnce()
    expect(noGoalRes).toMatchObject({
      ran: true,
      outcome: 'succeeded',
      record: { goalSnapshotTaken: false, goalRecreated: false, goalId: null, recoveryHint: null },
    })
    expect(noGoal.goalCreateSpy).not.toHaveBeenCalled()
    expect(noGoal.resolveAgent).not.toHaveBeenCalled()

    const completeGoal = makeHarness({
      initialGoal: { objective: 'Finished task', maxGoalRounds: 32, phase: 'complete' },
    })
    const completeRes = await completeGoal.runner.runOnce()
    expect(completeRes).toMatchObject({
      ran: true,
      outcome: 'succeeded',
      record: { goalSnapshotTaken: false, goalRecreated: false, goalId: null, recoveryHint: null },
    })
    expect(completeGoal.goalCreateSpy).not.toHaveBeenCalled()
  })

  it('goal recreation failure: stops in place, marks degraded with forkId recoveryHint, and NEVER retries on subsequent sweeps', async () => {
    const h = makeHarness({
      initialGoal: { objective: 'Critical standing goal', maxGoalRounds: 256, phase: 'active' },
      goalCreateMode: 'throw',
    })

    const first = await h.runner.runOnce()
    expect(first).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: {
        sessionId: SESSION_ID,
        status: 'degraded',
        stage: 'goal-recreate',
        reason: 'goal-recreate-failed',
        operationId: 'op-reset-001',
        forkId: 'session-fork-backup-001',
        goalSnapshotTaken: true,
        goalRecreated: false,
      },
    })
    expect(first.ran && first.record.recoveryHint).toContain('session-fork-backup-001')
    expect(h.runner.status()).toMatchObject({
      degraded: true,
      degradedStage: 'goal-recreate',
      degradedReason: 'goal-recreate-failed',
      attemptsTotal: 1,
      succeededTotal: 0,
      failedTotal: 1,
      degradedSessions: [SESSION_ID],
    })

    // Subsequent sweep must stop immediately without retrying reset or goals/create.
    const second = await h.runner.runOnce()
    expect(second).toEqual({ ran: false, outcome: 'degraded-stopped', reason: 'goal-recreate-failed' })
    expect(h.sessionResetExecute).toHaveBeenCalledTimes(1)
    expect(h.goalCreateSpy).toHaveBeenCalledTimes(1)
  })

  it('goal readback verification failure (mismatch or throw) and post-reset rematerialize failure all degrade and never retry', async () => {
    for (const [mode, expectedReason] of [
      ['empty', 'goal-verify-mismatch'],
      ['mismatch-objective', 'goal-verify-mismatch'],
      ['mismatch-rounds', 'goal-verify-mismatch'],
      ['mismatch-phase', 'goal-verify-mismatch'],
      ['mismatch-id', 'goal-verify-mismatch'],
      ['throw', 'goal-readback-failed'],
    ] as const) {
      const h = makeHarness({
        initialGoal: { objective: 'Verify me', maxGoalRounds: 64, phase: 'active' },
        readbackOverride: mode,
      })
      const res = await h.runner.runOnce()
      expect(res, mode).toMatchObject({
        ran: true,
        outcome: 'degraded',
        record: { status: 'degraded', stage: 'goal-verify', reason: expectedReason, goalSnapshotTaken: true, goalRecreated: false },
      })
      expect(res.ran && res.record.recoveryHint).toContain('session-fork-backup-001')
      expect(await h.runner.runOnce(), `${mode} no retry`).toMatchObject({ ran: false, outcome: 'degraded-stopped' })
      expect(h.sessionResetExecute).toHaveBeenCalledTimes(1)
    }

    for (const resolveMode of ['error', 'empty', 'throw'] as const) {
      const h = makeHarness({
        initialGoal: { objective: 'Need rematerialize', maxGoalRounds: 64, phase: 'active' },
        resolveOverride: resolveMode,
      })
      const res = await h.runner.runOnce()
      expect(res, resolveMode).toMatchObject({
        ran: true,
        outcome: 'degraded',
        record: { status: 'degraded', stage: 'session-rematerialize', goalSnapshotTaken: true, goalRecreated: false },
      })
      expect(res.ran && res.record.recoveryHint).toContain('session-fork-backup-001')
      expect(h.goalCreateSpy).not.toHaveBeenCalled()
      expect(await h.runner.runOnce()).toMatchObject({ ran: false, outcome: 'degraded-stopped' })
      expect(h.sessionResetExecute).toHaveBeenCalledTimes(1)
    }
  })

  it('refuses before calling sessionResetExecute when active goal cannot be recreated or rematerialized', async () => {
    const noCreate = makeHarness({
      initialGoal: { objective: 'Cannot lose this', maxGoalRounds: 64, phase: 'active' },
      goalCreateMode: 'missing',
    })
    expect(await noCreate.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'goal-snapshot', reason: 'goals-create-unavailable', goalSnapshotTaken: true, recoveryHint: null },
    })
    expect(noCreate.sessionResetExecute).not.toHaveBeenCalled()

    const noResolve = makeHarness({
      initialGoal: { objective: 'Cannot rematerialize', maxGoalRounds: 64, phase: 'active' },
      resolveOverride: 'missing',
    })
    expect(await noResolve.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'goal-snapshot', reason: 'session-resolve-unavailable', goalSnapshotTaken: true, recoveryHint: null },
    })
    expect(noResolve.sessionResetExecute).not.toHaveBeenCalled()
  })

  it('plugin absent / incomplete / version too old: fails closed, degrades, touches nothing, and never retries', async () => {
    const absent = makeHarness({ service: undefined })
    expect(await absent.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { sessionId: null, status: 'degraded', stage: 'capability', reason: 'service-absent' },
    })
    expect(absent.runner.status()).toMatchObject({ degraded: true, degradedStage: 'capability', degradedReason: 'service-absent', failedTotal: 1 })
    expect(await absent.runner.runOnce()).toEqual({ ran: false, outcome: 'degraded-stopped', reason: 'service-absent' })
    expect(absent.goalCreateSpy).not.toHaveBeenCalled()

    const incomplete = makeHarness({ service: { version: '0.13.8', sessionResetDryRun: () => ({}) } })
    expect(await incomplete.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'capability', reason: 'service-incomplete' },
    })

    const tooOld = makeHarness({
      service: {
        version: '0.13.7',
        sessionResetDryRun: vi.fn(),
        sessionResetRecoveryStatus: vi.fn(),
        sessionResetExecute: vi.fn(),
      },
    })
    expect(await tooOld.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'capability', reason: 'version-too-old' },
    })
  })

  it('default-off gate skips with zero side effects; ineligible candidates are skipped without degrading; preflight/reset errors degrade without retry', async () => {
    const offExecute = makeHarness({ enabled: true, execute: false })
    expect(await offExecute.runner.runOnce()).toEqual({ ran: false, outcome: 'skipped', reason: 'disabled' })
    expect(offExecute.sessionResetExecute).not.toHaveBeenCalled()
    expect(offExecute.runner.status().degraded).toBe(false)

    const offEnabled = makeHarness({ enabled: false, execute: true })
    expect(await offEnabled.runner.runOnce()).toEqual({ ran: false, outcome: 'skipped', reason: 'disabled' })
    expect(offEnabled.sessionResetExecute).not.toHaveBeenCalled()

    const busy = makeHarness({ busy: true })
    expect(await busy.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(busy.sessionResetExecute).not.toHaveBeenCalled()
    expect(busy.runner.status().degraded).toBe(false)

    const pendingRec = makeHarness({ recoveryOverride: 'pending' })
    expect(await pendingRec.runner.runOnce()).toMatchObject({ ran: true, outcome: 'degraded', record: { stage: 'preflight', reason: 'pending-recovery' } })
    expect(pendingRec.sessionResetExecute).not.toHaveBeenCalled()

    const dryBlocked = makeHarness({ dryRunOverride: 'blocked' })
    expect(await dryBlocked.runner.runOnce()).toMatchObject({ ran: true, outcome: 'degraded', record: { stage: 'preflight', reason: 'dry-run-blocked' } })
    expect(dryBlocked.sessionResetExecute).not.toHaveBeenCalled()

    const resetThrow = makeHarness({ resetOverride: 'throw', initialGoal: { objective: 'Stay safe', maxGoalRounds: 32, phase: 'active' } })
    expect(await resetThrow.runner.runOnce()).toMatchObject({ ran: true, outcome: 'degraded', record: { stage: 'session-reset', reason: 'session-reset-failed' } })
    expect(resetThrow.goalCreateSpy).not.toHaveBeenCalled()
    expect(await resetThrow.runner.runOnce()).toMatchObject({ ran: false, outcome: 'degraded-stopped' })

    const releaseWarn = makeHarness({ resetOverride: 'release-warning', initialGoal: { objective: 'Warn test', maxGoalRounds: 32, phase: 'active' } })
    expect(await releaseWarn.runner.runOnce()).toMatchObject({ ran: true, outcome: 'degraded', record: { stage: 'session-reset', reason: 'runtime-not-released' } })
    expect(releaseWarn.goalCreateSpy).not.toHaveBeenCalled()

    const badId = await executeMemberSessionReset('not-a-session', {
      service: { version: '0.13.8', sessionResetDryRun: vi.fn(), sessionResetRecoveryStatus: vi.fn(), sessionResetExecute: vi.fn() },
      packageVersionPaths: [],
      sessionOf: () => undefined,
      goalsService: undefined,
    })
    expect(badId).toMatchObject({ status: 'degraded', stage: 'preflight', reason: 'invalid-session-id' })
  })

  it('single-flight lock prevents overlapping reset executions while one is in flight', async () => {
    let releaseExecute!: () => void
    let markEntered!: () => void
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    const blockingService: InplaceResetServiceLike = {
      version: '0.13.8',
      sessionResetDryRun: async () => ({ ok: true, canReset: true }),
      sessionResetRecoveryStatus: async () => ({ operations: [], issues: [] }),
      sessionResetExecute: vi.fn(async req => {
        markEntered()
        await new Promise<void>(resolve => { releaseExecute = resolve })
        return { ok: true, phase: 'DONE', verified: true, sameId: true, sessionId: req.sessionId, operationId: 'op-1', forkId: 'fork-1' }
      }),
    }
    const h = makeHarness({ service: blockingService, initialGoal: undefined })
    const firstPromise = h.runner.runOnce()
    await entered
    expect(h.runner.status().inFlightSessionId).toBe(SESSION_ID)
    expect(await h.runner.runOnce()).toEqual({ ran: false, outcome: 'skipped', reason: 'in-flight' })
    releaseExecute()
    expect(await firstPromise).toMatchObject({ ran: true, outcome: 'succeeded' })
    expect(h.runner.status().inFlightSessionId).toBeNull()
  })

  it('enforces per-session cooldown and persists both cooldown and degraded latch across restarts', async () => {
    const dir = makeTempDir()
    const cooldownStatePath = join(dir, 'cooldown-state.json')
    let clock = NOW

    // Age-only policy (logMiB=0, maxAgeHours=24); sameId reset preserves old header.createdAt (NOW - 48h).
    const firstBoot = makeHarness({
      logMiB: 0,
      maxAgeHours: 24,
      nowMs: () => clock,
      statePath: cooldownStatePath,
      initialGoal: { objective: 'Age policy goal', maxGoalRounds: 32, phase: 'active' },
    })
    expect(await firstBoot.runner.runOnce()).toMatchObject({ ran: true, outcome: 'succeeded' })
    expect(firstBoot.sessionResetExecute).toHaveBeenCalledTimes(1)

    // 5 minutes later in same process: cooldown + effective age from lastResetAt block repeat reset.
    clock = NOW + 5 * 60_000
    expect(await firstBoot.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(firstBoot.sessionResetExecute).toHaveBeenCalledTimes(1)

    // Simulated process restart 12 hours later: fresh runner loads persisted cooldown and STILL does not reset.
    clock = NOW + 12 * HOUR_MS
    const secondBoot = makeHarness({
      logMiB: 0,
      maxAgeHours: 24,
      nowMs: () => clock,
      statePath: cooldownStatePath,
      initialGoal: { objective: 'Age policy goal', maxGoalRounds: 32, phase: 'active' },
    })
    expect(secondBoot.runner.lastResetAtOf(SESSION_ID)).toBe(NOW)
    expect(await secondBoot.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(secondBoot.sessionResetExecute).not.toHaveBeenCalled()

    // Once full 24h duration threshold has elapsed since lastResetAt, session becomes eligible again.
    clock = NOW + 24 * HOUR_MS
    expect(await secondBoot.runner.runOnce()).toMatchObject({ ran: true, outcome: 'succeeded' })
    expect(secondBoot.sessionResetExecute).toHaveBeenCalledTimes(1)

    // Log-size-only policy (maxAgeHours=0) enforces MEMBER_SESSION_RESET_MIN_COOLDOWN_MS (1h).
    let logClock = NOW
    const logOnly = makeHarness({ logMiB: 20, maxAgeHours: 0, logBytes: 30 * MIB, nowMs: () => logClock })
    expect(await logOnly.runner.runOnce()).toMatchObject({ ran: true, outcome: 'succeeded' })
    logClock = NOW + MEMBER_SESSION_RESET_MIN_COOLDOWN_MS - 1
    expect(await logOnly.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })

    // Degraded latch persists across process restarts (never retries after restart).
    const degradedPath = join(dir, 'degraded-state.json')
    const failBoot = makeHarness({
      statePath: degradedPath,
      initialGoal: { objective: 'Must not retry after restart', maxGoalRounds: 32, phase: 'active' },
      goalCreateMode: 'throw',
    })
    expect(await failBoot.runner.runOnce()).toMatchObject({ ran: true, outcome: 'degraded', record: { reason: 'goal-recreate-failed' } })

    const restartedAfterFail = makeHarness({
      statePath: degradedPath,
      initialGoal: { objective: 'Must not retry after restart', maxGoalRounds: 32, phase: 'active' },
    })
    expect(restartedAfterFail.runner.status()).toMatchObject({
      degraded: true,
      degradedStage: 'goal-recreate',
      degradedReason: 'goal-recreate-failed',
      degradedSessions: [SESSION_ID],
    })
    expect(await restartedAfterFail.runner.runOnce()).toEqual({ ran: false, outcome: 'degraded-stopped', reason: 'goal-recreate-failed' })
    expect(restartedAfterFail.sessionResetExecute).not.toHaveBeenCalled()

    // Corrupt persisted state file fails closed (degraded, zero retries).
    const corruptPath = join(dir, 'corrupt-state.json')
    writeFileSync(corruptPath, '{not valid json', 'utf8')
    const corruptRunner = makeHarness({ statePath: corruptPath })
    expect(corruptRunner.runner.status()).toMatchObject({ degraded: true, degradedReason: 'state-file-corrupt' })
    expect(await corruptRunner.runner.runOnce()).toEqual({ ran: false, outcome: 'degraded-stopped', reason: 'state-file-corrupt' })
    expect(corruptRunner.sessionResetExecute).not.toHaveBeenCalled()
  })

  it('kills critical-path mutations: E1 (sameId), E9 (sessionId mismatch), E4 (missing recovery fields), E10 (empty objective), E11 (cache version), E3 (paused goal), E7 (degradedSessions)', async () => {
    // E1: sameId !== true must degrade at session-reset and never recreate goal.
    const e1 = makeHarness({
      initialGoal: { objective: 'Keep me', maxGoalRounds: 32, phase: 'active' },
      resetOverride: 'same-id-false',
    })
    expect(await e1.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'session-reset', reason: 'session-reset-unverified' },
    })
    expect(e1.goalCreateSpy).not.toHaveBeenCalled()

    // E9: mismatched returned sessionId must degrade at session-reset and never recreate goal.
    const e9 = makeHarness({
      initialGoal: { objective: 'Keep me', maxGoalRounds: 32, phase: 'active' },
      resetOverride: 'wrong-session-id',
    })
    expect(await e9.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'session-reset', reason: 'session-reset-unverified' },
    })
    expect(e9.goalCreateSpy).not.toHaveBeenCalled()

    // E4: recoveryStatus missing `operations` or `issues` must fail closed (never call sessionResetExecute).
    const e4MissingOps = makeHarness({ recoveryOverride: 'missing-operations' })
    expect(await e4MissingOps.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'preflight', reason: 'pending-recovery' },
    })
    expect(e4MissingOps.sessionResetExecute).not.toHaveBeenCalled()

    const e4MissingIssues = makeHarness({ recoveryOverride: 'missing-issues' })
    expect(await e4MissingIssues.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'preflight', reason: 'pending-recovery' },
    })
    expect(e4MissingIssues.sessionResetExecute).not.toHaveBeenCalled()

    // E10: active goal with blank objective or invalid maxGoalRounds must fail closed before sessionResetExecute.
    const e10BlankObj = makeHarness({
      initialGoal: { objective: '   ', maxGoalRounds: 32, phase: 'active' },
    })
    expect(await e10BlankObj.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'goal-snapshot', reason: 'goal-snapshot-invalid' },
    })
    expect(e10BlankObj.sessionResetExecute).not.toHaveBeenCalled()

    const e10BadRounds = makeHarness({
      initialGoal: { objective: 'Valid text', maxGoalRounds: 0, phase: 'active' },
    })
    expect(await e10BadRounds.runner.runOnce()).toMatchObject({
      ran: true,
      outcome: 'degraded',
      record: { stage: 'goal-snapshot', reason: 'goal-snapshot-invalid' },
    })
    expect(e10BadRounds.sessionResetExecute).not.toHaveBeenCalled()

    // E11: createCachedMemberSessionResetReader invalidates immediately when version() advances within TTL.
    let cacheNow = NOW
    let cacheVer = 0
    let reads = 0
    const cached = createCachedMemberSessionResetReader(
      () => {
        reads += 1
        return evaluateMemberSessionResetCandidates({
          enabled: true,
          logMiB: 20,
          maxAgeHours: 24,
          capability: { available: true, service: 'sessionReset', version: '0.13.8', minVersion: '0.13.8' },
          nowMs: cacheNow,
          members: [],
        })
      },
      { ttlMs: 30_000, nowMs: () => cacheNow, version: () => cacheVer },
    )
    cached()
    cacheNow += 5_000
    cached()
    expect(reads).toBe(1)
    cacheVer += 1
    cached()
    expect(reads).toBe(2)

    // E3: direct call to exported executeMemberSessionReset rejects paused / blocked goal before reset.
    for (const phase of ['paused', 'blocked'] as const) {
      const execSpy = vi.fn()
      const res = await executeMemberSessionReset(SESSION_ID, {
        service: {
          version: '0.13.8',
          sessionResetRecoveryStatus: async () => ({ operations: [], issues: [] }),
          sessionResetDryRun: async () => ({ ok: true, canReset: true }),
          sessionResetExecute: execSpy,
        },
        packageVersionPaths: [],
        sessionOf: () => makeAgent(1, 'idle'),
        goalsService: { get: () => ({ id: 'g-1', objective: 'Paused goal', maxGoalRounds: 16, phase }) },
      })
      expect(res, phase).toMatchObject({ status: 'degraded', stage: 'goal-snapshot', reason: 'goal-phase-ineligible' })
      expect(execSpy).not.toHaveBeenCalled()
    }

    // E7: degradedSessions excludes the session both in candidate evaluation and when runner resumes with degraded=false.
    const evalDegraded = evaluateMemberSessionResetCandidates({
      enabled: true,
      logMiB: 20,
      maxAgeHours: 24,
      capability: { available: true, service: 'sessionReset', version: '0.13.8', minVersion: '0.13.8' },
      nowMs: NOW,
      members: [{
        ...makeWorkload(),
        loaded: true,
        archived: false,
        sizeBytes: 30 * MIB,
        createdAtMs: NOW - 48 * HOUR_MS,
        busy: false,
        shellJobsQuiet: true,
        queues: { queued: 0, steered: 0 },
        castQueued: 0,
        materializing: false,
        goalPhase: 'none',
        degraded: true,
      }],
    })
    expect(evalDegraded.candidates[0]).toMatchObject({ eligible: false })
    expect(evalDegraded.candidates[0]?.blockedReasons).toContain('degraded')

    const partialStatePath = join(makeTempDir(), 'session-excluded.json')
    writeFileSync(partialStatePath, JSON.stringify({
      version: 1,
      degraded: false,
      degradedStage: null,
      degradedReason: null,
      attemptsTotal: 1,
      succeededTotal: 0,
      failedTotal: 1,
      lastAttempt: null,
      degradedSessions: [SESSION_ID],
      lastResetAtBySession: {},
    }), 'utf8')
    const excludedRunner = makeHarness({ statePath: partialStatePath })
    expect(await excludedRunner.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(excludedRunner.sessionResetExecute).not.toHaveBeenCalled()
  })

  it('re-checks busy and queue state synchronously right before sessionResetExecute and skips cleanly without degrading', async () => {
    const becameBusy = makeHarness({
      initialGoal: { objective: 'Keep working', maxGoalRounds: 32, phase: 'active' },
      dryRunOverride: 'turn-busy',
    })
    expect(await becameBusy.runner.runOnce()).toEqual({ ran: false, outcome: 'skipped', reason: 'session-became-busy' })
    expect(becameBusy.sessionResetExecute).not.toHaveBeenCalled()
    expect(becameBusy.runner.status().degraded).toBe(false)
    expect(becameBusy.runner.status().attemptsTotal).toBe(0)

    const queueFilled = makeHarness({
      initialGoal: { objective: 'Keep working', maxGoalRounds: 32, phase: 'active' },
      dryRunOverride: 'enqueue-message',
    })
    expect(await queueFilled.runner.runOnce()).toEqual({ ran: false, outcome: 'skipped', reason: 'queue-became-non-empty' })
    expect(queueFilled.sessionResetExecute).not.toHaveBeenCalled()
    expect(queueFilled.runner.status().degraded).toBe(false)
  })

  it('#990 P5: every sweep caps the reset history, and keeps the reset it just made', async () => {
    const dir = makeTempDir()
    const seed = (path: string, count: number): void => writeFileSync(path, JSON.stringify({
      version: 1, degraded: false, degradedStage: null, degradedReason: null, attemptsTotal: 0, succeededTotal: 0, failedTotal: 0, lastAttempt: null,
      degradedSessions: [],
      lastResetAtBySession: Object.fromEntries(Array.from({ length: count }, (_, i) => [`retired-${String(i)}`, NOW - 30 * 24 * HOUR_MS + i])),
    }))

    // A sweep that resets nothing (the log and the session are under both limits) still caps the history it loaded.
    const idlePath = join(dir, 'idle-state.json')
    seed(idlePath, RESET_SESSION_HISTORY_CAP + 10)
    const idle = makeHarness({ statePath: idlePath, logBytes: 1 * MIB, maxAgeHours: 10_000 })
    expect(await idle.runner.runOnce()).toEqual({ ran: false, outcome: 'idle', reason: 'no-eligible-candidates' })
    expect(Object.keys(idle.runner.status().lastResetAtBySession)).toHaveLength(RESET_SESSION_HISTORY_CAP)

    // A reset at the cap keeps its own entry and drops the oldest other one.
    const fullPath = join(dir, 'full-state.json')
    seed(fullPath, RESET_SESSION_HISTORY_CAP)
    const full = makeHarness({ statePath: fullPath, initialGoal: { id: 'goal-old-1', objective: 'Keep backlog green', maxGoalRounds: 128, phase: 'active' } })
    expect(await full.runner.runOnce()).toMatchObject({ ran: true, outcome: 'succeeded' })
    const history = full.runner.status().lastResetAtBySession
    expect(Object.keys(history)).toHaveLength(RESET_SESSION_HISTORY_CAP)
    expect(history[SESSION_ID]).toBe(new Date(NOW).toISOString())
    expect(history['retired-0']).toBeUndefined()
    expect(history['retired-1']).toBeDefined()
  })
})
