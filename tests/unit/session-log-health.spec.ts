/**
 * #990 plugin-side OOM mitigation tests:
 * - read-only `session-log-health` evaluation & TTL cache (`statSync` metadata only)
 * - `SuperagentHost.health()` `session-log-oversized` emission & `not-loaded` suppression when `wakeMaxLogMiB` blocks wake
 * - `HealthReminders`, `TeamHealthBanner` (zh/en), `NodeOps.status()`, and `/__dsh_a2a/state` `sessionLogs` wiring.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import {
  createCachedSessionLogHealthReader,
  evaluateSessionLogHealth,
  sessionLogHealthProblems,
} from '../../src/superagent/host/session-log-health.ts'
import { problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { NodeOps } from '../../src/superagent/host/node-ops.ts'
import { healthLine } from '../../src/client/TeamHealthBanner.tsx'
import { en, zh, type A2aNetLocaleKey } from '../../src/client/locales.ts'

const MIB = 1024 * 1024

const makeT = (table: Record<A2aNetLocaleKey, string>) =>
  ((key: A2aNetLocaleKey, params?: Record<string, string>) => {
    let out = table[key]
    for (const [k, v] of Object.entries(params ?? {})) out = out.replaceAll(`{${k}}`, v)
    return out
  }) as unknown as Parameters<typeof healthLine>[1]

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

function writeJoined(home: string, ids: string[]): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ids }))
}

function writeSessionLog(home: string, sessionId: string, bytes: number): void {
  const dir = join(home, 'sessions', 'bucket-a', sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(bytes, 0x61))
}

describe('#990 session-log-health pure evaluation & alerts', () => {
  it('summarizes log sizes, flags loaded/cold/wake-blocked oversized sessions, and caps top list', () => {
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'sess-small', sizeBytes: 2 * MIB },
        { id: 'sess-loaded-big', sizeBytes: 64 * MIB },
        { id: 'sess-cold-blocked', sizeBytes: 80 * MIB },
        { id: 'sess-cold-excluded', sizeBytes: 90 * MIB },
        { id: 'sess-cold-warn', sizeBytes: 52 * MIB },
        { id: 'sess-mid', sizeBytes: 10 * MIB },
      ],
      isLoaded: id => id === 'sess-loaded-big' || id === 'sess-small',
      isExcluded: id => id === 'sess-cold-excluded',
      warnMiB: 50,
      wakeMaxLogMiB: 60,
      wakeOverLimitPolicy: 'skip',
      memoryUsage: { rss: 1500 * MIB, heapUsed: 900 * MIB },
      topCap: 3,
      nowMs: Date.parse('2026-12-16T00:00:00Z'),
    })

    expect(snap.reading.totalSessions).toBe(6)
    expect(snap.reading.loadedSessions).toBe(2)
    expect(snap.reading.totalLogMiB).toBe(298)
    expect(snap.reading.oversizedCount).toBe(4)
    expect(snap.reading.wakeBlockedCount).toBe(1)
    expect(snap.reading.rssMiB).toBe(1500)
    expect(snap.reading.heapUsedMiB).toBe(900)
    expect(snap.reading.top.map(e => e.id)).toEqual(['sess-cold-excluded', 'sess-cold-blocked', 'sess-loaded-big'])
    expect(snap.sizeOf('sess-cold-blocked')?.wakeBlocked).toBe(true)
    expect(snap.sizeOf('sess-cold-excluded')?.wakeBlocked).toBe(false)
    expect(snap.sizeOf('sess-loaded-big')?.wakeBlocked).toBe(false)
    expect(snap.sizeOf('sess-loaded-big')?.estimatedHeapMinMiB).toBe(Math.round(64 * 5.7))
    expect(snap.sizeOf('sess-loaded-big')?.estimatedHeapMaxMiB).toBe(Math.round(64 * 8))
    expect(snap.sizeOf('sess-loaded-big')?.estimatedHeapMiB).toBe(Math.round(64 * 8))
  })

  it('catches .88-profile multi-session accumulation via session-log-total-oversized even when no single session reaches 50 MiB', () => {
    const nowMs = Date.parse('2026-12-17T00:00:00Z')
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'f94b3039-0000-4000-8000-000000000001', sizeBytes: Math.round(41.7 * MIB), mtimeMs: nowMs - 60_000 },
        { id: '3bfee4b9-0000-4000-8000-000000000002', sizeBytes: Math.round(36.3 * MIB), mtimeMs: nowMs - 60_000 },
        { id: '593729a1-0000-4000-8000-000000000003', sizeBytes: Math.round(35.2 * MIB), mtimeMs: nowMs - 60_000 },
        { id: '8ef12279-0000-4000-8000-000000000004', sizeBytes: Math.round(33.6 * MIB), mtimeMs: nowMs - 60_000 },
      ],
      isLoaded: () => true,
      warnMiB: 50,
      totalWarnMiB: 100,
      wakeMaxLogMiB: 0,
      wakeOverLimitPolicy: 'skip',
      memoryUsage: { rss: 1551 * MIB, heapUsed: 980 * MIB },
      nowMs,
    })

    expect(snap.reading.oversizedCount).toBe(0)
    expect(snap.reading.loadedLogMiB).toBeCloseTo(146.8, 1)
    expect(snap.reading.loadedEstimatedHeapMinMiB).toBe(Math.round(146.8 * 5.7))
    expect(snap.reading.loadedEstimatedHeapMaxMiB).toBe(Math.round(146.8 * 8))
    expect(snap.reading.totalOversized).toBe(true)

    const { problems } = sessionLogHealthProblems({
      members: [
        'f94b3039-0000-4000-8000-000000000001',
        '3bfee4b9-0000-4000-8000-000000000002',
        '593729a1-0000-4000-8000-000000000003',
        '8ef12279-0000-4000-8000-000000000004',
      ],
      loaded: () => true,
      excluded: () => false,
      snapshot: snap,
    })

    expect(problems.map(p => p.code)).toEqual(['session-log-total-oversized'])
    expect(problemKey(problems[0]!)).toBe('session-log-total-oversized')
    expect(problemText(problems[0]!)).toContain('5.7×–8×')
    expect(problemText(problems[0]!)).toContain('f94b3039:41.7MiB')
  })

  it.each(['defer', 'queue'] as const)('reports wake-deferred health under %s and suppresses not-loaded alerts', policy => {
    const nowMs = Date.parse('2026-12-17T00:00:00Z')
    const tenDaysAgo = nowMs - 10 * 24 * 3_600_000
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'archived-big', sizeBytes: 80 * MIB, mtimeMs: nowMs - 60_000 },
        { id: 'stale-cold-big', sizeBytes: 70 * MIB, mtimeMs: tenDaysAgo },
        { id: 'deferred-big', sizeBytes: 65 * MIB, mtimeMs: nowMs - 60_000 },
      ],
      isLoaded: () => false,
      isArchived: id => id === 'archived-big',
      warnMiB: 50,
      totalWarnMiB: 100,
      wakeMaxLogMiB: 60,
      wakeOverLimitPolicy: policy,
      nowMs,
    })

    expect(snap.sizeOf('archived-big')?.archived).toBe(true)
    expect(snap.sizeOf('archived-big')?.oversized).toBe(false)
    expect(snap.sizeOf('deferred-big')?.wakeDeferred).toBe(true)
    expect(snap.reading.wakeDeferredCount).toBe(2)

    const { problems, suppressNotLoaded } = sessionLogHealthProblems({
      members: ['archived-big', 'stale-cold-big', 'deferred-big'],
      loaded: () => false,
      excluded: () => false,
      archived: id => id === 'archived-big',
      snapshot: snap,
    })

    expect(suppressNotLoaded.has('archived-big')).toBe(true)
    expect(suppressNotLoaded.has('deferred-big')).toBe(true)
    expect(problems.some(p => p.session === 'archived-big')).toBe(false)
    const deferredProblem = problems.find(p => p.session === 'deferred-big')
    expect(deferredProblem?.code).toBe('session-log-oversized')
    expect(deferredProblem?.reason).toBe('wake-deferred')
    expect(problemText(deferredProblem!)).toContain(`（${policy}），已延后自动加载`)
    expect(problemText(deferredProblem!)).toContain('先原地轮换日志')
    expect(problemText(deferredProblem!)).toContain('确认宿主内存足以完整回放后，也可由属主从 DSH 会话页手动打开')
    expect(problemText(deferredProblem!)).toContain('待席位上线后重试路由')

    // With wakeMaxLogMiB=0, stale cold logs (>7d untouched) do not emit false-positive cold alerts.
    const snapNoCap = evaluateSessionLogHealth({
      entries: [{ id: 'stale-cold-big', sizeBytes: 70 * MIB, mtimeMs: tenDaysAgo }],
      isLoaded: () => false,
      warnMiB: 50,
      totalWarnMiB: 100,
      wakeMaxLogMiB: 0,
      wakeOverLimitPolicy: 'skip',
      nowMs,
    })
    expect(snapNoCap.sizeOf('stale-cold-big')?.staleCold).toBe(true)
    expect(snapNoCap.reading.oversizedCount).toBe(0)
    expect(sessionLogHealthProblems({ members: ['stale-cold-big'], loaded: () => false, excluded: () => false, snapshot: snapNoCap }).problems).toHaveLength(0)
  })

  it('suppresses not-loaded alerts for wake-blocked sessions and emits session-log-oversized instead', () => {
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'router-big', sizeBytes: 72 * MIB },
        { id: 'member-loaded-big', sizeBytes: 55 * MIB },
        { id: 'member-cold-excluded', sizeBytes: 88 * MIB },
        { id: 'member-small-cold', sizeBytes: 1 * MIB },
      ],
      isLoaded: id => id === 'member-loaded-big',
      isExcluded: id => id === 'member-cold-excluded',
      warnMiB: 50,
      wakeMaxLogMiB: 60,
      wakeOverLimitPolicy: 'skip',
      memoryUsage: { rss: 512 * MIB, heapUsed: 256 * MIB },
    })

    const { problems, suppressNotLoaded } = sessionLogHealthProblems({
      router: 'router-big',
      members: ['member-loaded-big', 'member-cold-excluded', 'member-small-cold'],
      loaded: id => id === 'member-loaded-big',
      excluded: id => id === 'member-cold-excluded',
      snapshot: snap,
    })

    expect(suppressNotLoaded.has('router-big')).toBe(true)
    expect(suppressNotLoaded.has('member-small-cold')).toBe(false)
    expect(problems.map(p => ({ code: p.code, session: p.session, reason: p.reason }))).toEqual([
      { code: 'session-log-oversized', session: 'router-big', reason: 'wake-blocked' },
      { code: 'session-log-oversized', session: 'member-loaded-big', reason: 'loaded' },
    ])
    const wakeBlockedText = problemText(problems[0]!)
    expect(problemKey(problems[0]!)).toBe('session-log-oversized:router-big')
    expect(wakeBlockedText).toContain('（skip），已阻止自动加载')
    expect(wakeBlockedText).toContain('确认宿主内存足以完整回放后，也可由属主从 DSH 会话页手动打开')
    expect(wakeBlockedText).not.toContain('打开这个会话即可')
  })

  it('caches snapshots within TTL and refreshes after TTL expires', () => {
    let now = 1_000
    let calls = 0
    const reader = createCachedSessionLogHealthReader(() => {
      calls += 1
      return evaluateSessionLogHealth({
        entries: [{ id: 's1', sizeBytes: calls * MIB }],
        isLoaded: () => false,
        warnMiB: 50,
        wakeMaxLogMiB: 0,
        wakeOverLimitPolicy: 'skip',
        nowMs: now,
      })
    }, { ttlMs: 30_000, now: () => now })

    expect(reader().reading.totalLogMiB).toBe(1)
    now += 15_000
    expect(reader().reading.totalLogMiB).toBe(1)
    expect(calls).toBe(1)
    now += 20_000
    expect(reader().reading.totalLogMiB).toBe(2)
    expect(calls).toBe(2)
  })

  it('renders session-log-oversized and session-log-total-oversized in TeamHealthBanner zh and en locales', () => {
    const row = { team: 'ops', code: 'session-log-oversized', session: 'session-12345678', name: 'dev-a', count: 64, detail: '压缩日志 64.0 MiB' }
    expect(healthLine(row, makeT(zh))).toContain('dev-a')
    expect(healthLine(row, makeT(zh))).toContain('64.0 MiB')
    expect(healthLine(row, makeT(en))).toContain('dev-a')
    expect(healthLine(row, makeT(en))).toContain('oversized')
    const totalRow = { team: 'ops', code: 'session-log-total-oversized', count: 147, detail: '合计 146.8 MiB' }
    expect(healthLine(totalRow, makeT(zh))).toContain('总量过高')
    expect(healthLine(totalRow, makeT(zh))).toContain('146.8 MiB')
    expect(healthLine(totalRow, makeT(en))).toContain('Combined loaded session logs')
  })

  it('includes sessionLogs in NodeOps.status() when wired', () => {
    const root = mkdtempSync(join(tmpdir(), 'node-ops-logs-'))
    const pkgDir = join(root, 'node_modules', '@nelsonlongxiang', 'dsh-open-a2a-net')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@nelsonlongxiang/dsh-open-a2a-net', version: '0.8.20', dependencies: {} }))
    const reading = evaluateSessionLogHealth({
      entries: [{ id: 'sess-1', sizeBytes: 60 * MIB }],
      isLoaded: () => true,
      warnMiB: 50,
      wakeMaxLogMiB: 0,
      wakeOverLimitPolicy: 'skip',
      memoryUsage: { rss: 400 * MIB, heapUsed: 200 * MIB },
    }).reading
    const ops = new NodeOps({ root: pkgDir, dir: join(root, 'node-ops'), sessionLogHealth: () => reading })
    const status = ops.status() as { sessionLogs?: typeof reading }
    expect(status.sessionLogs?.oversizedCount).toBe(1)
    expect(status.sessionLogs?.totalLogMiB).toBe(60)
  })

  it('exposes sessionLogs on /__dsh_a2a/state and skips waking oversized logs while waking normal logs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-session-log-health-'))
    const smallId = '11111111-1111-4111-8111-111111111111'
    const bigId = '22222222-2222-4222-8222-222222222222'
    writeJoined(home, [smallId, bigId])
    writeSessionLog(home, smallId, 256 * 1024)
    writeSessionLog(home, bigId, 3 * MIB)

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const woken: string[] = []
    ctx.provide('sessionController', {
      resolveAgent: vi.fn(async (sid: SessionId) => {
        const id = String(sid)
        woken.push(id)
        const agent = { id: SessionId(id), session: { id: SessionId(id), snapshotEvents: () => [] }, turnStatus: () => 'idle', steer: vi.fn(), followup: vi.fn() } as unknown as Agent
        agents.map.set(id, agent)
        ctx.emit('agent/created' as never, { agent } as never)
        return { agent }
      }),
    } as never)

    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const cfg = {
      apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000,
      announce: false, agentName: 'log-health-test', peers: [], delegates: [], sessionNodes: true,
      wakeJoinedOnBoot: true, wakePrewarmDelayMs: 0, wakePrewarmQuietMs: 0, wakeBootStaggerMs: 0,
      wakeReconcile: false, wakeReconcileIntervalMs: 50, wakeReconcileBackoffBaseMs: 50, wakeReconcileMaxBackoffMs: 5_000,
      wakeExcludeSessions: [], sessionLogWarnMiB: 2, wakeMaxLogMiB: 2, wakeOverLimitPolicy: 'skip', wakeMaxConcurrent: 1, wakeMemoryBudgetMiB: 0,
      stateColdRowsTtlMs: 5_000, cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30_000, remoteRowsTtlMs: 15_000,
      dshHome: home, cardTtlMs: 172_800_000,
    } as unknown as Config

    try {
      apply(ctx, cfg)
      await vi.waitFor(() => { expect(woken).toContain(smallId) }, { timeout: 3_000 })
      expect(woken).toEqual([smallId])

      const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(res.status).toBe(200)
      const state = await res.json() as {
        sessionLogs?: { totalSessions: number; oversizedCount: number; wakeBlockedCount: number; oversized: Array<{ id: string; wakeBlocked: boolean }> }
        wakeGuard?: { recentBlocked: Array<{ id: string; reason: string }> }
      }
      expect(state.sessionLogs?.totalSessions).toBe(2)
      expect(state.sessionLogs?.oversizedCount).toBe(1)
      expect(state.sessionLogs?.wakeBlockedCount).toBe(1)
      expect(state.sessionLogs?.oversized[0]?.id).toBe(bigId)
      expect(state.sessionLogs?.oversized[0]?.wakeBlocked).toBe(true)
      expect(state.wakeGuard?.recentBlocked.some(r => r.id === bigId && r.reason === 'log-too-large')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
