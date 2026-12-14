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
  REPORT_LOOP_COOLDOWN_MAX,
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
      cooldownEntries: 0,
    })

    // Advancing past 30s rate-limit window sweeps all stale reportLastAt entries while active 10m loop entries remain capped.
    advance(REPORT_RATE_WINDOW_MS + 1_000)
    expect((await call('session-after-30s', 'after rate window')).ok).toBe(true)
    expect(actTools.reportDedupStats()).toEqual({
      loopEntries: REPORT_DEDUP_MAX,
      lastAtEntries: 1,
      cooldownEntries: 0,
    })

    // Advancing past 10m loop window sweeps all stale reportLoopRing entries down to the single fresh entry.
    advance(REPORT_LOOP_WINDOW_MS + 1_000)
    expect((await call('session-after-10m', 'after loop window')).ok).toBe(true)
    expect(actTools.reportDedupStats()).toEqual({
      loopEntries: 1,
      lastAtEntries: 1,
      cooldownEntries: 0,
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

  it('caps repeated identical reports at 3/10m even when 513+ other sessions repeatedly evict reportLoopRing and reportLastAt', async () => {
    const { actTools, call, advance } = mountReportHarness()
    const victim = 'session-victim'
    const text = 'same stalled status message'
    let accepted = 0

    // 3 accepted copies at t=0, 31s, 62s.
    for (let i = 0; i < 3; i++) {
      if (i > 0) advance(REPORT_RATE_WINDOW_MS + 1_000)
      const res = await call(victim, text)
      expect(res.ok).toBe(true)
      accepted += 1
    }
    expect(accepted).toBe(3)

    // Scenario B: even BEFORE the 4th call, evicting victim from both 512-entry maps cannot bypass the 3-in-10m cap.
    advance(REPORT_RATE_WINDOW_MS + 1_000) // t=93s
    for (let i = 0; i < REPORT_DEDUP_MAX + 1; i++) {
      expect((await call(`pre-churn-${i}`, `pre-churn-msg-${i}`)).ok).toBe(true)
    }
    expect(actTools.hasReportDedupEntry(victim, text)).toEqual({
      inLoopRing: false,
      inLastAt: false,
      inCooldown: true,
    })
    const fourth = await call(victim, text)
    expect(fourth.ok).toBe(false)
    expect(fourth.error).toContain('循环检测')

    // 5 rounds × 513 other sessions (2 rounds at same timestamp + 3 rounds advancing 31s each, still within t=600s).
    for (let round = 0; round < 5; round++) {
      if (round >= 2) advance(REPORT_RATE_WINDOW_MS + 1_000)
      for (let i = 0; i < REPORT_DEDUP_MAX + 1; i++) {
        expect((await call(`churn-r${round}-s${i}`, `churn-r${round}-msg-${i}`)).ok).toBe(true)
      }
      // Explicitly prove victim's key was evicted from BOTH reportLoopRing and reportLastAt.
      expect(actTools.hasReportDedupEntry(victim, text)).toEqual({
        inLoopRing: false,
        inLastAt: false,
        inCooldown: true,
      })
      const retry = await call(victim, text)
      expect(retry.ok).toBe(false)
      expect(retry.error).toContain('循环检测')
      if (retry.ok) accepted += 1
    }
    expect(accepted).toBe(3)

    // Pin original window-start timing (no sliding on refusal): currently at t = 93s + 3*31s = 186s.
    // Advancing to t = 599s (413s later) must STILL reject; advancing 1s more to t = 600s (exactly 10m from t=0) MUST accept.
    advance(REPORT_LOOP_WINDOW_MS - 186_000 - 1_000) // t = 599_000
    const at599s = await call(victim, text)
    expect(at599s.ok).toBe(false)
    expect(at599s.error).toContain('循环检测')

    advance(1_000) // t = 600_000 (exact 10m from original 1st copy at t=0, only 1s after the last refusal)
    const at600s = await call(victim, text)
    expect(at600s.ok).toBe(true)
  })

  it('bounds the separate cooldown table at REPORT_LOOP_COOLDOWN_MAX (2048), refreshes position on hit, and sweeps after 10m', async () => {
    const { actTools, call, advance } = mountReportHarness()
    const hotVictim = 'session-cooldown-hot'
    const hotText = 'hot looping payload'

    // Helper: trip cooldown for `count` distinct loopers in sub-512 chunks so every looper stays in reportLoopRing across its 3 copies.
    const tripBatch = async (prefix: string, count: number): Promise<void> => {
      const CHUNK = 400
      for (let start = 0; start < count; start += CHUNK) {
        const end = Math.min(start + CHUNK, count)
        for (let copy = 0; copy < 3; copy++) {
          if (copy > 0) advance(REPORT_RATE_WINDOW_MS)
          for (let i = start; i < end; i++) {
            expect((await call(`${prefix}-${i}`, `${prefix}-msg-${i}`)).ok).toBe(true)
          }
        }
      }
    }

    // Arm hotVictim first (at t=0, 30s, 60s -> cooldownSince = 0).
    for (let copy = 0; copy < 3; copy++) {
      if (copy > 0) advance(REPORT_RATE_WINDOW_MS)
      expect((await call(hotVictim, hotText)).ok).toBe(true)
    }
    expect(actTools.hasReportDedupEntry(hotVictim, hotText).inCooldown).toBe(true)

    // Arm 1200 other distinct tripped loopers (3 × 400 chunks, +180s -> t=240s), keeping hotVictim in the older half of the 2048 cooldown map.
    await tripBatch('looper-a', 1_200)
    expect(actTools.reportDedupStats().cooldownEntries).toBe(1_201)

    // Hit hotVictim's cooldown -> refreshes its write-order slot to the tail while keeping original cooldownSince = 0.
    advance(REPORT_RATE_WINDOW_MS) // t=270s
    expect((await call(hotVictim, hotText)).ok).toBe(false)

    // Arm 1200 more distinct tripped loopers (+180s -> t=450s < 600s; total 2401 > 2048) -> evicts the oldest 353 entries (looper-a-0..352), NOT hotVictim!
    await tripBatch('looper-b', 1_200)
    expect(actTools.reportDedupStats().cooldownEntries).toBe(REPORT_LOOP_COOLDOWN_MAX)
    expect(actTools.hasReportDedupEntry(hotVictim, hotText)).toEqual({
      inLoopRing: false,
      inLastAt: false,
      inCooldown: true,
    })
    const stillBlocked = await call(hotVictim, hotText)
    expect(stillBlocked.ok).toBe(false)
    expect(stillBlocked.error).toContain('循环检测')

    // Advancing past 10m sweeps all expired cooldown entries cleanly.
    advance(REPORT_LOOP_WINDOW_MS + 1_000)
    expect((await call('session-post-sweep', 'fresh single report')).ok).toBe(true)
    expect(actTools.reportDedupStats().cooldownEntries).toBe(0)
  })
})
