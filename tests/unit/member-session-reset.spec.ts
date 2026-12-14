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
  evaluateMemberSessionResetCandidates,
  isVersionAtLeast,
  MIN_INPLACE_RESET_VERSION,
  parseStrictSemver,
  probeInplaceResetCapability,
  readInstalledPackageVersion,
  type InplaceResetCapability,
  type MemberSessionResetProbe,
} from '../../src/superagent/host/member-session-reset.ts'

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
})
