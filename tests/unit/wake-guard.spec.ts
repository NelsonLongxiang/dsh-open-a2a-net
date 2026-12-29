/**
 * #990: what the load of a session must pass (the exclude list, the memory budget over RSS and V8's heap), and that one is
 * loaded at a time.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isWakeExcludedSession } from '../../src/config.ts'
import { getHeapStatistics } from 'node:v8'
import { zstdCompressSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, Config as ConfigSchema, type Config } from '../../src/index.ts'
import { IDLE_UNLOAD_SETTLE_MS, IDLE_UNLOAD_SWEEP_INTERVAL_MS } from '../../src/superagent/host/member-idle-unload.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { countLogHeapBytes } from '../../src/log-heap-estimate.ts'
import {
  WAKE_HEAP_BUDGET_RATIO,
  WAKE_HEAP_HEADROOM_RATIO,
  WAKE_LOG_EXPANSION_FACTOR,
  WakeCoordinator,
  checkWakeAdmission,
  collectGarbage,
  computeDefaultWakeMemoryBudgetMiB,
  estimateWakeHeapExpansionBytes,
  heapPressureWarning,
  readProcessSwapBytes,
  isSessionWakeExcluded,
  wakeRefusalText,
} from '../../src/wake-guard.ts'

vi.mock('../../src/log-heap-estimate.ts', { spy: true })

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

  it('refuses a wake at RSS plus swap budget and admits after swap falls, preserving RSS measurements', () => {
    let swap = 800 * MIB
    const coordinator = new WakeCoordinator({
      config: () => ({ memoryBudgetMiB: 2800 }),
      readRssBytes: () => 2000 * MIB,
      readSwapBytes: () => swap,
      readLogSizeBytes: () => 0,
      startMaterialize: () => Promise.resolve('live'),
    })
    try {
      expect(coordinator.check('seat')).toMatchObject({ allow: false, reason: 'memory-budget', rssBytes: 2000 * MIB, swapBytes: 800 * MIB })
      expect(coordinator.snapshot()).toMatchObject({ rssMiB: 2000, swapMiB: 800 })
      swap = 799 * MIB
      expect(coordinator.check('seat')).toEqual({ allow: true })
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
    superagentIdleUnload: false,
    wakeExcludeSessions: [],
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
    // A member listed by its short id is not woken.
    expect(checkWakeAdmission({ sessionId: id, config: { excludeSessions: ['b1111111'] }, logSizeBytes: 1 * MIB, rssBytes: 100 * MIB }))
      .toMatchObject({ allow: false, reason: 'excluded' })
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

  it('enforces the exclude list and the memory budget, and nothing when neither is set', () => {
    const id = '2d98ac34-1111-4222-8333-444444444444'
    // No guard configured at the primitive boundary: a 317 MiB log and 7.5 GiB RSS are admitted.
    expect(checkWakeAdmission({ sessionId: id, config: {}, logSizeBytes: 317 * MIB, rssBytes: 7_500 * MIB })).toEqual({ allow: true })
    expect(checkWakeAdmission({ sessionId: id, config: { excludeSessions: ['2d98ac34'] }, logSizeBytes: 1 * MIB, rssBytes: 100 * MIB }))
      .toMatchObject({ allow: false, reason: 'excluded' })
    expect(checkWakeAdmission({ sessionId: id, config: { memoryBudgetMiB: 4_096 }, logSizeBytes: 1 * MIB, rssBytes: 4_096 * MIB }))
      .toMatchObject({ allow: false, reason: 'memory-budget' })
    // The size of a log alone keeps nobody from being woken: its estimated expansion against the budget does.
    expect(checkWakeAdmission({ sessionId: id, config: { memoryBudgetMiB: 4_096 }, logSizeBytes: 170 * MIB, rssBytes: 1_000 * MIB, heapUsedBytes: 500 * MIB }))
      .toEqual({ allow: true })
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
    const p1 = coord.enqueue('s1')!
    const p1Dup = coord.enqueue('s1')!
    const p2 = coord.enqueue('s2')!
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

  it('reads neither the log nor the memory without a budget, nor for an excluded session', async () => {
    let memoryBudgetMiB = 0
    const readLogSizeBytes = vi.fn(() => 200 * MIB)
    const readRssBytes = vi.fn(() => 500 * MIB)
    const coord = new WakeCoordinator<string>({
      config: () => ({ excludeSessions: ['session-excluded'], maxConcurrent: 0, memoryBudgetMiB }),
      readRssBytes,
      readHeapStats: () => ({ heapUsed: 100 * MIB, heapSizeLimit: 4288 * MIB }),
      readLogSizeBytes,
      startMaterialize: (id) => Promise.resolve(`agent:${id}`),
    })
    expect(coord.check('session-1')).toEqual({ allow: true })
    expect(await coord.enqueue('session-1')!).toBe('agent:session-1')
    memoryBudgetMiB = 1_000
    expect(coord.check('session-excluded')).toMatchObject({ allow: false, reason: 'excluded' })
    expect([readLogSizeBytes, readRssBytes].map(read => read.mock.calls.length)).toEqual([0, 0])
    expect(coord.check('session-1')).toMatchObject({ allow: false, reason: 'heap-expansion' })
    // It looks twice before it refuses, and in between at what the process takes.
    expect([readLogSizeBytes, readRssBytes].map(read => read.mock.calls.length)).toEqual([2, 3])
    coord.dispose()
  })

  it('goes by what was counted over a log before it refuses a session for it, and only when the most a log of its size may take does not fit', () => {
    const readLogHeapBytes = vi.fn((id: string) => id === 'talk' ? 900 * MIB : id === 'tables' ? 3_300 * MIB : undefined)
    const coord = new WakeCoordinator<string>({
      config: () => ({ memoryBudgetMiB: 3_216 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed: 500 * MIB, heapSizeLimit: 4_288 * MIB }),
      readLogSizeBytes: id => (id === 'small' ? 20 : 200) * MIB,
      readLogHeapBytes,
      startMaterialize: id => Promise.resolve(id),
    })
    expect([coord.check('small'), coord.lastingRefusal('small')]).toEqual([{ allow: true }, undefined])
    expect(readLogHeapBytes).not.toHaveBeenCalled()
    // 200 MiB may take 4,000 in the heap. This one takes 900.
    expect([coord.check('talk'), coord.lastingRefusal('talk')]).toEqual([{ allow: true }, undefined])
    for (const [id, bytes] of [['tables', 3_300], ['not counted', 4_000]] as const) {
      const refused = { allow: false, reason: 'heap-expansion', logSizeBytes: 200 * MIB, estimatedExpansionBytes: bytes * MIB, detail: expect.stringContaining(`${String(bytes)}.0 MiB est. wake expansion`) }
      expect([coord.check(id), coord.lastingRefusal(id)]).toMatchObject([refused, refused])
    }
    coord.dispose()
  })

  it('refuses a wake at once when its log would not fit, also one that waited for its turn, and goes on with the next', async () => {
    let release!: (id: string) => void
    const startMaterialize = vi.fn((id: string) => id === 'held'
      ? new Promise<string>(resolve => { release = resolve })
      : Promise.resolve(id))
    const coord = new WakeCoordinator({
      config: () => ({ maxConcurrent: 1, memoryBudgetMiB: 3216 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed: 200 * MIB, heapSizeLimit: 4288 * MIB }),
      readLogSizeBytes: id => (id === 'big' ? 450 : 1) * MIB,
      startMaterialize,
    })
    try {
      await expect(coord.enqueue('big')).rejects.toMatchObject({ reason: 'heap-expansion' })
      const held = coord.enqueue('held')!
      const blocked = expect(coord.enqueue('big')).rejects.toMatchObject({ reason: 'heap-expansion' })
      const small = coord.enqueue('small')!
      release('held')
      await held
      await blocked
      await expect(small).resolves.toBe('small')
      expect(startMaterialize.mock.calls.map(([id]) => id)).toEqual(['held', 'small'])
      expect(coord.snapshot()).toMatchObject({ queued: 0, recentBlocked: [{ id: 'big' }, { id: 'big', reason: 'heap-expansion' }] })
    } finally {
      coord.dispose()
    }
  })

  it('refuses the wakes that waited when memory is short once their turn comes, and nobody is held until it frees', async () => {
    let heapUsed = 200 * MIB
    let release!: (id: string) => void
    const startMaterialize = vi.fn((id: string) => id === 'held'
      ? new Promise<string>(resolve => { release = resolve })
      : Promise.resolve(id))
    const coord = new WakeCoordinator({
      config: () => ({ maxConcurrent: 1, memoryBudgetMiB: 6553 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed, heapSizeLimit: 4288 * MIB }),
      readLogSizeBytes: () => 1 * MIB,
      startMaterialize,
    })
    try {
      const held = coord.enqueue('held')!
      const waiting = ['s1', 's2'].map(id => expect(coord.enqueue(id)).rejects.toMatchObject({ reason: 'heap-budget' }))
      heapUsed = 3859 * MIB
      release('held')
      await held
      await Promise.all(waiting)
      expect(coord.snapshot()).toMatchObject({ active: 0, queued: 0 })
      heapUsed = 200 * MIB
      await expect(coord.enqueue('s1')).resolves.toBe('s1')
      expect(startMaterialize.mock.calls.map(([id]) => id)).toEqual(['held', 's1'])
    } finally {
      coord.dispose()
    }
  })

  it('uses inclusive heap thresholds and gives relevant recovery steps for each pressure source', () => {
    const base = { sessionId: 'seat', config: { memoryBudgetMiB: 3216 }, rssBytes: 600 * MIB, heapSizeLimitBytes: 4288 * MIB }
    const expectRefusal = (admission: ReturnType<typeof checkWakeAdmission>, reason: string, guidance: string) => {
      expect(admission).toMatchObject({ allow: false, reason })
      if (admission.allow) throw new Error('expected a refused admission')
      const message = wakeRefusalText(admission.reason, admission.detail)
      expect(message).toContain(guidance)
      expect(message).toContain('hen retry the route')
    }
    expectRefusal(checkWakeAdmission({ ...base, rssBytes: 3216 * MIB }), 'memory-budget', 'Let host RSS fall below the budget')
    expectRefusal(checkWakeAdmission({ ...base, heapUsedBytes: 3216 * MIB }), 'heap-budget', 'Wait for V8 heap usage to fall below the ceiling')
    expectRefusal(checkWakeAdmission({ ...base, heapUsedBytes: (3216 - WAKE_LOG_EXPANSION_FACTOR) * MIB, logSizeBytes: MIB }), 'heap-expansion', 'ask the owner for a higher wakeMemoryBudgetMiB')
    const heapCeiling = Math.floor(4288 * MIB * WAKE_HEAP_HEADROOM_RATIO)
    const highBudget = { ...base, config: { memoryBudgetMiB: 6553 } }
    expectRefusal(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling }), 'heap-budget', 'restart the host in a maintenance window')
    expectRefusal(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling - WAKE_LOG_EXPANSION_FACTOR * MIB, logSizeBytes: MIB }), 'heap-expansion', 'Wait until sessions at work on the host have gone to sleep')
    expect(checkWakeAdmission({ ...highBudget, heapUsedBytes: heapCeiling - WAKE_LOG_EXPANSION_FACTOR * MIB - 1, logSizeBytes: MIB })).toMatchObject({ allow: true })
  })

  it('wakes one at a time with maxConcurrent=1, in the order they came, and one flight per session; one the host loads by itself meanwhile waits no longer', async () => {
    let current = 0
    let peak = 0
    const started: string[] = []
    const gates = new Map<string, () => void>()
    const coord = new WakeCoordinator<string>({
      config: () => ({ maxConcurrent: 1, memoryBudgetMiB: 4_000 }),
      readRssBytes: () => 1_000 * MIB,
      readLogSizeBytes: () => 5 * MIB,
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
    const p1 = coord.enqueue('s1')!
    expect(coord.enqueue('s1')).toBe(p1)
    const p2 = coord.enqueue('s2')!
    expect(coord.enqueue('s2')).toBe(p2)
    const p3 = coord.enqueue('s3')!, p4 = coord.enqueue('s4')!
    expect(started).toEqual(['s1'])
    expect(coord.snapshot()).toMatchObject({ active: 1, queued: 3, activeIds: ['s1'], queuedIds: ['s2', 's3', 's4'] })
    coord.arrived('s3', 'loaded by the host')
    expect(await p3).toBe('loaded by the host')
    expect(coord.snapshot()).toMatchObject({ active: 1, queued: 2, activeIds: ['s1'], queuedIds: ['s2', 's4'] })
    expect([coord.hasInFlight('s3'), coord.hasInFlight('s2')]).toEqual([false, true])
    for (const [id, flight] of [['s1', p1], ['s2', p2], ['s4', p4]] as const) {
      await vi.waitFor(() => { expect(gates.has(id)).toBe(true) })
      gates.get(id)!()
      expect(await flight).toBe(`agent:${id}`)
    }
    expect(started).toEqual(['s1', 's2', 's4'])
    expect(peak).toBe(1)
    expect(coord.snapshot()).toMatchObject({ active: 0, queued: 0 })
    coord.dispose()
  })
})

describe('what is not in use, when memory is short', () => {
  it('is given back before a wake is refused: the guard looks once more, and only for a session it may load at all', async () => {
    let heapUsed = 3_000 * MIB
    const giveBack = vi.fn(() => { const freed = heapUsed - 500 * MIB; heapUsed -= freed; return freed })
    const coord = new WakeCoordinator<string>({
      config: () => ({ excludeSessions: ['session-excluded'], maxConcurrent: 0, memoryBudgetMiB: 3_216 }),
      readRssBytes: () => 600 * MIB,
      readHeapStats: () => ({ heapUsed, heapSizeLimit: 4_288 * MIB }),
      readLogSizeBytes: id => (id === 'big' ? 140 : 20) * MIB,
      startMaterialize: id => Promise.resolve(id),
      giveBack,
    })
    try {
      expect(coord.check('session-excluded')).toMatchObject({ allow: false, reason: 'excluded' })
      expect(giveBack).not.toHaveBeenCalled()
      await expect(coord.enqueue('small')).resolves.toBe('small')
      expect(coord.check('small')).toEqual({ allow: true })
      expect(giveBack).toHaveBeenCalledTimes(1)
      await expect(coord.enqueue('big')).rejects.toMatchObject({ reason: 'heap-expansion' })
    } finally { coord.dispose() }
  })

  it('counts at once for the process too, which shrinks some seconds later', async () => {
    let heapUsed = 2_100 * MIB, at = 0
    const coord = new WakeCoordinator<string>({
      config: () => ({ excludeSessions: [], maxConcurrent: 0, memoryBudgetMiB: 2_048 }),
      readRssBytes: () => 2_340 * MIB,
      readHeapStats: () => ({ heapUsed, heapSizeLimit: 4_288 * MIB }),
      readLogSizeBytes: () => MIB,
      startMaterialize: id => Promise.resolve(id),
      giveBack: () => { const freed = Math.max(0, heapUsed - 610 * MIB); heapUsed -= freed; return freed },
      now: () => at,
    })
    try {
      // The same wake is asked about again on its way.
      expect(coord.check('one')).toEqual({ allow: true })
      await expect(coord.enqueue('one')).resolves.toBe('one')
      // What it still holds after that is in use.
      at = 11_000
      expect(coord.check('one')).toMatchObject({ allow: false, reason: 'memory-budget', rssBytes: 2_340 * MIB })
    } finally { coord.dispose() }
  })

  it('and counts for what it was: still over the budget without it, the wake is refused as before; after ten seconds, or once the process takes less, what it takes counts', () => {
    let rss = 3_000 * MIB, frees = 300 * MIB, at = 0
    const coord = new WakeCoordinator<string>({
      config: () => ({ excludeSessions: [], maxConcurrent: 0, memoryBudgetMiB: 2_048 }),
      readRssBytes: () => rss,
      readHeapStats: () => ({ heapUsed: 1_000 * MIB, heapSizeLimit: 4_288 * MIB }),
      readLogSizeBytes: () => MIB,
      startMaterialize: id => Promise.resolve(id),
      // Some of it the process has let go of by the time it is asked again.
      giveBack: () => { if (frees > 0) rss -= 100 * MIB; return frees },
      now: () => at,
    })
    const refused = (of: number) => ({ allow: false, reason: 'memory-budget', rssBytes: of * MIB })
    try {
      expect(coord.check('one')).toMatchObject(refused(2_700))
      // The state shows what the process takes.
      expect(coord.snapshot().rssMiB).toBe(2_900)
      frees = 0; at = 9_999
      expect(coord.check('one')).toMatchObject(refused(2_700))
      rss = 2_000 * MIB
      expect(coord.check('one')).toEqual({ allow: true })
      rss = 3_000 * MIB; at = 10_000
      expect(coord.check('one')).toMatchObject(refused(3_000))
    } finally { coord.dispose() }
  })

  it('is collected with what the host has for it, when it was started that way', () => {
    const gc = vi.fn()
    vi.stubGlobal('gc', gc)
    try { collectGarbage() } finally { vi.unstubAllGlobals() }
    expect(gc).toHaveBeenCalledTimes(1)
  })

  it('is collected at once, and nobody else is shown how', async () => {
    const unheld = (): WeakRef<object> => new WeakRef({ text: 'nobody holds this' })
    const seen = unheld()
    // What a WeakRef names is held until the job that made it is over.
    await new Promise(resolve => setImmediate(resolve))
    collectGarbage()
    expect(seen.deref()).toBeUndefined()
    expect(runInNewContext('typeof gc')).toBe('undefined')
  })
})

describe('#990 the wake guard on a host', () => {
  it('has a budget and one wake at a time by default, and takes a config that still names settings it no longer has, and keeps those', () => {
    expect(ConfigSchema()).toMatchObject({ wakeExcludeSessions: [], wakeMaxConcurrent: 1 })
    expect(ConfigSchema().wakeMemoryBudgetMiB).toBeGreaterThan(0)
    expect(ConfigSchema({ wakeMaxConcurrent: 0, wakeMemoryBudgetMiB: 0 })).toMatchObject({ wakeMaxConcurrent: 0, wakeMemoryBudgetMiB: 0 })
    const old = { teamScopeInfo: false, wakeJoinedOnBoot: true, wakeReconcile: true, wakeMaxLogMiB: 160, wakeOverLimitPolicy: 'skip' }
    expect(ConfigSchema(old as never)).toMatchObject({ ...old, wakeMaxConcurrent: 1 })
  })

  it('refuses to wake an excluded session, and wakes one session at a time', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-route-'))
    const excludedId = '2d98ac34-0000-4000-8000-000000000021'
    const targetA = '11111111-0000-4000-8000-000000000023'
    const targetB = '22222222-0000-4000-8000-000000000024'
    writeJoined(home, [excludedId, targetA, targetB])
    writeSessionLog(home, targetA, 32 * 1024)
    writeSessionLog(home, targetB, 32 * 1024)

    const host = await createHost(home, {
      wakeExcludeSessions: ['2d98ac34'],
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

      // An excluded target is refused immediately without calling resolveAgent.
      const resExcl = await postDirect('dsh/2d98ac34')
      expect(resExcl.error).toContain('wakeExcludeSessions')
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
      config: { memoryBudgetMiB: defaultBudget16G },
      logSizeBytes: 48 * MIB,
      rssBytes: 3_859 * MIB,
      heapUsedBytes: 3_500 * MIB,
      heapSizeLimitBytes: 4_288 * MIB,
    })
    expect(reproNearOom).toMatchObject({ allow: false, reason: 'memory-budget' })

    // Even when an operator manually sets wakeMemoryBudgetMiB above V8 heap_size_limit (e.g. 6553 MiB),
    // heapUsed + estimated wake expansion still blocks before crossing 85% of V8 heap_size_limit!
    const heapLimitBytes = 4_288 * MIB
    const estimated = estimateWakeHeapExpansionBytes(48 * MIB)
    expect(estimated).toBe(48 * MIB * WAKE_LOG_EXPANSION_FACTOR)
    const manualBudgetTooHigh = checkWakeAdmission({
      sessionId: 'b'.repeat(64),
      config: { memoryBudgetMiB: 6_553 },
      logSizeBytes: 48 * MIB,
      rssBytes: 3_500 * MIB,
      heapUsedBytes: 2_700 * MIB, // 2700 + 960 = 3660 MiB >= 85% * 4288 (3644.8 MiB)
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(manualBudgetTooHigh).toMatchObject({
      allow: false,
      reason: 'heap-expansion',
      heapUsedBytes: 2_700 * MIB,
      heapSizeLimitBytes: heapLimitBytes,
      estimatedExpansionBytes: 960 * MIB,
    })
    expect(manualBudgetTooHigh.allow === false && manualBudgetTooHigh.detail).toContain(
      `${String(Math.round(WAKE_HEAP_HEADROOM_RATIO * 100))}% of V8 heap_size_limit`,
    )

    // Marginal expansion check against wakeMemoryBudgetMiB: same host admits a small 1 MiB log but blocks a 45 MiB log.
    const smallWake = checkWakeAdmission({
      sessionId: 'c'.repeat(64),
      config: { memoryBudgetMiB: 3_216 },
      logSizeBytes: 1 * MIB,
      rssBytes: 3_000 * MIB,
      heapUsedBytes: 2_900 * MIB, // 2900 + 20 = 2920 < 3216
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(smallWake).toMatchObject({ allow: true })

    const largeWake = checkWakeAdmission({
      sessionId: 'd'.repeat(64),
      config: { memoryBudgetMiB: 3_216 },
      logSizeBytes: 45 * MIB,
      rssBytes: 3_000 * MIB,
      heapUsedBytes: 2_900 * MIB, // 2900 + 900 = 3800 >= 3216
      heapSizeLimitBytes: heapLimitBytes,
    })
    expect(largeWake).toMatchObject({
      allow: false,
      reason: 'heap-expansion',
      estimatedExpansionBytes: 900 * MIB,
    })
  })

  it('counts one log after the other, and none any more once the plugin is gone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-counts-'))
    const ids = [1, 2, 3].map(n => `77777777-0000-4000-8000-00000000007${String(n)}`)
    writeJoined(home, ids)
    const paths = ids.map(id => { const path = writeSessionLog(home, id, 0); writeFileSync(path, '{}\n'); return path })
    const counts = () => vi.mocked(countLogHeapBytes).mock.calls.filter(([path]) => paths.includes(path))
    const host = await createHost(home)
    host.start()
    await host.dispose()
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(counts()).toHaveLength(1)
    const next = await createHost(home)
    next.start()
    await vi.waitFor(() => { expect(counts()).toHaveLength(4) }, 5_000)
    await next.dispose()
  })

  it('#990 P1 host integration: blocks 48 MiB cold wake when heapUsed + expansion exceeds headroom, allows 1 MiB wake, and reports heap stats in state', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-wake-heap-p1-'))
    const bigId = '44444444-0000-4000-8000-000000000061'
    const tinyId = '55555555-0000-4000-8000-000000000062'
    const talkId = '66666666-0000-4000-8000-000000000063'
    writeJoined(home, [bigId, tinyId, talkId])
    writeSessionLog(home, bigId, 48 * MIB, true)
    writeSessionLog(home, tinyId, 1 * MIB, true)
    const lateId = '88888888-0000-4000-8000-000000000081'
    const late = writeSessionLog(home, lateId, 0)
    writeFileSync(late, '{}\n')
    // 1.4 MiB on disk: by its size it may take 27 in the heap; what is in it takes 8.
    const talk = writeSessionLog(home, talkId, 0, true)
    const said = () => `${randomBytes(4 * 1024).toString('hex')}\n`.repeat(2)
    writeFileSync(talk, Buffer.concat(Array.from({ length: 8 }, () => zstdCompressSync(Array.from({ length: 40 }, said).join('')))))

    const host = await createHost(home, {
      wakeMaxConcurrent: 1,
      wakeMemoryBudgetMiB: 3_216,
      teamScope: false,
      originClaimWindow: true,
    })
    const woken: string[] = []
    let swapBytes = 200 * MIB, heapUsed = 2_950 * MIB
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => ({
      rss: 3_050 * MIB,
      swapBytes,
      heapUsed, // + 48*20 (960 MiB) = 3910 MiB >= 3216 MiB; + 1*20 (20 MiB) = 2970 MiB < 3216 MiB
      heapSizeLimit: 4_288 * MIB,
    })) as never)
    host.ctx.provide('sessionController', {
      list: async () => ({ items: [{ sessionId: lateId, projections: { values: {} } }] }),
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
      expect(blocked.error).toContain('ask the owner for a higher wakeMemoryBudgetMiB')
      expect(woken).toEqual([])

      const allowed = await postDirect(tinyId)
      expect(allowed.error).toBeUndefined()
      expect(woken).toEqual([tinyId])

      // It was counted when the host started, and is not again as long as it stays as it is, however often somebody asks for the session.
      const counts = (log = talk) => vi.mocked(countLogHeapBytes).mock.settledResults.filter((_, n) => vi.mocked(countLogHeapBytes).mock.calls[n]![0] === log)
      await vi.waitFor(() => { expect(counts()).toEqual([{ type: 'fulfilled', value: expect.any(Number) }]) }, 5_000)
      heapUsed = 3_212 * MIB
      for (const asked of [1, 2]) expect((await postDirect(talkId)).error, `asked ${String(asked)}`).toMatch(/ [78]\.\d MiB est\. wake expansion/)
      heapUsed = 3_200 * MIB
      expect((await postDirect(talkId)).error).toBeUndefined()
      expect([woken, counts().length]).toEqual([[tinyId, talkId], 1])
      // However odd a log is, counting it ends where its size says enough.
      expect(vi.mocked(countLogHeapBytes)).toHaveBeenCalledWith(talk, 20 * statSync(talk).size)
      // What was said meanwhile counts once it is no longer loaded. Something else holds the file just then: a wake goes by its size, and has it counted again.
      vi.mocked(countLogHeapBytes).mockResolvedValueOnce(undefined)
      appendFileSync(talk, zstdCompressSync('{}\n'))
      const agent = host.agents.map.get(talkId)!
      host.agents.map.delete(talkId)
      host.ctx.emit('agent/disposed', { agent })
      const [number, nothing] = [expect.any(Number), undefined].map(value => ({ type: 'fulfilled', value }))
      await vi.waitFor(() => { expect(counts()).toEqual([number, nothing]) }, 5_000)
      heapUsed = 3_212 * MIB
      expect((await postDirect(talkId)).error).toMatch(/ 2\d\.\d MiB est\. wake expansion/)
      await vi.waitFor(() => { expect(counts()).toEqual([number, nothing, number]) }, 5_000)

      // One that joins while it is not loaded is counted then.
      expect(counts(late)).toEqual([])
      expect((await fetch(`${host.url}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: lateId }) })).status).toBe(200)
      await vi.waitFor(() => { expect(counts(late)).toEqual([{ type: 'fulfilled', value: expect.any(Number) }]) }, 5_000)

      const state = await (await fetch(`${host.url}/__dsh_a2a/state`)).json() as {
        wakeGuard: { rssMiB: number; swapMiB?: number; heapUsedMiB?: number; heapSizeLimitMiB?: number; recentBlocked: Array<{ id: string; reason: string; estimatedExpansionBytes?: number; swapBytes?: number }> }
      }
      expect(state.wakeGuard.rssMiB).toBe(3050)
      expect(state.wakeGuard.swapMiB).toBe(0)
      expect(state.wakeGuard.recentBlocked.some(b => b.id === tinyId && b.reason === 'memory-budget' && b.swapBytes === 200 * MIB)).toBe(true)
      expect(state.wakeGuard.heapUsedMiB).toBe(3212)
      expect(state.wakeGuard.heapSizeLimitMiB).toBe(4288)
      expect(state.wakeGuard.recentBlocked.some(b => b.id === bigId && b.reason === 'heap-expansion' && b.estimatedExpansionBytes === 960 * MIB)).toBe(true)
    } finally {
      await host.dispose()
    }
  })

  it('keeps counted across sweeps while the log exists on disk, drops counted once the log is gone, and cleans droppedAt on leave', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-capped-trackers-'))
    const stayId = '77777777-0000-4000-8000-000000000071'
    const leaveId = '77777777-0000-4000-8000-000000000072'
    writeJoined(home, [stayId, leaveId])
    const stayLog = writeSessionLog(home, stayId, 0)
    const leaveLog = writeSessionLog(home, leaveId, 0)
    const bigLine = `${JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'a'.repeat(30) } })}\n`
    const bigContent = bigLine.repeat(7_500)
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000)
    writeFileSync(stayLog, '{}\n')
    writeFileSync(leaveLog, bigContent)
    utimesSync(leaveLog, fixedTime, fixedTime)
    const beforeMtime = statSync(leaveLog).mtimeMs

    const ownerToken = issueOwnerDelegate(join(home, 'a2a', 'owner-delegates.json'), 'd-wake', 30, {
      read: p => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
      write: (p, text) => { writeFileSync(p, text) },
      now: () => new Date(),
      random: () => ({ id: 'd-wake', token: 'dshod_wake-cap-test' }),
    }).token

    const host = await createHost(home, { wakeMemoryBudgetMiB: 20, teamScope: false, originClaimWindow: true })
    host.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 6 * MIB, heapUsed: 6 * MIB, heapSizeLimit: 40 * MIB })) as never)
    host.ctx.provide('sessionController', {
      list: async () => ({ items: [{ sessionId: stayId, projections: { values: {} } }, { sessionId: leaveId, projections: { values: {} } }] }),
      resolveAgent: async (id: string) => ({ agent: fakeAgent(id) }),
    } as never)
    host.ctx.provide('sessionPersistence', { list: async () => [{ header: { id: stayId } }, { header: { id: leaveId } }] } as never)
    const countCallsFor = (log: string) => vi.mocked(countLogHeapBytes).mock.calls.filter(([p]) => p === log).length
    const stateRow = async (id: string) => ((await (await fetch(`${host.url}/__dsh_a2a/state`)).json()) as { sessions: Array<{ id: string; asleepSince?: number }> }).sessions.find(s => s.id === id)
    const wakeRow = async (id: string) => ((await (await fetch(`${host.url}/__dsh_a2a/user/sessions`, { headers: { 'X-DSH-Owner-Delegate': ownerToken } })).json()) as { sessions: Array<{ id: string; wake?: { takes: number; limit: number } }> }).sessions.find(s => s.id === id)?.wake
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      host.start()
      await vi.waitFor(() => { expect(countCallsFor(stayLog)).toBe(1); expect(countCallsFor(leaveLog)).toBe(1) }, 5_000)

      // Load both joined sessions, then dispose both at a distinct timestamp so droppedAt records their sleep time.
      const stayAgent = fakeAgent(stayId), leaveAgent = fakeAgent(leaveId)
      for (const [id, ag] of [[stayId, stayAgent], [leaveId, leaveAgent]] as const) {
        host.agents.map.set(id, ag)
        host.ctx.emit('agent/created', { agent: ag })
      }
      const disposedAt = Date.now() + 60_000
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(disposedAt)
      try {
        for (const [id, ag] of [[stayId, stayAgent], [leaveId, leaveAgent]] as const) {
          host.agents.map.delete(id)
          host.ctx.emit('agent/disposed', { agent: ag })
        }
      } finally { nowSpy.mockRestore() }

      expect((await stateRow(stayId))?.asleepSince).toBe(disposedAt)
      expect((await stateRow(leaveId))?.asleepSince).toBe(disposedAt)
      const initialWake = await vi.waitFor(async () => { const w = await wakeRow(leaveId); expect(w).toBeDefined(); return w! }, 5_000)
      expect(initialWake.limit).toBe(20)
      expect(countCallsFor(leaveLog)).toBe(1)

      // Leave the network (neither joined nor loaded) and sweep twice: droppedAt is cleaned, counted is preserved while the log remains on disk.
      expect((await fetch(`${host.url}/__dsh_a2a/leave`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: leaveId }) })).status).toBe(200)
      await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_SWEEP_INTERVAL_MS)
      await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_SWEEP_INTERVAL_MS)
      expect((await fetch(`${host.url}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: leaveId }) })).status).toBe(200)

      // Re-asking the owner list immediately shows wake without recounting the log.
      expect(await wakeRow(leaveId)).toStrictEqual(initialWake)
      expect(countCallsFor(leaveLog)).toBe(1)
      // droppedAt was cleaned on sweep so asleepSince fell back to boot time; stayId keeps disposedAt.
      expect((await stateRow(leaveId))?.asleepSince).toBeLessThan(disposedAt)
      expect((await stateRow(stayId))?.asleepSince).toBe(disposedAt)

      // Once the log is removed from disk and a sweep runs, counted drops the entry even though the session is joined.
      rmSync(leaveLog)
      await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_SWEEP_INTERVAL_MS)
      // Restoring the exact same log bytes + mtimeMs proves counted truly dropped it (must return undefined first and recount).
      writeFileSync(leaveLog, bigContent)
      utimesSync(leaveLog, fixedTime, fixedTime)
      expect(statSync(leaveLog).mtimeMs).toBe(beforeMtime)
      expect(await wakeRow(leaveId)).toBeUndefined()
      await vi.waitFor(() => { expect(countCallsFor(leaveLog)).toBe(2) }, 5_000)
    } finally {
      vi.useRealTimers()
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

      const delivered = coordinator.enqueue('seat')!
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
        const delivered = coordinator.enqueue('seat')!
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
          void chain.then(() => { joined = coordinator.enqueue('seat') })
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
      void coordinator.enqueue('seat')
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
      const waiter = coordinator.enqueue('seat')!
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
    ['a small log while memory is over budget', { memoryBudgetMiB: 100 }, MiB, undefined],
    ['#1525: a log whose own replay estimate reaches the budget', { memoryBudgetMiB: 100 }, 20 * MiB, 'heap-expansion'],
    ['a large log with no budget', {}, 500 * MiB, undefined],
  ])('%s', (_case, config, logBytes, reason) => {
    const coordinator = coordinatorWith(config, logBytes)
    try {
      if (config.memoryBudgetMiB !== undefined) expect(coordinator.check(seat)).toMatchObject({ allow: false, reason: 'memory-budget' })
      expect(coordinator.lastingRefusal(seat)?.reason).toBe(reason)
    } finally {
      coordinator.dispose()
    }
  })

  it('collectGarbage reports before/after/ms on success and surfaces errors instead of swallowing them', () => {
    const ok = collectGarbage()
    expect(ok).toMatchObject({ ok: true, beforeBytes: expect.any(Number), afterBytes: expect.any(Number), durationMs: expect.any(Number) })
    expect(IDLE_UNLOAD_SETTLE_MS).toBeGreaterThanOrEqual(5_000)

    const prevGc = (globalThis as { gc?: () => void }).gc
    ;(globalThis as { gc?: () => void }).gc = () => { throw new Error('gc-boom') }
    try {
      const failed = collectGarbage()
      expect(failed).toMatchObject({ ok: false, beforeBytes: expect.any(Number), durationMs: expect.any(Number), error: 'gc-boom' })
    } finally {
      if (prevGc === undefined) delete (globalThis as { gc?: () => void }).gc
      else (globalThis as { gc?: () => void }).gc = prevGc
    }
  })
})
