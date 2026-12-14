// @vitest-environment node
/**
 * #990: bound the a2a_report in-memory dedup maps (`reportLoopRing` and `reportLastAt`) in `src/tools/act.ts`
 * so long-running sessions do not grow linearly with distinct report turns, while preserving the 30s rate-limit,
 * 3-in-10m loop circuit-breaker, and 64-entry user-visible `reportRing` history.
 */
import { describe, expect, it } from 'vitest'
import {
  createActTools,
  REPORT_DEDUP_MAX,
  REPORT_LOOP_WINDOW_MS,
  REPORT_RATE_WINDOW_MS,
} from '../../src/tools/act.ts'

interface RegisteredTool {
  readonly name: string
  readonly execute: (args: Record<string, unknown>, exec: unknown) => Promise<{ ok: boolean; reportId?: string; error?: string }>
}

function mountReportHarness() {
  const registered = new Map<string, RegisteredTool>()
  let clock = Date.parse('2026-12-10T00:00:00.000Z')
  const reportRing: Array<{ at: number; level: 'info' | 'warning' | 'error'; message: string; session: string; task?: string }> = []
  const audits: Array<{ action: string; team: string; id: string; ok: boolean; reason?: string }> = []

  const actTools = createActTools({
    ctx: { tools: { register: (tool: RegisteredTool) => { registered.set(tool.name, tool) } } } as never,
    config: { team: 'dsh', routeTimeoutMs: 5_000 } as never,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    sessionNodes: new Map(),
    joinedSessions: { has: () => false } as never,
    exposureStore: { setTier: () => {} } as never,
    reportRing,
    recordTeamAudit: (action, team, id, ok, reason) => { audits.push({ action, team, id, ok, reason }) },
    a2aJoinGateRefusal: () => {},
    id8: id => id.slice(0, 8),
    routeTrunk: async () => ({ ok: true }),
    now: () => clock,
  })
  actTools.registerReport()

  const tool = registered.get('a2a_report')!
  const call = (sessionId: string, message: string, level?: 'info' | 'warning' | 'error') =>
    tool.execute(
      { message, ...(level !== undefined ? { level } : {}) },
      { agent: { id: sessionId }, signal: new AbortController().signal },
    )

  return {
    actTools,
    reportRing,
    audits,
    call,
    advance: (ms: number): void => { clock += ms },
  }
}

describe('#990 bounded a2a_report in-memory dedup maps', () => {
  it('long-running session across N distinct report turns stays bounded by the active 10-minute window', async () => {
    const { actTools, reportRing, call, advance } = mountReportHarness()
    const TURNS = 500 // 500 turns × 60s = 8.3h; at most 10 entries can be inside any 10-minute window.
    for (let i = 0; i < TURNS; i++) {
      advance(60_000)
      const res = await call('session-long-runner', `status update turn #${i}`)
      expect(res.ok).toBe(true)
    }

    const stats = actTools.reportDedupStats()
    // Active 10-minute window at 60s spacing holds at most 10 entries (strictly << TURNS = 500).
    expect(stats.loopEntries).toBeLessThanOrEqual(10)
    expect(stats.loopEntries).toBeGreaterThan(0)
    expect(stats.lastAtEntries).toBe(1)

    // User-visible 64-entry report ring history is completely preserved.
    expect(reportRing).toHaveLength(64)
    expect(reportRing[0]!.message).toBe(`status update turn #${TURNS - 64}`)
    expect(reportRing[63]!.message).toBe(`status update turn #${TURNS - 1}`)
  })

  it('high-volume multi-session burst enforces REPORT_DEDUP_MAX and sweeps expired keys once windows slide', async () => {
    const { actTools, call, advance } = mountReportHarness()
    // All N > REPORT_DEDUP_MAX sessions report within the same instant so nothing expires by TTL yet.
    const BURST = REPORT_DEDUP_MAX + 120
    for (let i = 0; i < BURST; i++) {
      const res = await call(`session-burst-${i}`, `burst message ${i}`)
      expect(res.ok).toBe(true)
    }

    expect(actTools.reportDedupStats()).toEqual({
      loopEntries: REPORT_DEDUP_MAX,
      lastAtEntries: REPORT_DEDUP_MAX,
    })

    // Advancing past 30s rate-limit window sweeps all stale reportLastAt entries while active 10m loop entries remain capped.
    advance(REPORT_RATE_WINDOW_MS + 1_000)
    expect((await call('session-after-30s', 'after rate window')).ok).toBe(true)
    expect(actTools.reportDedupStats()).toEqual({
      loopEntries: REPORT_DEDUP_MAX,
      lastAtEntries: 1,
    })

    // Advancing past 10m loop window sweeps all stale reportLoopRing entries down to the single fresh entry.
    advance(REPORT_LOOP_WINDOW_MS + 1_000)
    expect((await call('session-after-10m', 'after loop window')).ok).toBe(true)
    expect(actTools.reportDedupStats()).toEqual({
      loopEntries: 1,
      lastAtEntries: 1,
    })
  })

  it('preserves 30s rate-limit, 3-in-10m loop circuit-breaker, write-order freshness, and window recovery', async () => {
    const { actTools, audits, call, advance } = mountReportHarness()
    const targetSession = 'session-hot'
    const repeatedText = 'stuck waiting on upstream lock'

    // 1st copy accepted; immediate duplicate within 30s is rate-limited.
    expect((await call(targetSession, repeatedText)).ok).toBe(true)
    const rateLimited = await call(targetSession, repeatedText)
    expect(rateLimited.ok).toBe(false)
    expect(rateLimited.error).toContain('rate limited')

    // Interleave 300 distinct reports from other sessions, then 2nd copy refreshes write order (按最近写入淘汰).
    for (let i = 0; i < 300; i++) {
      expect((await call(`noise-a-${i}`, `noise-a-${i}`)).ok).toBe(true)
    }
    advance(REPORT_RATE_WINDOW_MS + 1_000)
    expect((await call(targetSession, repeatedText)).ok).toBe(true)

    // Interleave 300 more distinct reports (> REPORT_DEDUP_MAX total noise), then 3rd copy refreshes write order again.
    for (let i = 0; i < 300; i++) {
      expect((await call(`noise-b-${i}`, `noise-b-${i}`)).ok).toBe(true)
    }
    advance(REPORT_RATE_WINDOW_MS + 1_000)
    expect((await call(targetSession, repeatedText)).ok).toBe(true)

    // 4th identical copy within 10 minutes MUST still trip the loop circuit-breaker and audit it.
    advance(REPORT_RATE_WINDOW_MS + 1_000)
    const loopBlocked = await call(targetSession, repeatedText)
    expect(loopBlocked.ok).toBe(false)
    expect(loopBlocked.error).toContain('循环检测')
    expect(audits.some(a => a.id === targetSession && a.ok === false && a.reason?.includes('loop detected'))).toBe(true)
    expect(actTools.reportDedupStats().loopEntries).toBeLessThanOrEqual(REPORT_DEDUP_MAX)

    // Even after 400 more intervening reports inside the 10-minute window, the tripped breaker stays active.
    for (let i = 0; i < 400; i++) {
      expect((await call(`noise-c-${i}`, `noise-c-${i}`)).ok).toBe(true)
    }
    const stillBlocked = await call(targetSession, repeatedText)
    expect(stillBlocked.ok).toBe(false)
    expect(stillBlocked.error).toContain('循环检测')

    // Once the 10-minute window slides past the 1st copy, the session may report the same text again.
    advance(REPORT_LOOP_WINDOW_MS)
    expect((await call(targetSession, repeatedText)).ok).toBe(true)
  })
})
