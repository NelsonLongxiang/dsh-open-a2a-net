/**
 * #990: wake admission guards (per-session exclude, log-size skip/defer),
 * global concurrency=1 wake serialization, and RSS memory budget across
 * `wakeJoinedOnBoot`, `wakeReconcile`, and on-demand route wakes.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isWakeExcludedSession } from '../../src/config.ts'
import { getHeapStatistics } from 'node:v8'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, Config as ConfigSchema, type Config } from '../../src/index.ts'
import {
  WAKE_HEAP_BUDGET_RATIO,
  WAKE_HEAP_HEADROOM_RATIO,
  WAKE_LOG_EXPANSION_FACTOR,
  WakeBlockedError,
  WakeCoordinator,
  checkWakeAdmission,
  computeDefaultWakeMemoryBudgetMiB,
  estimateWakeHeapExpansionBytes,
  heapPressureWarning,
  readProcessSwapBytes,
  isSessionWakeExcluded,
  wakeRefusalText,
} from '../../src/wake-guard.ts'

const MIB = 1024 * 1024

describe('#990 process swap and heap pressure', () => {
  it('reads only a valid Linux VmSwap value and tolerates missing or unsupported readings', () => {
    expect(readProcessSwapBytes('linux', () => 'VmRSS: 42 kB\nVmSwap: 781160 kB\n')).toBe(781160 * 1024)
    expect(readProcessSwapBytes('linux', () => 'VmSwap: 0 kB')).toBe(0)
    expect(readProcessSwapBytes('linux', () => 'VmSwap: -1 kB')).toBeUndefined()
    expect(readProcessSwapBytes('linux', () => { throw new Error('unavailable') })).toBeUndefined()
    const read = vi.fn(() => 'VmSwap: 7 kB')
    expect(readProcessSwapBytes('darwin', read)).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('defers wake at RSS plus swap budget and admits after swap falls, preserving RSS measurements', () => {
    let swap = 800 * MIB
    const coordinator = new WakeCoordinator({
      config: () => ({ memoryBudgetMiB: 2800 }),
      readRssBytes: () => 2000 * MIB,
      readSwapBytes: () => swap,
      readLogSizeBytes: () => 0,
      startMaterialize: () => Promise.resolve('live'),
    })
    try {
      expect(coordinator.check('seat', 'route')).toMatchObject({ allow: false, reason: 'memory-budget', action: 'defer', rssBytes: 2000 * MIB, swapBytes: 800 * MIB })
      expect(coordinator.snapshot()).toMatchObject({ rssMiB: 2000, swapMiB: 800 })
      swap = 799 * MIB
      expect(coordinator.check('seat', 'route')).toMatchObject({ allow: true })
    } finally { coordinator.dispose() }
  })

  it('warns at 60% heap use and reports swap availability accurately', () => {
    const sample = { rss: 2000 * MIB, heapUsed: 2399 * MIB, heapSizeLimit: 4000 * MIB }
    expect(heapPressureWarning(sample)).toBeUndefined()
    expect(heapPressureWarning({ ...sample, heapUsed: 2400 * MIB, swapBytes: 763 * MIB })).toContain('swap=763.0 MiB')
    expect(heapPressureWarning({ ...sample, heapUsed: 2400 * MIB })).toContain('swap=unknown')
  })
})

class FakeAgentsService extends Service {
  readonly map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent {
    const first = [...this.map.values()][0]
    if (first === undefined) throw new Error('no initiator')
    return first
  }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

function fakeAgent(id: string): Agent {
  return {
    id: SessionId(id),
    session: { id: SessionId(id), snapshotEvents: () => [] },
    turnStatus: () => 'idle',
    steer: vi.fn(),
    followup: vi.fn(),
  } as unknown as Agent
}

function writeJoined(home: string, ids: string[]): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ids }))
}

function writeSessionLog(home: string, sessionId: string, bytes: number, zstd = false): string {
  const dir = join(home, 'sessions', 'bucket-a', sessionId)
  mkdirSync(dir, { recursive: true })
  const name = zstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'
  const file = join(dir, name)
  writeFileSync(file, '')
  truncateSync(file, bytes)
  return file
}

function makeConfig(home: string, overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '',
    session: 'host-sess',
    team: 'dsh',
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'wake-guard-test',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 0,
    wakeReconcile: false,
    wakeReconcileIntervalMs: 50,
    wakeReconcileBackoffBaseMs: 50,
    wakeReconcileMaxBackoffMs: 5_000,
    wakeExcludeSessions: [],
    wakeMaxLogMiB: 0,
    wakeOverLimitPolicy: 'skip',
    wakeMaxConcurrent: 0,
    wakeMemoryBudgetMiB: 0,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    dshHome: home,
    cardTtlMs: 172_800_000,
    ...overrides,
  } as unknown as Config
}

async function createHost(home: string, overrides: Partial<Config> = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  const agents = ctx.get('agents') as unknown as FakeAgentsService
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  return {
    ctx,
    agents,
    url: `http://127.0.0.1:${String(port)}`,
    start: () => apply(ctx, makeConfig(home, overrides)),
    dispose: () => ctx.fiber.dispose(),
  }
}

describe('#990 wake-guard pure admission & WakeCoordinator', () => {
  it('matches an imported session whose id has no session- prefix by its import short id (review of #1541, should-fix 1)', () => {
    const imported = 'import-0123abcd-4444-4555-8666-777777777777'
    for (const entry of ['import-0123abcd', 'IMPORT-0123ABCD', '0123abcd']) {
      expect(isSessionWakeExcluded(imported, [entry]), entry).toBe(true)
      expect(isWakeExcludedSession(imported, [entry]), entry).toBe(true)
    }
    for (const entry of ['import-0123abce', '0123abce', 'import01']) {
      expect(isSessionWakeExcluded(imported, [entry]), entry).toBe(false)
      expect(isWakeExcludedSession(imported, [entry]), entry).toBe(false)
    }
  })

  it('matches the short id the plugin shows for a session- or import- id, as the team health does (#1540)', () => {
    const id = 'session-b1111111bbbb2222'
    expect(isSessionWakeExcluded(id, ['b1111111'])).toBe(true)
    expect(isSessionWakeExcluded(id, ['  B1111111 '])).toBe(true)
    expect(isSessionWakeExcluded(id, ['bbbb2222', 'sessionb'])).toBe(false)
    // Review of #1545, nit 3: a short id that is not 8 hex is no entry, so `schedule` names no `session-schedule-…`.
    expect(isSessionWakeExcluded(`session-schedule-${'ab'.repeat(32)}`, ['schedule'])).toBe(false)
    expect(isWakeExcludedSession(`session-schedule-${'ab'.repeat(32)}`, ['schedule'])).toBe(false)
    // #1552: the short id is the first 8 characters, as `id8` shows them; a separator among them leaves none to name.
    for (const [session, entry] of [['dead-beef-session-0123abcd-1111-4222-8333-444444444444', 'deadbeef'], ['session-0123-abcd-ef01-2345', '0123abcd']] as const) {
      expect(isSessionWakeExcluded(session, [entry]), session).toBe(false)
      expect(isWakeExcludedSession(session, [entry]), session).toBe(false)
      expect(isSessionWakeExcluded(session, [session])).toBe(true)
    }
    const imported = 'session-import-0123abcdef99'
    expect(isSessionWakeExcluded(imported, ['import-0123abcd'])).toBe(true)
    expect(isSessionWakeExcluded(imported, ['0123abcd'])).toBe(true)
    for (const [session, entry] of [[id, 'b1111111'], [imported, 'import-0123abcd'], ['2d98ac34-1111-4222-8333-444444444444', '2d98ac34'], [id, 'deadbeef']] as const) {
      expect(isWakeExcludedSession(session, [entry])).toBe(isSessionWakeExcluded(session, [entry]))
    }
    // A member listed by its short id is not woken on any path.
    for (const path of ['boot', 'reconcile', 'route'] as const) {
      expect(checkWakeAdmission({ sessionId: id, path, config: { excludeSessions: ['b1111111'] }, logSizeBytes: 1 * MIB, rssBytes: 100 * MIB }))
        .toMatchObject({ allow: false, reason: 'excluded', action: 'skip' })
    }
  })

  it('matches an upper-case session id by its short id written in either case (review of #1553, N1)', () => {
    for (const id of ['session-2D98AC34-1111-4222-8333-444444444444', '2D98AC34-1111-4222-8333-444444444444']) {
      expect(isSessionWakeExcluded(id, ['2d98ac34']), id).toBe(true)
      expect(isWakeExcludedSession(id, ['2D98AC34']), id).toBe(true)
    }
    const imported = 'import-0123ABCD-4444-4555-8666-777777777777'
    expect(isSessionWakeExcluded(imported, ['0123abcd'])).toBe(true)
    expect(isSessionWakeExcluded(imported, ['import-0123abcd'])).toBe(true)
  })

  it('matches per-session exclude by exact full ID or 8-hex short prefix', () => {
    const id = '2d98ac34-1111-4222-8333-444444444444'
    expect(isSessionWakeExcluded(id, [])).toBe(false)
    expect(isSessionWakeExcluded(id, undefined)).toBe(false)
    expect(isSessionWakeExcluded(id, [id])).toBe(true)
    expect(isSessionWakeExcluded(id, ['2d98ac34'])).toBe(true)
    expect(isSessionWakeExcluded(id, ['  2D98AC34  '])).toBe(true)
    expect(isSessionWakeExcluded(id, ['deadbeef', ''])).toBe(false)
    expect(isSessionWakeExcluded(id, ['2d98'])).toBe(false)
  })

  it('enforces exclude, memory budget, and skip vs defer log-size policies and disabled checks', () => {
    const id = '2d98ac34-1111-4222-8333-444444444444'
    // No guard configured at the primitive boundary: a 317 MiB log and 7.5 GiB RSS are admitted.
    expect(checkWakeAdmission({ sessionId: id, path: 'boot', config: {}, logSizeBytes: 317 * MIB, rssBytes: 7_500 * MIB })).toEqual({ allow: true, logSizeBytes: 317 * MIB })

    // Exclude blocks all three paths.
    for (const path of ['boot', 'reconcile', 'route'] as const) {
      expect(checkWakeAdmission({ sessionId: id, path, config: { excludeSessions: ['2d98ac34'] }, logSizeBytes: 1 * MIB, rssBytes: 100 * MIB }))
        .toMatchObject({ allow: false, reason: 'excluded', action: 'skip' })
    }

    // Memory budget blocks all three paths when RSS >= budget.
    for (const path of ['boot', 'reconcile', 'route'] as const) {
      expect(checkWakeAdmission({ sessionId: id, path, config: { memoryBudgetMiB: 4_096 }, logSizeBytes: 1 * MIB, rssBytes: 4_096 * MIB }))
        .toMatchObject({ allow: false, reason: 'memory-budget', action: 'defer' })
    }

    // Log size > maxLogMiB under `skip` blocks all three paths.
    for (const path of ['boot', 'reconcile', 'route'] as const) {
      expect(checkWakeAdmission({ sessionId: id, path, config: { maxLogMiB: 50, overLimitPolicy: 'skip' }, logSizeBytes: 51 * MIB, rssBytes: 100 * MIB }))
        .toMatchObject({ allow: false, reason: 'log-too-large', action: 'skip' })
    }

    // Log size > maxLogMiB under `defer`: boot defers; reconcile & route mark deferredOversized when RSS under budget,
    // and still block when RSS reaches budget.
    expect(checkWakeAdmission({ sessionId: id, path: 'boot', config: { maxLogMiB: 50, overLimitPolicy: 'defer' }, logSizeBytes: 51 * MIB, rssBytes: 100 * MIB }))
      .toMatchObject({ allow: false, reason: 'log-too-large', action: 'defer' })
    expect(checkWakeAdmission({ sessionId: id, path: 'reconcile', config: { maxLogMiB: 50, overLimitPolicy: 'defer', memoryBudgetMiB: 4_096 }, logSizeBytes: 51 * MIB, rssBytes: 1_000 * MIB }))
      .toMatchObject({ allow: true, deferredOversized: true })
    expect(checkWakeAdmission({ sessionId: id, path: 'route', config: { maxLogMiB: 50, overLimitPolicy: 'defer', memoryBudgetMiB: 4_096 }, logSizeBytes: 51 * MIB, rssBytes: 1_000 * MIB }))
      .toMatchObject({ allow: true, deferredOversized: true })
    expect(checkWakeAdmission({ sessionId: id, path: 'route', config: { maxLogMiB: 50, overLimitPolicy: 'defer', memoryBudgetMiB: 4_096 }, logSizeBytes: 51 * MIB, rssBytes: 4_500 * MIB }))
      .toMatchObject({ allow: false, reason: 'memory-budget', action: 'defer' })
  })

  it('preserves parallel wakes across distinct session ids when maxConcurrent is 0 (unlimited) while keeping same-id single-flight', async () => {
    const started: string[] = []
    let active = 0
    let peak = 0
    const gates = new Map<string, () => void>()
    const coord = new WakeCoordinator<string>({
      config: () => ({ maxConcurrent: 0 }),
      readRssBytes: () => 500 * MIB,
      readLogSizeBytes: () => 1 * MIB,
      startMaterialize: (id) => {
        started.push(id)
        active += 1
        peak = Math.max(peak, active)
        return new Promise<string>((resolve) => {
          gates.set(id, () => {
            active -= 1
            resolve(`agent:${id}`)
          })
        })
      },
    })
    const p1 = coord.enqueue('s1', 'boot', 'background')!
    const p1Dup = coord.enqueue('s1', 'route', 'foreground')!
    const p2 = coord.enqueue('s2', 'route', 'foreground')!
    expect(p1Dup).toBe(p1)
    expect(started).toEqual(['s1', 's2'])
    expect(peak).toBe(2)
    expect(coord.snapshot()).toMatchObject({ maxConcurrent: 0, active: 2, queued: 0 })
    gates.get('s1')!()
    gates.get('s2')!()
    expect(await p1).toBe('agent:s1')
    expect(await p2).toBe('agent:s2')
    coord.dispose()
  })

  it('skips readLogSizeBytes completely when explicitly disabled (maxLogMiB=0) across 1,000 admission checks and wakes', async () => {
    let maxLogMiB = 0
    let excludeSessions: string[] = []
    const readLogSizeBytes = vi.fn(() => 200 * MIB)
    const readRssBytes = vi.fn(() => 500 * MIB)
    const coord = new WakeCoordinator<string>({
      config: () => ({ excludeSessions, maxLogMiB, maxConcurrent: 0, memoryBudgetMiB: 0 }),
      readRssBytes,
      readLogSizeBytes,
      startMaterialize: (id) => Promise.resolve(`agent:${id}`),
    })

    const paths = ['boot', 'reconcile', 'route'] as const
    for (let i = 0; i < 1_000; i += 1) {
      const admission = coord.check(`session-${String(i)}`, paths[i % 3]!)
      expect(admission).toEqual({ allow: true })
    }
    expect(await coord.enqueue('session-wake-1', 'route', 'foreground')!).toBe('agent:session-wake-1')
    expect(readLogSizeBytes).toHaveBeenCalledTimes(0)
    expect(readRssBytes).toHaveBeenCalledTimes(0)

    // Once maxLogMiB > 0, excluded sessions still skip disk stat, while non-excluded sessions query log size.
    maxLogMiB = 100
    excludeSessions = ['session-excluded']
    expect(coord.check('session-excluded', 'route')).toMatchObject({ allow: false, reason: 'excluded' })
    expect(readLogSizeBytes).toHaveBeenCalledTimes(0)
    expect(coord.check('session-checked', 'route')).toMatchObject({ allow: false, reason: 'log-too-large' })
    expect(readLogSizeBytes).toHaveBeenCalledTimes(1)
    coord.dispose()
  })

  it('queues an initial RSS denial for background wake while refusing immediate route demand', async () => {
    let rssBytes = 500 * MIB
    const startMaterialize = vi.fn(async (id: string) => id)
    const coordinator = new WakeCoordinator({
      config: () => ({ overLimitPolicy: 'queue', maxConcurrent: 1, memoryBudgetMiB: 500 }),
      readRssBytes: () => rssBytes,
      readLogSizeBytes: () => undefined,
      startMaterialize,
    })
    try {
      const background = coordinator.enqueue('background', 'reconcile', 'background')!
      expect(coordinator.snapshot()).toMatchObject({ queuedBlocked: [{ id: 'background', reason: 'memory-budget' }] })
      await expect(coordinator.enqueue('route', 'route', 'foreground')).rejects.toMatchObject({ reason: 'memory-budget' })
      expect(startMaterialize).not.toHaveBeenCalled()
      rssBytes -= MIB
      coordinator.poke()
      await expect(background).resolves.toBe('background')
      expect(coordinator.snapshot()).toMatchObject({ queued: 0, queuedBlocked: [] })
    } finally {
      coordinator.dispose()
    }
  })

  it.each([
    { policy: 'skip', maxLogMiB: 50, reason: 'log-too-large' },
    { policy: 'skip', maxLogMiB: 0, reason: 'heap-expansion' },
    { policy: 'defer', maxLogMiB: 0, reason: 'heap-expansion' },
    { policy: 'queue', maxLogMiB: 0, reason: 'heap-expansion' },
    { policy: 'defer', maxLogMiB: 50, reason: 'heap-expansion' },
  ] as const)('blocks a single oversized wake without stalling later seats ($policy, limit $maxLogMiB)', async ({ policy, maxLogMiB, reason }) => {
    let release!: (id: string) => void
    const startMaterialize = vi.fn((id: string) => id === 'held'
      ? new Promise<string>(resolve => { release = resolve })
      : Promise.resolve(id))
    const coord = new WakeCoordinator({
      config: () => ({ overLimitPolicy: policy, maxLogMiB, maxConcurrent: 1, memoryBudgetMiB: 3216 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed: 200 * MIB, heapSizeLimit: 4288 * MIB }),
      readLogSizeBytes: id => (id === 'big' ? 450 : 1) * MIB,
      startMaterialize,
    })
    try {
      const held = coord.enqueue('held', 'reconcile', 'background')!
      const blocked = coord.enqueue('big', 'reconcile', 'background')!
      const blockedResult = expect(blocked).rejects.toMatchObject({ reason })
      const small = coord.enqueue('small', 'reconcile', 'background')!
      release('held')
      await held
      await blockedResult
      await expect(small).resolves.toBe('small')
      expect(startMaterialize.mock.calls.map(([id]) => id)).toEqual(['held', 'small'])
      expect(coord.snapshot()).toMatchObject({ queued: 0, queuedBlocked: [], recentBlocked: [{ id: 'big', reason }] })
      coord.poke()
      expect(startMaterialize).toHaveBeenCalledTimes(2)
    } finally {
      coord.dispose()
    }
  })

  it.each(['skip', 'defer', 'queue'] as const)('holds genuinely exhausted heap and resumes queued seats on recovery (%s)', async policy => {
    let heapUsed = 200 * MIB
    let release!: (id: string) => void
    const startMaterialize = vi.fn((id: string) => id === 'held'
      ? new Promise<string>(resolve => { release = resolve })
      : Promise.resolve(id))
    const coord = new WakeCoordinator({
      config: () => ({ overLimitPolicy: policy, maxLogMiB: 0, maxConcurrent: 1, memoryBudgetMiB: 6553 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed, heapSizeLimit: 4288 * MIB }),
      readLogSizeBytes: () => 1 * MIB,
      startMaterialize,
    })
    try {
      const held = coord.enqueue('held', 'boot', 'background')!
      const pending = coord.enqueue('small', 'boot', 'background')!
      heapUsed = 3859 * MIB
      release('held')
      await held
      expect(coord.snapshot()).toMatchObject({ queued: 1, queuedBlocked: [{ id: 'small', reason: 'heap-budget' }] })
      expect(startMaterialize).toHaveBeenCalledTimes(1)
      heapUsed = 200 * MIB
      coord.poke()
      await expect(pending).resolves.toBe('small')
      expect(coord.snapshot()).toMatchObject({ queued: 0, queuedBlocked: [] })
    } finally {
      coord.dispose()
    }
  })

  it('uses inclusive heap thresholds and gives relevant recovery steps for each pressure source', () => {
    const base = { sessionId: 'seat', path: 'route' as const, config: { memoryBudgetMiB: 3216, maxLogMiB: 0 }, rssBytes: 600 * MIB, heapSizeLimitBytes: 4288 * MIB }
    const expectRefusal = (admission: ReturnType<typeof checkWakeAdmission>, reason: string, guidance: string) => {
      expect(admission).toMatchObject({ allow: false, reason })
      if (admission.allow) throw new Error('expected a refused admission')
      const message = wakeRefusalText(admission.reason, admission.detail)
      expect(message).toContain(guidance)
      expect(message).toContain('Then retry the route once the session is live')
    }
    expectRefusal(checkWakeAdmission({ ...base, rssBytes: 3216 * MIB }), 'memory-budget', 'Let host RSS fall below the budget')
    expectRefusal(checkWakeAdmission({ ...base, heapUsedBytes: 3216 * MIB }), 'heap-budget', 'Wait for V8 heap usage to fall below the ceiling')
    expectRefusal(checkWakeAdmission({ ...base, heapUsedBytes: 3208 * MIB, logSizeBytes: MIB }), 'heap-expansion', 'Ask the owner to rotate the log')
    const heapCeiling = Math.floor(4288 * MIB * WAKE_HEAP_HEADROOM_RATIO)
    const highBudget = { ...base, config: { memoryBudgetMiB: 6553, maxLogMiB: 0 } }
    expectRefusal(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling }), 'heap-budget', 'restart the host in a maintenance window')
    expectRefusal(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling - 8 * MIB, logSizeBytes: MIB }), 'heap-expansion', 'Ask the owner to rotate the log')
    expect(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling - 8 * MIB - 1, logSizeBytes: MIB })).toMatchObject({ allow: true })
    expectRefusal(checkWakeAdmission({ ...base, config: { ...base.config, maxLogMiB: 50 }, heapUsedBytes: 200 * MIB, logSizeBytes: 450 * MIB }), 'log-too-large', 'Ask the owner to rotate the log')
  })

  it('serializes wakes to maxConcurrent=1, prioritizes foreground routes, deduplicates same-id flights, and holds queued wakes on memory budget until RSS recovers', async () => {
    let rssBytes = 1_000 * MIB
    let current = 0
    let peak = 0
    const started: string[] = []
    const gates = new Map<string, () => void>()

    const coord = new WakeCoordinator<string>({
      config: () => ({ maxConcurrent: 1, memoryBudgetMiB: 4_000 }),
      readRssBytes: () => rssBytes,
      readLogSizeBytes: () => 5 * MIB,
      memoryRetryMs: 25,
      startMaterialize: (id) => {
        started.push(id)
        current += 1
        peak = Math.max(peak, current)
        return new Promise<string>((resolve) => {
          gates.set(id, () => {
            current -= 1
            resolve(`agent:${id}`)
          })
        })
      },
    })

    const p1 = coord.enqueue('s1', 'boot', 'background')!
    const p1Dup = coord.enqueue('s1', 'route', 'foreground')!
    expect(p1Dup).toBe(p1) // same-id single-flight

    const pBg = coord.enqueue('s-bg', 'boot', 'background')!
    const pFg = coord.enqueue('s-fg', 'route', 'foreground')!
    const pLast = coord.enqueue('s-over-budget', 'boot', 'background')!

    expect(started).toEqual(['s1'])
    expect(coord.snapshot()).toMatchObject({ active: 1, queued: 3, activeIds: ['s1'], queuedIds: ['s-fg', 's-bg', 's-over-budget'] })

    // Finish s1 -> foreground s-fg MUST launch ahead of background s-bg!
    gates.get('s1')!()
    expect(await p1).toBe('agent:s1')
    await vi.waitFor(() => { expect(started).toEqual(['s1', 's-fg']) })
    expect(peak).toBe(1)

    // While s-fg wakes, RSS rises above budget (4,000 MiB) -> finishing s-fg MUST hold queued s-bg & s-over-budget
    // in place (NOT shift/reject them) while recording the memory-budget hold.
    let bgSettled = false
    let lastSettled = false
    void pBg.then(() => { bgSettled = true }, () => { bgSettled = true })
    void pLast.then(() => { lastSettled = true }, () => { lastSettled = true })
    rssBytes = 4_200 * MIB
    gates.get('s-fg')!()
    expect(await pFg).toBe('agent:s-fg')
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(started).toEqual(['s1', 's-fg'])
    expect(bgSettled).toBe(false)
    expect(lastSettled).toBe(false)
    expect(coord.snapshot()).toMatchObject({ active: 0, queued: 2, queuedIds: ['s-bg', 's-over-budget'] })
    expect(coord.snapshot().recentBlocked.some(b => b.id === 's-bg' && b.reason === 'memory-budget')).toBe(true)

    // Once RSS drops below budget, the EXACT SAME held promises pBg and pLast resume sequentially and resolve!
    rssBytes = 2_000 * MIB
    await vi.waitFor(() => { expect(started).toEqual(['s1', 's-fg', 's-bg']) })
    expect(peak).toBe(1)
    gates.get('s-bg')!()
    expect(await pBg).toBe('agent:s-bg')
    await vi.waitFor(() => { expect(started).toEqual(['s1', 's-fg', 's-bg', 's-over-budget']) })
    gates.get('s-over-budget')!()
    expect(await pLast).toBe('agent:s-over-budget')
    expect(peak).toBe(1)
    expect(coord.snapshot()).toMatchObject({ active: 0, queued: 0 })
    coord.dispose()
  })
})

describe('#990 wake-guard integration across boot prewarm, reconcile, and on-demand route wake', () => {
  it('keeps explicit wake limits and prior policies, including zero', () => {
    expect(ConfigSchema()).toMatchObject({ wakeMaxLogMiB: 50, wakeOverLimitPolicy: 'queue' })
    expect(ConfigSchema({ teamScopeInfo: false } as never)).toMatchObject({ teamScopeInfo: false })
    for (const wakeMaxLogMiB of [0, 50, 80]) {
      expect(ConfigSchema({ wakeMaxLogMiB })).toMatchObject({
        wakeMaxLogMiB, wakeOverLimitPolicy: 'skip', wakeMaxConcurrent: 1,
        wakeMemoryBudgetMiB: ConfigSchema().wakeMemoryBudgetMiB,
      })
    }
    for (const wakeOverLimitPolicy of ['skip', 'defer'] as const) {
      for (const guards of [
        { wakeMaxLogMiB: 0, wakeMaxConcurrent: 0, wakeMemoryBudgetMiB: 0 },
        { wakeMaxLogMiB: 80, wakeMaxConcurrent: 2, wakeMemoryBudgetMiB: 300 },
      ]) {
        const overrides = { ...guards, wakeOverLimitPolicy }
        expect(ConfigSchema(overrides)).toMatchObject(overrides)
      }
    }
  })

  it.each(['boot', 'reconcile'] as const)('%s holds oversized seats while normal wakes and manual routing proceed', async path => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-default-'))
    const hugeId = 'eeeeeeee-0000-4000-8000-000000000041'
    const smallId = 'aaaaaaaa-0000-4000-8000-000000000042'
    const rotatedId = 'bbbbbbbb-0000-4000-8000-000000000043'
    writeJoined(home, [hugeId, smallId, rotatedId])
    writeSessionLog(home, hugeId, 51 * MIB, true)
    const rotatedLog = writeSessionLog(home, rotatedId, 51 * MIB, true)
    writeSessionLog(home, smallId, 50 * MIB)
    const host = await createHost(home, {
      ...ConfigSchema({}),
      dshHome: home,
      wakeJoinedOnBoot: path === 'boot',
      wakePrewarmDelayMs: 0,
      wakePrewarmQuietMs: 0,
      wakeBootStaggerMs: 0,
      wakeReconcile: path === 'reconcile',
      wakeReconcileIntervalMs: 50,
      teamScope: false,
      originClaimWindow: true,
    })
    const openAgent = (id: string) => {
      const agent = fakeAgent(id)
      host.agents.map.set(id, agent)
      host.ctx.emit('agent/created', { agent })
      return agent
    }
    const resolveAgent = vi.fn(async (id: string) => ({ agent: openAgent(id) }))
    host.ctx.provide('sessionController', { resolveAgent } as never)
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => 0) as never)
    const state = async () => (await fetch(`${host.url}/__dsh_a2a/state`)).json()
    const route = async () => (await fetch(`${host.url}/a2a/direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: 'dsh/eeeeeeee', message: 'ping', wait: false, caller: 'ext/12345678' }),
    })).json() as Promise<{ error?: string }>

    try {
      host.start()
      await vi.waitFor(async () => {
        expect(await state()).toMatchObject({ wakeGuard: {
          maxLogMiB: 50, maxConcurrent: 1, queuedIds: [hugeId, rotatedId],
          queuedBlocked: [
            { id: hugeId, path, reason: 'log-too-large', action: 'defer' },
            { id: rotatedId, path, reason: 'log-too-large', action: 'defer' },
          ],
        } })
        expect(resolveAgent.mock.calls).toEqual([[smallId]])
      })
      const refused = await route()
      expect(refused.error).toContain('wakeMaxLogMiB')
      expect(refused.error).toContain('open the target from DSH Sessions')
      expect(refused.error).toContain('retry the route once the session is live')
      expect(await state()).toMatchObject({ wakeGuard: { recentBlocked: expect.arrayContaining([
        expect.objectContaining({ id: hugeId, path: 'route', reason: 'log-too-large' }),
      ]) } })
      expect(resolveAgent.mock.calls).toEqual([[smallId]])
      openAgent(hugeId)
      expect((await route()).error).toBeUndefined()
      truncateSync(rotatedLog, 50 * MIB)
      await vi.waitFor(async () => {
        expect(await state()).toMatchObject({ wakeGuard: { queued: 0, queuedBlocked: [] } })
        expect(resolveAgent.mock.calls).toEqual([[smallId], [rotatedId]])
      }, { timeout: 7_000 })
    } finally {
      await host.dispose()
    }
  }, 12_000)

  it('boot prewarm skips excluded and oversized sessions while waking normal ones, and pauses on RSS memory budget', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-boot-'))
    const excludedId = '2d98ac34-0000-4000-8000-000000000001'
    const hugeId = 'aaaaaaaa-0000-4000-8000-000000000002'
    const okId = 'bbbbbbbb-0000-4000-8000-000000000003'
    const afterBudgetId = 'cccccccc-0000-4000-8000-000000000004'
    writeJoined(home, [excludedId, hugeId, okId, afterBudgetId])
    writeSessionLog(home, excludedId, 1 * MIB)
    writeSessionLog(home, hugeId, 3 * MIB, true)
    writeSessionLog(home, okId, 100 * 1024)
    writeSessionLog(home, afterBudgetId, 100 * 1024)

    const host = await createHost(home, {
      wakeJoinedOnBoot: true,
      wakeReconcile: false,
      wakeExcludeSessions: ['2d98ac34'],
      wakeMaxLogMiB: 2,
      wakeOverLimitPolicy: 'skip',
      wakeMemoryBudgetMiB: 500,
    })
    let rssBytes = 100 * MIB
    const woken: string[] = []
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => rssBytes) as never)
    host.ctx.provide('sessionController', {
      resolveAgent: async (id: string) => {
        woken.push(id)
        const ag = fakeAgent(id)
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
        // After waking okId, simulate RSS crossing the 500 MiB ceiling -> afterBudgetId must pause!
        rssBytes = 600 * MIB
        return { agent: ag }
      },
    } as never)

    try {
      host.start()
      await vi.waitFor(async () => {
        const res = await fetch(`${host.url}/__dsh_a2a/state`)
        const state = await res.json() as {
          prewarm: { state: string; woken: number; skipped: Array<{ id: string; reason: string }> }
          wakeGuard: { memoryBudgetMiB: number; maxLogMiB: number; excludedCount: number; maxConcurrent: number }
        }
        expect(state.prewarm.state).toBe('paused:memory-budget')
        expect(state.prewarm.woken).toBe(1)
        expect(state.prewarm.skipped.map(s => [s.id, s.reason])).toEqual([
          [excludedId, 'excluded'],
          [hugeId, 'log-too-large'],
          [afterBudgetId, 'memory-budget'],
        ])
        expect(state.wakeGuard).toMatchObject({ maxConcurrent: 0, memoryBudgetMiB: 500, maxLogMiB: 2, excludedCount: 1 })
      }, { timeout: 5_000 })
      expect(woken).toEqual([okId])
    } finally {
      await host.dispose()
    }
  })

  it('wakeReconcile skips excluded/oversized, pauses on memory budget, and resumes when RSS drops below budget', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-reconcile-'))
    const excludedId = '2d98ac34-0000-4000-8000-000000000011'
    const okId = 'dddddddd-0000-4000-8000-000000000012'
    writeJoined(home, [excludedId, okId])
    writeSessionLog(home, okId, 64 * 1024)

    const host = await createHost(home, {
      wakeJoinedOnBoot: false,
      wakeReconcile: true,
      wakeReconcileIntervalMs: 50,
      wakeExcludeSessions: [excludedId],
      wakeMemoryBudgetMiB: 400,
    })
    let rssBytes = 500 * MIB
    const woken: string[] = []
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => rssBytes) as never)
    host.ctx.provide('sessionController', {
      resolveAgent: async (id: string) => {
        woken.push(id)
        const ag = fakeAgent(id)
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
        return { agent: ag }
      },
    } as never)

    try {
      host.start()
      await vi.waitFor(async () => {
        const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json() as {
          reconcile: { state: string; skipped: Array<{ id: string; reason: string }>; woken: number }
        }
        expect(state.reconcile.state).toBe('paused:memory-budget')
        expect(state.reconcile.skipped.map(s => [s.id, s.reason])).toEqual([
          [excludedId, 'excluded'],
          [okId, 'memory-budget'],
        ])
      }, { timeout: 5_000 })
      expect(woken).toEqual([])

      // Drop RSS below budget -> next reconcile tick wakes okId while keeping excludedId skipped!
      rssBytes = 200 * MIB
      await vi.waitFor(async () => {
        const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json() as {
          reconcile: { state: string; woken: number; skipped: Array<{ id: string; reason: string }> }
        }
        expect(state.reconcile.woken).toBe(1)
        expect(state.reconcile.skipped.map(s => [s.id, s.reason])).toEqual([[excludedId, 'excluded']])
      }, { timeout: 5_000 })
      expect(woken).toEqual([okId])
    } finally {
      await host.dispose()
    }
  })

  it('on-demand route wake blocks excluded/oversized targets and serializes concurrent route wakes to concurrency=1', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-route-'))
    const excludedId = '2d98ac34-0000-4000-8000-000000000021'
    const hugeId = 'eeeeeeee-0000-4000-8000-000000000022'
    const targetA = '11111111-0000-4000-8000-000000000023'
    const targetB = '22222222-0000-4000-8000-000000000024'
    writeJoined(home, [excludedId, hugeId, targetA, targetB])
    writeSessionLog(home, hugeId, 3 * MIB)
    writeSessionLog(home, targetA, 32 * 1024)
    writeSessionLog(home, targetB, 32 * 1024)

    const host = await createHost(home, {
      wakeJoinedOnBoot: false,
      wakeReconcile: false,
      wakeExcludeSessions: ['2d98ac34'],
      wakeMaxLogMiB: 2,
      wakeOverLimitPolicy: 'skip',
      wakeMaxConcurrent: 1,
      teamScope: false,
      originClaimWindow: true,
    })
    let activeWakes = 0
    let peakWakes = 0
    const gates = new Map<string, () => void>()
    const started: string[] = []
    let disposing = false
    const routes: Promise<unknown>[] = []
    host.ctx.provide('sessionController', {
      resolveAgent: async (id: string) => {
        started.push(id)
        activeWakes += 1
        peakWakes = Math.max(peakWakes, activeWakes)
        if (!disposing) await new Promise<void>(resolve => { gates.set(id, resolve) })
        activeWakes -= 1
        const ag = fakeAgent(id)
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
        return { agent: ag }
      },
    } as never)

    try {
      host.start()
      const postDirect = (team: string) => fetch(`${host.url}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team, message: 'ping', wait: false, caller: 'ext/12345678' }),
      }).then(r => r.json() as Promise<{ routed?: boolean; error?: string }>)

      // Excluded & oversized targets refuse immediately without calling resolveAgent.
      const resExcl = await postDirect('dsh/2d98ac34')
      expect(resExcl.error).toContain('wakeExcludeSessions')
      const resHuge = await postDirect('dsh/eeeeeeee')
      expect(resHuge.error).toContain('wakeMaxLogMiB')
      expect(started).toEqual([])

      // Two concurrent on-demand route wakes for targetA and targetB serialize strictly 1 at a time!
      const pA = postDirect('dsh/11111111')
      routes.push(pA)
      void pA.catch(() => {}) // A failed assertion can close the listener before a pending request settles.
      await vi.waitFor(() => { expect(started).toEqual([targetA]) }, { timeout: 10_000 })
      const pB = postDirect('dsh/22222222')
      routes.push(pB)
      void pB.catch(() => {})
      await vi.waitFor(async () => {
        expect(await (await fetch(`${host.url}/__dsh_a2a/state`)).json()).toMatchObject({ wakeGuard: { activeIds: [targetA], queuedIds: [targetB] } })
      }, { timeout: 10_000 })
      expect(peakWakes).toBe(1)

      gates.get(targetA)!()
      await vi.waitFor(() => { expect(started).toEqual([targetA, targetB]) }, { timeout: 10_000 })
      expect(peakWakes).toBe(1)

      gates.get(targetB)!()
      const [outA, outB] = await Promise.all([pA, pB])
      expect(outA.error).toBeUndefined()
      expect(outB.error).toBeUndefined()
      expect(peakWakes).toBe(1)
    } finally {
      disposing = true
      for (const release of gates.values()) release()
      await host.dispose()
      await Promise.allSettled(routes)
    }
  })

  it.each(['rss rises', 'host opens the seat'] as const)('a route already queued for a wake rechecks state when %s', async change => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-route-recheck-'))
    const heldId = '11111111-0000-4000-8000-000000000051'
    const queuedId = '22222222-0000-4000-8000-000000000052'
    writeJoined(home, [heldId, queuedId])
    const host = await createHost(home, {
      wakeOverLimitPolicy: 'queue',
      wakeMaxConcurrent: 1,
      wakeMemoryBudgetMiB: 500,
      teamScope: false,
      originClaimWindow: true,
    })
    let rssBytes = 100 * MIB
    let releaseWake!: () => void
    const heldWake = new Promise<void>(resolve => { releaseWake = resolve })
    const openAgent = (id: string) => {
      const agent = fakeAgent(id)
      host.agents.map.set(id, agent)
      host.ctx.emit('agent/created', { agent })
      return agent
    }
    const resolveAgent = vi.fn(async (id: string) => {
      if (id === heldId) await heldWake
      return { agent: openAgent(id) }
    })
    host.ctx.provide('sessionController', { resolveAgent } as never)
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => rssBytes) as never)
    const postDirect = (id: string) => fetch(`${host.url}/a2a/direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team: `dsh/${id.slice(0, 8)}`, message: 'ping', wait: false, caller: 'ext/12345678' }),
    }).then(r => r.json() as Promise<{ error?: string }>)

    const routes: ReturnType<typeof postDirect>[] = []
    try {
      host.start()
      const first = postDirect(heldId)
      routes.push(first)
      await vi.waitFor(() => expect(resolveAgent.mock.calls).toEqual([[heldId]]))
      const queued = postDirect(queuedId)
      routes.push(queued)
      await vi.waitFor(async () => {
        const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json()
        expect(state).toMatchObject({ wakeGuard: { queuedIds: [queuedId] } })
      })
      if (change === 'rss rises') rssBytes = 500 * MIB
      else openAgent(queuedId)
      releaseWake()
      const [firstResult, queuedResult] = await Promise.all([first, queued])
      expect(firstResult.error).toBeUndefined()
      expect(resolveAgent.mock.calls).toEqual([[heldId]])
      if (change === 'rss rises') {
        expect(queuedResult.error).toContain('wakeMemoryBudgetMiB')
        expect(queuedResult.error).toContain('Let host RSS fall below the budget')
        expect(queuedResult.error).toContain('open the target from DSH Sessions')
        expect(queuedResult.error).toContain('Then retry the route once the session is live')
      } else {
        expect(queuedResult.error).toBeUndefined()
      }
    } finally {
      releaseWake()
      await host.dispose()
      await Promise.allSettled(routes)
    }
  })

  it('under wakeOverLimitPolicy=defer, reconcile wakes normal sessions ahead of oversized ones, and on-demand route obeys memory budget', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-defer-'))
    const hugeId = 'ffffffff-0000-4000-8000-000000000031'
    const smallId = '99999999-0000-4000-8000-000000000032'
    writeJoined(home, [hugeId, smallId])
    writeSessionLog(home, hugeId, 3 * MIB, true)
    writeSessionLog(home, smallId, 32 * 1024)

    const host = await createHost(home, {
      wakeJoinedOnBoot: false,
      wakeReconcile: true,
      wakeReconcileIntervalMs: 50,
      wakeReconcileMaxBackoffMs: 60_000,
      wakeMaxLogMiB: 2,
      wakeOverLimitPolicy: 'defer',
      wakeMemoryBudgetMiB: 500,
      teamScope: false,
      originClaimWindow: true,
    })
    let rssBytes = 100 * MIB
    const woken: string[] = []
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => rssBytes) as never)
    host.ctx.provide('sessionController', {
      resolveAgent: async (id: string) => {
        woken.push(id)
        const ag = fakeAgent(id)
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
        return { agent: ag }
      },
    } as never)

    try {
      host.start()
      // Reconcile wakes smallId first and parks hugeId as deferred (action: 'defer').
      await vi.waitFor(async () => {
        const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json() as {
          reconcile: { woken: number; skipped: Array<{ id: string; reason: string; action: string }> }
        }
        expect(state.reconcile.woken).toBe(1)
        expect(state.reconcile.skipped.some(s => s.id === hugeId && s.reason === 'log-too-large' && s.action === 'defer')).toBe(true)
      }, { timeout: 5_000 })
      expect(woken).toEqual([smallId])

      // On-demand route to hugeId when RSS >= budget refuses with memory-budget.
      rssBytes = 550 * MIB
      const refused = await fetch(`${host.url}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team: 'dsh/ffffffff', message: 'ping', wait: false, caller: 'ext/12345678' }),
      }).then(r => r.json() as Promise<{ error?: string }>)
      expect(refused.error).toContain('wakeMemoryBudgetMiB')
      expect(woken).toEqual([smallId])

      // Once RSS is back under budget, explicit on-demand route under `defer` wakes hugeId cleanly.
      rssBytes = 150 * MIB
      const ok = await fetch(`${host.url}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team: 'dsh/ffffffff', message: 'ping', wait: false, caller: 'ext/12345678' }),
      }).then(r => r.json() as Promise<{ error?: string }>)
      expect(ok.error).toBeUndefined()
      expect(woken).toEqual([smallId, hugeId])
    } finally {
      await host.dispose()
    }
  })

  it('#990 P1: clamps default wakeMemoryBudgetMiB to <= 75% of V8 heap_size_limit and rejects the 3859 MiB near-OOM 48 MiB wake', () => {
    // 16 GiB & 32 GiB hosts with 4288 MiB V8 heap_size_limit: previously defaulted to 6553 / 13107 MiB (> V8 OOM cliff).
    expect(computeDefaultWakeMemoryBudgetMiB(16_384 * MIB, 4_288 * MIB)).toBe(Math.floor(4_288 * WAKE_HEAP_BUDGET_RATIO))
    expect(computeDefaultWakeMemoryBudgetMiB(32_768 * MIB, 4_288 * MIB)).toBe(3_216)
    // Smaller host where 40% RAM < 75% V8 heap_size_limit keeps the stricter RAM cap.
    expect(computeDefaultWakeMemoryBudgetMiB(2_048 * MIB, 4_288 * MIB)).toBe(819)

    // Live ConfigSchema default is strictly bounded by 75% of this process's actual V8 heap_size_limit.
    const liveHeapCapMiB = Math.floor((getHeapStatistics().heap_size_limit * WAKE_HEAP_BUDGET_RATIO) / MIB)
    expect(ConfigSchema().wakeMemoryBudgetMiB).toBeLessThanOrEqual(liveHeapCapMiB)

    // Exact #990 repro regression: 16 GiB host (V8 heap_size_limit=4288 MiB) at 90% RSS (3859 MiB) waking a 48 MiB log.
    const defaultBudget16G = computeDefaultWakeMemoryBudgetMiB(16_384 * MIB, 4_288 * MIB)
    const reproNearOom = checkWakeAdmission({
      sessionId: 'a'.repeat(64),
      path: 'route',
      config: { memoryBudgetMiB: defaultBudget16G, maxLogMiB: 50, overLimitPolicy: 'queue' },
      logSizeBytes: 48 * MIB,
      rssBytes: 3_859 * MIB,
      heapUsedBytes: 3_500 * MIB,
      heapSizeLimitBytes: 4_288 * MIB,
    })
    expect(reproNearOom).toMatchObject({ allow: false, reason: 'memory-budget', action: 'defer' })

    // Even when an operator manually sets wakeMemoryBudgetMiB above V8 heap_size_limit (e.g. 6553 MiB),
    // heapUsed + estimated wake expansion still blocks before crossing 85% of V8 heap_size_limit!
    const heapLimitBytes = 4_288 * MIB
    const estimated = estimateWakeHeapExpansionBytes(48 * MIB)
    expect(estimated).toBe(48 * MIB * WAKE_LOG_EXPANSION_FACTOR)
    const manualBudgetTooHigh = checkWakeAdmission({
      sessionId: 'b'.repeat(64),
      path: 'route',
      config: { memoryBudgetMiB: 6_553, maxLogMiB: 50, overLimitPolicy: 'queue' },
      logSizeBytes: 48 * MIB,
      rssBytes: 3_500 * MIB,
      heapUsedBytes: 3_300 * MIB, // 3300 + 384 = 3684 MiB >= 85% * 4288 (3644.8 MiB)
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(manualBudgetTooHigh).toMatchObject({
      allow: false,
      reason: 'heap-expansion',
      action: 'defer',
      heapUsedBytes: 3_300 * MIB,
      heapSizeLimitBytes: heapLimitBytes,
      estimatedExpansionBytes: 384 * MIB,
    })
    expect(manualBudgetTooHigh.allow === false && manualBudgetTooHigh.detail).toContain(
      `${String(Math.round(WAKE_HEAP_HEADROOM_RATIO * 100))}% of V8 heap_size_limit`,
    )

    // Marginal expansion check against wakeMemoryBudgetMiB: same host admits a small 1 MiB log but blocks a 45 MiB log.
    const smallWake = checkWakeAdmission({
      sessionId: 'c'.repeat(64),
      path: 'route',
      config: { memoryBudgetMiB: 3_216, maxLogMiB: 50, overLimitPolicy: 'queue' },
      logSizeBytes: 1 * MIB,
      rssBytes: 3_000 * MIB,
      heapUsedBytes: 2_900 * MIB, // 2900 + 8 = 2908 < 3216
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(smallWake).toMatchObject({ allow: true })

    const largeWake = checkWakeAdmission({
      sessionId: 'd'.repeat(64),
      path: 'route',
      config: { memoryBudgetMiB: 3_216, maxLogMiB: 50, overLimitPolicy: 'queue' },
      logSizeBytes: 45 * MIB,
      rssBytes: 3_000 * MIB,
      heapUsedBytes: 2_900 * MIB, // 2900 + 360 = 3260 >= 3216
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(largeWake).toMatchObject({
      allow: false,
      reason: 'heap-expansion',
      action: 'defer',
      estimatedExpansionBytes: 360 * MIB,
    })
  })

  it('#990 P1 host integration: blocks 48 MiB cold wake when heapUsed + expansion exceeds headroom, allows 1 MiB wake, and reports heap stats in state', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-heap-p1-'))
    const bigId = '44444444-0000-4000-8000-000000000061'
    const tinyId = '55555555-0000-4000-8000-000000000062'
    writeJoined(home, [bigId, tinyId])
    writeSessionLog(home, bigId, 48 * MIB, true)
    writeSessionLog(home, tinyId, 1 * MIB, true)

    const host = await createHost(home, {
      wakeMaxLogMiB: 50,
      wakeOverLimitPolicy: 'queue',
      wakeMaxConcurrent: 1,
      wakeMemoryBudgetMiB: 3_216,
      teamScope: false,
      originClaimWindow: true,
    })
    const woken: string[] = []
    let swapBytes = 200 * MIB
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => ({
      rss: 3_050 * MIB,
      swapBytes,
      heapUsed: 2_950 * MIB, // + 48*8 (384 MiB) = 3334 MiB >= 3216 MiB; + 1*8 (8 MiB) = 2958 MiB < 3216 MiB
      heapSizeLimit: 4_288 * MIB,
    })) as never)
    host.ctx.provide('sessionController', {
      resolveAgent: async (id: string) => {
        woken.push(id)
        const ag = fakeAgent(id)
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
        return { agent: ag }
      },
    } as never)

    try {
      host.start()
      const postDirect = (id: string) => fetch(`${host.url}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team: `dsh/${id.slice(0, 8)}`, message: 'ping', wait: false, caller: 'ext/12345678' }),
      }).then(r => r.json() as Promise<{ error?: string }>)

      const swapBlocked = await postDirect(tinyId)
      expect(swapBlocked.error).toContain('RSS + swap')
      expect(woken).toEqual([])
      swapBytes = 0

      const blocked = await postDirect(bigId)
      expect(blocked.error).toContain('wakeMemoryBudgetMiB')
      expect(blocked.error).toContain('est. wake expansion')
      expect(blocked.error).toContain('Ask the owner to rotate the log')
      expect(blocked.error).toContain('Then retry the route once the session is live')
      expect(woken).toEqual([])

      const allowed = await postDirect(tinyId)
      expect(allowed.error).toBeUndefined()
      expect(woken).toEqual([tinyId])

      const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json() as {
        wakeGuard: { rssMiB: number; swapMiB?: number; heapUsedMiB?: number; heapSizeLimitMiB?: number; recentBlocked: Array<{ id: string; reason: string; estimatedExpansionBytes?: number; swapBytes?: number }> }
      }
      expect(state.wakeGuard.rssMiB).toBe(3050)
      expect(state.wakeGuard.swapMiB).toBe(0)
      expect(state.wakeGuard.recentBlocked.some(b => b.id === tinyId && b.reason === 'memory-budget' && b.swapBytes === 200 * MIB)).toBe(true)
      expect(state.wakeGuard.heapUsedMiB).toBe(2950)
      expect(state.wakeGuard.heapSizeLimitMiB).toBe(4288)
      expect(state.wakeGuard.recentBlocked.some(b => b.id === bigId && b.reason === 'heap-expansion' && b.estimatedExpansionBytes === 384 * MIB)).toBe(true)
    } finally {
      await host.dispose()
    }
  })
})

// #1488 review: a turn delivered while the runtime is being unloaded must not be accepted into a
// loop that is about to drop its inbox. The coordinator holds the per-id slot for the release.
describe('#1488 idle unload holds the wake slot', () => {
  function unloadCoordinator(runtime: { live: string }) {
    // startMaterialize stands for resolveAgent: it answers with whatever the host registry holds.
    const startMaterialize = vi.fn(async (_id: string) => runtime.live)
    const coordinator = new WakeCoordinator<string>({
      config: () => ({}),
      readRssBytes: () => 0,
      readLogSizeBytes: () => 0,
      startMaterialize,
    })
    return { coordinator, startMaterialize }
  }

  it('a wake delivered during the unload waits and receives the resumed runtime, not the disposing one', async () => {
    const runtime = { live: 'disposing-agent' }
    let finishUnload!: () => void
    let unloadStarted!: () => void
    const started = new Promise<void>(resolve => { unloadStarted = resolve })
    const unloading = new Promise<void>(resolve => { finishUnload = resolve })
    const { coordinator, startMaterialize } = unloadCoordinator(runtime)
    try {
      const hold = coordinator.holdDuring('seat', async () => {
        unloadStarted()
        await unloading
        // The host has dropped the old runtime; the next resolve resumes a fresh one.
        runtime.live = 'resumed-agent'
        return true
      }, async () => {
        // after(): the resume the release performs once the registry is clear.
        return startMaterialize('seat')
      })
      await started
      expect(coordinator.hasInFlight('seat')).toBe(true)
      // The turn arrives now: the registry still answers with the disposing agent.
      expect(runtime.live).toBe('disposing-agent')

      const delivered = coordinator.enqueue('seat', 'route', 'foreground')!
      let settled = false
      void delivered.then(() => { settled = true })
      await Promise.resolve()
      await Promise.resolve()
      // It is held for the release: not settled while the unload is in progress…
      expect(settled).toBe(false)
      // …and it did not start its own resolve against the disposing runtime.
      expect(startMaterialize).toHaveBeenCalledTimes(0)

      finishUnload()
      await hold
      // It resolves to the resumed runtime and never to the disposing one.
      await expect(delivered).resolves.toBe('resumed-agent')
      expect(coordinator.hasInFlight('seat')).toBe(false)
    } finally {
      coordinator.dispose()
    }
  })

  it('a refused or failed unload hands the waiter the runtime that is still live', async () => {
    const runtime = { live: 'still-live-agent' }
    for (const outcome of ['refused', 'threw'] as const) {
      const { coordinator, startMaterialize } = unloadCoordinator(runtime)
      try {
        const hold = coordinator.holdDuring('seat', async () => {
          if (outcome === 'threw') throw new Error('teardown failed')
          return false
        }, async () => startMaterialize('seat'))
        const delivered = coordinator.enqueue('seat', 'route', 'foreground')!
        if (outcome === 'threw') await expect(hold).rejects.toThrow('teardown failed')
        else await hold
        await expect(delivered).resolves.toBe('still-live-agent')
        expect(coordinator.hasInFlight('seat')).toBe(false)
      } finally {
        coordinator.dispose()
      }
    }
  })

  it('a wake that comes once the release has settled is never handed a missing runtime', async () => {
    // Whatever the microtask the wake lands on: counted as a waiter (the resumed runtime) or after the slot is given up
    // (a fresh wake of its own), never the flight of a hold that resumed nothing.
    for (let depth = 0; depth <= 12; depth += 1) {
      const startMaterialize = vi.fn(async (_id: string) => 'fresh-agent')
      const coordinator = new WakeCoordinator<string>({ config: () => ({}), readRssBytes: () => 0, readLogSizeBytes: () => 0, startMaterialize })
      try {
        let joined: Promise<string> | undefined
        const resumed = vi.fn(async () => 'resumed-agent')
        const held = coordinator.holdDuring('seat', async () => {
          let chain = Promise.resolve()
          for (let i = 0; i < depth; i += 1) chain = chain.then(() => {})
          void chain.then(() => { joined = coordinator.enqueue('seat', 'route', 'foreground') })
          return true
        }, resumed)
        const waited = await held
        await vi.waitFor(() => { expect(joined).toBeDefined() })
        const agent = await joined
        expect(agent, `depth ${String(depth)}`).toBe(waited ? 'resumed-agent' : 'fresh-agent')
        expect(resumed).toHaveBeenCalledTimes(waited ? 1 : 0)
        expect(startMaterialize).toHaveBeenCalledTimes(waited ? 0 : 1)
      } finally {
        coordinator.dispose()
      }
    }
  })

  it('refuses to hold a slot that already has a wake in flight', async () => {
    let release!: (id: string) => void
    const coordinator = new WakeCoordinator<string>({
      config: () => ({}),
      readRssBytes: () => 0,
      readLogSizeBytes: () => 0,
      startMaterialize: () => new Promise<string>(resolve => { release = resolve }),
    })
    try {
      void coordinator.enqueue('seat', 'route', 'foreground')
      await expect(coordinator.holdDuring('seat', async () => true, async () => 'x')).rejects.toThrow('already in flight')
      release('first')
    } finally {
      coordinator.dispose()
    }
  })

  // #1488 review round 2, blocker 1: the resume belongs to a waiter. With nobody waiting the runtime
  // stays released — an unconditional resume reloaded the history right after every unload, gave
  // the memory back and restarted the idle clock, so the unload achieved nothing.
  it('does not resume when nobody waited: the runtime stays released', async () => {
    const runtime = { live: 'agent-before-unload' }
    const resume = vi.fn(async () => 'resumed-agent')
    const { coordinator, startMaterialize } = unloadCoordinator(runtime)
    try {
      let unloadFinished = false
      const anyoneWaited = await coordinator.holdDuring('seat', async () => {
        runtime.live = 'released'
        unloadFinished = true
        return true
      }, resume)
      expect(unloadFinished).toBe(true)
      expect(anyoneWaited).toBe(false)
      expect(resume).toHaveBeenCalledTimes(0)
      expect(startMaterialize).toHaveBeenCalledTimes(0)
      // Released and still released: nothing put it back.
      expect(runtime.live).toBe('released')
      expect(coordinator.hasInFlight('seat')).toBe(false)
    } finally {
      coordinator.dispose()
    }
  })

  it('resumes exactly once when a wake waited, and only after the release', async () => {
    const runtime = { live: 'agent-before-unload' }
    let finishUnload!: () => void
    const started = new Promise<void>(resolve => { finishUnload = resolve })
    const resume = vi.fn(async () => { runtime.live = 'resumed-agent'; return runtime.live })
    const coordinator = new WakeCoordinator<string>({
      config: () => ({}),
      readRssBytes: () => 0,
      readLogSizeBytes: () => 0,
      startMaterialize: () => Promise.resolve(runtime.live),
    })
    try {
      const hold = coordinator.holdDuring('seat', async () => { await started; runtime.live = 'released'; return true }, resume)
      const waiter = coordinator.enqueue('seat', 'route', 'foreground')!
      expect(resume).toHaveBeenCalledTimes(0)
      finishUnload()
      expect(await hold).toBe(true)
      await expect(waiter).resolves.toBe('resumed-agent')
      expect(resume).toHaveBeenCalledTimes(1)
    } finally {
      coordinator.dispose()
    }
  })
})

describe('#1488 a wake refusal that memory does not lift', () => {
  const MiB = 1024 * 1024
  const seat = 'session-seat0001'
  const coordinatorWith = (config: Record<string, unknown>, logBytes: number) => new WakeCoordinator<string>({
    config: () => config,
    // Far over any budget: check() answers memory-budget first, lastingRefusal() looks past it.
    readRssBytes: () => 64 * 1024 * MiB,
    readLogSizeBytes: () => logBytes,
    readHeapStats: () => ({ heapUsed: 64 * 1024 * MiB, heapSizeLimit: 64 * 1024 * MiB }),
    startMaterialize: async () => 'agent',
  })

  it.each([
    ['an excluded session', { excludeSessions: [seat] }, 0, 'excluded'],
    ['a log over wakeMaxLogMiB under policy queue', { maxLogMiB: 50, overLimitPolicy: 'queue' }, 60 * MiB, 'log-too-large'],
    ['a log over wakeMaxLogMiB under policy skip', { maxLogMiB: 50, overLimitPolicy: 'skip' }, 60 * MiB, 'log-too-large'],
    ['a log over wakeMaxLogMiB under policy defer, which lets a route wake load it', { maxLogMiB: 50, overLimitPolicy: 'defer' }, 60 * MiB, undefined],
    ['a log under wakeMaxLogMiB while memory is over budget', { maxLogMiB: 50, overLimitPolicy: 'queue', memoryBudgetMiB: 100 }, MiB, undefined],
    ['a log over wakeMaxLogMiB while memory is over budget', { maxLogMiB: 50, overLimitPolicy: 'queue', memoryBudgetMiB: 100 }, 60 * MiB, 'log-too-large'],
    ['#1525: a log within wakeMaxLogMiB whose own replay estimate reaches the budget', { maxLogMiB: 50, overLimitPolicy: 'queue', memoryBudgetMiB: 100 }, 20 * MiB, 'heap-expansion'],
    ['#1525: the same log with no log size check (wakeMaxLogMiB 0)', { maxLogMiB: 0, overLimitPolicy: 'queue', memoryBudgetMiB: 100 }, 20 * MiB, 'heap-expansion'],
  ])('%s', (_case, config, logBytes, reason) => {
    const coordinator = coordinatorWith(config, logBytes)
    try {
      if (config.memoryBudgetMiB !== undefined) expect(coordinator.check(seat, 'route')).toMatchObject({ allow: false, reason: 'memory-budget' })
      expect(coordinator.lastingRefusal(seat, 'route')?.reason).toBe(reason)
    } finally {
      coordinator.dispose()
    }
  })
})

describe('#1512 heldReason: why a queued wake waits', () => {
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  // One wake loads at a time, and the budget is 100 MiB.
  function coordinatorFor(policy: 'queue' | 'skip' | 'defer') {
    const memory = { rss: 50 * MIB, heap: 0 }
    const finish: Array<() => void> = []
    const c = new WakeCoordinator<string>({
      config: () => ({ memoryBudgetMiB: 100, maxConcurrent: 1, overLimitPolicy: policy }), readRssBytes: () => memory.rss, readLogSizeBytes: () => 0,
      readHeapStats: () => ({ heapUsed: memory.heap, heapSizeLimit: 4288 * MIB }),
      startMaterialize: id => new Promise<string>(resolve => { finish.push(() => { resolve(id) }) }),
    })
    return { c, memory, finish }
  }
  it.each(['skip', 'defer'] as const)('under %s, is the host-wide hold of the wake the drain stopped at, and of every wake queued behind it', async policy => {
    const { c, memory, finish } = coordinatorFor(policy)
    try {
      void c.enqueue('x', 'route', 'foreground')
      memory.rss = 150 * MIB
      void c.enqueue('m', 'route', 'foreground').catch(() => {})
      void c.enqueue('n', 'route', 'foreground').catch(() => {})
      // Waiting for the one slot is not being held.
      expect([c.heldReason('m'), c.heldReason('n')]).toEqual([undefined, undefined])
      finish.shift()!()
      await flush()
      expect([c.heldReason('x'), c.heldReason('m'), c.heldReason('n')]).toEqual([undefined, 'memory-budget', 'memory-budget'])
      expect(c.snapshot().queuedBlocked.map(record => record.id)).toEqual(['m'])
      memory.rss = 50 * MIB
      c.poke()
      expect([c.heldReason('m'), c.heldReason('n')]).toEqual([undefined, undefined])
    } finally { c.dispose() }
  })
  it('#1524: is heap-budget when the V8 heap, not RSS, is over the budget', async () => {
    const { c, memory, finish } = coordinatorFor('defer')
    try {
      void c.enqueue('x', 'route', 'foreground')
      memory.heap = 150 * MIB
      void c.enqueue('m', 'route', 'foreground').catch(() => {})
      finish.shift()!()
      await flush()
      expect(c.heldReason('m')).toBe('heap-budget')
      memory.heap = 0
      c.poke()
      expect(c.heldReason('m')).toBeUndefined()
    } finally { c.dispose() }
  })
  it('under queue, is a wake\'s own hold only, once something asks for it: one queued behind it waits for the slot', () => {
    const { c, memory } = coordinatorFor('queue')
    try {
      memory.rss = 150 * MIB
      void c.enqueue('b', 'reconcile', 'background').catch(() => {})
      // Queued by the host itself: nothing waits for it.
      expect([c.snapshot().queuedBlocked.map(record => record.id), c.heldReason('b')]).toEqual([['b'], undefined])
      memory.rss = 50 * MIB
      void c.enqueue('x', 'route', 'foreground')
      memory.rss = 150 * MIB
      void c.enqueue('b', 'route', 'foreground')!.catch(() => {})
      void c.enqueue('m', 'route', 'foreground')!.catch(() => {})
      expect([c.heldReason('b'), c.heldReason('m')]).toEqual(['memory-budget', undefined])
    } finally { c.dispose() }
  })
})
