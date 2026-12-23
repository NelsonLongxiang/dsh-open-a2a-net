/**
 * #990 plugin-side OOM mitigation tests:
 * - read-only `session-log-health` evaluation & TTL cache (`statSync` metadata only)
 * - `SuperagentHost.health()` `session-log-oversized` emission & `not-loaded` suppression for archived sessions
 * - `HealthReminders`, `TeamHealthBanner` (zh/en), `NodeOps.status()`, and `/__dsh_a2a/state` `sessionLogs` wiring.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
  it('summarizes log sizes, flags loaded and cold oversized sessions, and caps top list', () => {
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'sess-small', sizeBytes: 2 * MIB },
        { id: 'sess-loaded-big', sizeBytes: 64 * MIB },
        { id: 'sess-cold-a', sizeBytes: 80 * MIB },
        { id: 'sess-cold-b', sizeBytes: 90 * MIB },
        { id: 'sess-cold-warn', sizeBytes: 52 * MIB },
        { id: 'sess-mid', sizeBytes: 10 * MIB },
      ],
      isLoaded: id => id === 'sess-loaded-big' || id === 'sess-small',
      warnMiB: 50,
      memoryUsage: { rss: 1500 * MIB, heapUsed: 900 * MIB },
      topCap: 3,
      nowMs: Date.parse('2026-12-16T00:00:00Z'),
    })

    expect(snap.reading.totalSessions).toBe(6)
    expect(snap.reading.loadedSessions).toBe(2)
    expect(snap.reading.totalLogMiB).toBe(298)
    expect(snap.reading.oversizedCount).toBe(4)
    expect(snap.reading.rssMiB).toBe(1500)
    expect(snap.reading.heapUsedMiB).toBe(900)
    expect(snap.reading.top.map(e => e.id)).toEqual(['sess-cold-b', 'sess-cold-a', 'sess-loaded-big'])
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

  it('says of a large log whether it is in memory, and says nothing of one that is archived, excluded or long untouched', () => {
    const nowMs = Date.parse('2026-12-17T00:00:00Z')
    const snap = evaluateSessionLogHealth({
      entries: [
        { id: 'router-cold-big', sizeBytes: 72 * MIB, mtimeMs: nowMs - 60_000 },
        { id: 'member-loaded-big', sizeBytes: 55 * MIB, mtimeMs: nowMs - 60_000 },
        { id: 'member-cold-excluded', sizeBytes: 88 * MIB, mtimeMs: nowMs - 60_000 },
        { id: 'archived-big', sizeBytes: 80 * MIB, mtimeMs: nowMs - 60_000 },
        { id: 'stale-cold-big', sizeBytes: 70 * MIB, mtimeMs: nowMs - 10 * 24 * 3_600_000 },
        { id: 'member-small-cold', sizeBytes: 1 * MIB, mtimeMs: nowMs - 60_000 },
      ],
      isLoaded: id => id === 'member-loaded-big',
      isArchived: id => id === 'archived-big',
      warnMiB: 50,
      totalWarnMiB: 100,
      memoryUsage: { rss: 512 * MIB, heapUsed: 256 * MIB },
      nowMs,
    })
    expect(snap.sizeOf('archived-big')).toMatchObject({ archived: true, oversized: false })
    expect(snap.sizeOf('stale-cold-big')).toMatchObject({ staleCold: true, oversized: false })
    expect(snap.reading.oversizedCount).toBe(3)

    const { problems, suppressNotLoaded } = sessionLogHealthProblems({
      router: 'router-cold-big',
      members: ['member-loaded-big', 'member-cold-excluded', 'archived-big', 'stale-cold-big', 'member-small-cold'],
      loaded: id => id === 'member-loaded-big',
      excluded: id => id === 'member-cold-excluded',
      snapshot: snap,
    })
    expect([...suppressNotLoaded]).toEqual(['archived-big'])
    expect(problems.map(p => ({ code: p.code, session: p.session, reason: p.reason }))).toEqual([
      { code: 'session-log-oversized', session: 'router-cold-big', reason: 'cold' },
      { code: 'session-log-oversized', session: 'member-loaded-big', reason: 'loaded' },
    ])
    expect(problemKey(problems[0]!)).toBe('session-log-oversized:router-cold-big')
    expect(problemText(problems[0]!)).toContain('（当前未加载）；有事叫醒它时要整份载入，建议先轮换日志')
    expect(problemText(problems[1]!)).toContain('当前常驻内存')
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
      memoryUsage: { rss: 400 * MIB, heapUsed: 200 * MIB },
    }).reading
    const ops = new NodeOps({ root: pkgDir, dir: join(root, 'node-ops'), sessionLogHealth: () => reading })
    const status = ops.status() as { sessionLogs?: typeof reading }
    expect(status.sessionLogs?.oversizedCount).toBe(1)
    expect(status.sessionLogs?.totalLogMiB).toBe(60)
  })

  it('exposes sessionLogs on /__dsh_a2a/state', async () => {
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
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const cfg = {
      apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000,
      announce: false, agentName: 'log-health-test', peers: [], delegates: [], sessionNodes: true,
      wakeExcludeSessions: [], sessionLogWarnMiB: 2, wakeMaxConcurrent: 1, wakeMemoryBudgetMiB: 0,
      stateColdRowsTtlMs: 5_000, cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30_000, remoteRowsTtlMs: 15_000,
      dshHome: home, cardTtlMs: 172_800_000,
    } as unknown as Config

    try {
      apply(ctx, cfg)
      const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)
      expect(res.status).toBe(200)
      const state = await res.json() as {
        sessionLogs?: { totalSessions: number; oversizedCount: number; oversized: Array<{ id: string }> }
      }
      expect(state.sessionLogs?.totalSessions).toBe(2)
      expect(state.sessionLogs?.oversizedCount).toBe(1)
      expect(state.sessionLogs?.oversized[0]?.id).toBe(bigId)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
