// @vitest-environment node
/** #64 S1: the read-only evidence pack for closing the OriginClaim unbound window. UNKNOWN is never counted as zero. */
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { WINDOW_KEEP_DAYS as SRC_KEEP, WINDOW_VIEW_DAYS as SRC_VIEW, WindowMeasure } from '../../src/window-measure.ts'
import { WINDOW_DAYS_REQUIRED, WINDOW_KEEP_DAYS, WINDOW_VIEW_DAYS, WINDOW_NOTICE, WINDOW_STATE_PATH, collectWindow, judgeFleet, judgeHost, parseExpected, windowLines } from '../../cli/user-window.mjs'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const dayAgo = (k: number) => new Date(NOW - k * 86_400_000).toISOString().slice(0, 10)
const A = 'http://a.example:1', B = 'http://b.example:1', C = 'http://c.example:1'

type Day = { day: string; legacy: number; unbound: number; boundMiss: number; invalid?: true }
const zero = (k: number): Day => ({ day: dayAgo(k), legacy: 0, unbound: 0, boundMiss: 0 })
/** Whole days 1..n back, all zero, newest first. */
const zeros = (n: number): Day[] => Array.from({ length: n }, (_, i) => zero(i + 1))
const win = (days: Day[], streak: number, over: Record<string, unknown> = {}) => ({ since: dayAgo(Math.max(...days.map((_, i) => i + 1))), zeroStreakDays: streak, persisted: true, days, ...over })
const cleanSources = (over: Record<string, unknown> = {}) => ({
  since: new Date(NOW - 8 * 86_400_000).toISOString(),
  sources: [{ source: 'http://peer.example:1', team: 'dsh', verified: true, bound: 12, unbound: 0, noEnvelope: 0, lastAt: new Date(NOW - 60_000).toISOString() }],
  uncountable: [],
  dropped: 0,
  ...over,
})
const ok = (home: string, originClaimWindow: unknown, extra: Record<string, unknown> = {}) => ({
  ok: true,
  home,
  body: { version: '0.8.10', originClaimWindow, originClaimSources: cleanSources(), ...extra },
})
const judge = (read: Record<string, unknown>) => judgeHost(read, NOW)

describe('judgeHost: ZERO', () => {
  it('is ZERO for 7 valid whole days at zero when today has zero hits and sources are clean', () => {
    const days = [{ day: dayAgo(0), legacy: 0, unbound: 0, boundMiss: 0, invalid: true as const }, ...zeros(10)]
    const row = judge(ok(A, { since: dayAgo(10), zeroStreakDays: 10, persisted: true, days }))
    expect(row).toMatchObject({ home: A, verdict: 'ZERO', reasons: [], nonZero: [], version: '0.8.10', window: { zeroStreakDays: 10, persisted: true }, sources: { totalSources: 1, offending: [], uncountable: [], dropped: 0 }, boundMissRecent: [] })
  })
  it('is ZERO at exactly 7 days', () => {
    expect(judge(ok(A, win(zeros(WINDOW_DAYS_REQUIRED), 7))).verdict).toBe('ZERO')
  })
})

describe('judgeHost: DRAINING', () => {
  it('is DRAINING when today already recorded a legacy, unbound, or boundMiss hit even after 7 clean days', () => {
    const days = [{ day: dayAgo(0), legacy: 3, unbound: 1, boundMiss: 2 }, ...zeros(10)]
    const row = judge(ok(A, { since: dayAgo(10), zeroStreakDays: 10, persisted: true, days }))
    expect(row.verdict).toBe('DRAINING')
    expect(row.nonZero).toEqual([{ day: dayAgo(0), legacy: 3, unbound: 1, boundMiss: 2, today: true }])
  })
  it('names the day and the counter of a non-zero bucket in the last 7 days', () => {
    const days = zeros(10); days[2] = { ...zero(3), unbound: 2 }
    const row = judge(ok(A, win(days, 2)))
    expect(row.verdict).toBe('DRAINING')
    expect(row.nonZero).toEqual([{ day: dayAgo(3), legacy: 0, unbound: 2, boundMiss: 0 }])
  })
  it('is DRAINING while the node has measured fewer than 7 whole days', () => {
    const row = judge(ok(A, win(zeros(3), 3)))
    expect(row.verdict).toBe('DRAINING')
    expect(row.reasons[0]).toMatch(/measuring since .*3 of 7/)
  })
  it('counts exactly the last 7 whole days: a non-zero 7th day holds the node back, an 8th does not', () => {
    const seventh = zeros(10); seventh[6] = { ...zero(7), boundMiss: 1 }
    const row = judge(ok(A, win(seventh, 6)))
    expect(row).toMatchObject({ verdict: 'DRAINING', nonZero: [{ day: dayAgo(7), boundMiss: 1 }] })
    const eighth = zeros(10); eighth[7] = { ...zero(8), boundMiss: 1 }
    expect(judge(ok(A, win(eighth, 7))).verdict).toBe('ZERO')
  })
  it('a non-zero bucket older than the last 7 days does not hold the node back', () => {
    const days = zeros(10); days[8] = { ...zero(9), legacy: 5 }
    expect(judge(ok(A, win(days, 8))).verdict).toBe('ZERO')
  })
})

describe('judgeHost: UNKNOWN is never zero', () => {
  const days10 = () => zeros(10)
  const gap = () => zeros(10).filter((_, i) => i !== 3)           // day 4 has no bucket
  const bad = () => { const d = zeros(10); d[1] = { ...zero(2), invalid: true }; return d }
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['an unreachable node', { ok: false, home: A, code: 'unreachable', error: 'unreachable: ECONNREFUSED' }, /^unreachable/],
    ['a refused delegate', { ok: false, home: A, code: 'unauthorized', error: 'refused (401)' }, /^unauthorized/],
    ['a reply that is not an object', { ok: true, home: A, body: 'html' }, /^bad-reply/],
    ['a build without the measure', { ok: true, home: A, body: { version: '0.6.0' } }, /^no-window/],
    ['originClaimWindow of the wrong shape', ok(A, { since: 'x', zeroStreakDays: 'many', persisted: true, days: [] }), /^bad-window-shape/],
    ['days that are not an array', ok(A, { since: dayAgo(5), zeroStreakDays: 5, persisted: true, days: {} }), /^bad-window-shape/],
    ['a measure not on disk', ok(A, win(days10(), 10, { persisted: false })), /^not-persisted/],
    ['a missing bucket after the first measured day', ok(A, win(gap(), 3, { since: dayAgo(10) })), /^missing-bucket/],
    ['an invalid bucket', ok(A, win(bad(), 1, { since: dayAgo(10) })), /^invalid-bucket/],
    ['counts that are not non-negative integers', ok(A, win(zeros(10).map((d, i) => i === 4 ? { ...d, boundMiss: -1 } : d), 4, { since: dayAgo(10) })), /^bad-bucket/],
    ['counts that are not integers', ok(A, win(zeros(10).map((d, i) => i === 5 ? { ...d, legacy: 0.5 } : d), 5, { since: dayAgo(10) })), /^bad-bucket/],
    ['a streak longer than its buckets show', ok(A, win(days10(), 12, { since: dayAgo(10) })), /^streak-mismatch/],
    ['a streak shorter than its buckets show', ok(A, win(days10(), 3, { since: dayAgo(10) })), /^streak-mismatch/],
  ]
  it.each(cases)('%s is UNKNOWN with a reason, never ZERO', (_label, read, reason) => {
    const row = judge(read)
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.reasons.join('|')).toMatch(reason)
  })
  it('a bucket error does not hide a non-zero day: both are shown', () => {
    const d = zeros(10); d[1] = { ...zero(2), invalid: true }; d[4] = { ...zero(5), unbound: 1 }
    const row = judge(ok(A, win(d, 1, { since: dayAgo(10) })))
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.nonZero).toHaveLength(1)
  })
})

describe('judgeFleet', () => {
  const zeroRow = (home: string) => judge(ok(home, win(zeros(10), 10)))
  it('is READY only when every host on the owner\'s list is ZERO', () => {
    expect(judgeFleet([zeroRow(A), zeroRow(B)], [A, B])).toMatchObject({ verdict: 'READY', missing: [], unlisted: [] })
  })
  it('without a list the most it says is UNVERIFIED', () => {
    expect(judgeFleet([zeroRow(A), zeroRow(B)], null).verdict).toBe('UNVERIFIED')
  })
  it('one host that is not ZERO makes the fleet NOT_READY, with or without a list', () => {
    const draining = judge(ok(B, win(zeros(2), 2)))
    expect(judgeFleet([zeroRow(A), draining], [A, B]).verdict).toBe('NOT_READY')
    expect(judgeFleet([zeroRow(A), draining], null).verdict).toBe('NOT_READY')
  })
  it('a listed host that was not read is UNKNOWN and holds the fleet back', () => {
    const fleet = judgeFleet([zeroRow(A)], [A, C])
    expect(fleet).toMatchObject({ verdict: 'NOT_READY', missing: [C] })
    expect(fleet.hosts.find((h: { home: string }) => h.home === C)).toMatchObject({ verdict: 'UNKNOWN' })
  })
  it('a host that was read but is not listed is named, and the list may be incomplete', () => {
    const fleet = judgeFleet([zeroRow(A), zeroRow(B)], [A])
    expect(fleet).toMatchObject({ verdict: 'READY', unlisted: [B] })
  })
  it('matches hosts by base URL without a trailing slash', () => {
    expect(judgeFleet([zeroRow(A)], [A + '/']).verdict).toBe('READY')
  })
  it('an empty read set is not READY', () => {
    expect(judgeFleet([], [A])).toMatchObject({ verdict: 'NOT_READY', missing: [A] })
    expect(judgeFleet([], null).verdict).toBe('NOT_READY')
  })
})

describe('collectWindow', () => {
  const nodes: Record<string, Record<string, unknown>> = {
    [A]: ok(A, win(zeros(10), 10), { apiKey: 'SECRET-KEY', token: 'SECRET-TOKEN', peers: [{ url: 'http://x' }] }),
    [B]: { ok: false, home: B, code: 'unreachable', error: 'unreachable: ETIMEDOUT' },
  }
  it('reads every node once, only the state path, and keeps a failed node as a row', async () => {
    const read = vi.fn(async (_path: string, base: string) => nodes[base]!)
    const report = await collectWindow({ bases: [A, B], expected: [A, B], read, now: () => NOW })
    expect(read.mock.calls).toEqual([[WINDOW_STATE_PATH, A], [WINDOW_STATE_PATH, B]])
    expect(report).toMatchObject({ ok: false, verdict: 'NOT_READY', requiredDays: 7, summary: { hosts: 2, ZERO: 1, DRAINING: 0, UNKNOWN: 1 } })
    expect(report.hosts.map((h: { verdict: string }) => h.verdict)).toEqual(['ZERO', 'UNKNOWN'])
  })
  it('exits ok only on READY', async () => {
    const read = async (_p: string, base: string) => ok(base, win(zeros(10), 10))
    expect((await collectWindow({ bases: [A, B], expected: [A, B], read, now: () => NOW })).ok).toBe(true)
    expect((await collectWindow({ bases: [A, B], expected: null, read, now: () => NOW })).ok).toBe(false)
  })
  it('carries no credentials or other state fields into the report', async () => {
    const report = await collectWindow({ bases: [A], expected: [A], read: async () => nodes[A]!, now: () => NOW })
    const text = JSON.stringify(report)
    expect(text).not.toMatch(/SECRET|apiKey|token|peers/)
  })
  it('judges each node against the moment of its own read', async () => {
    let n = 0
    const times = [NOW, NOW + 30 * 86_400_000]
    const report = await collectWindow({ bases: [A, B], expected: [A, B], read: async (_p: string, base: string) => ok(base, win(zeros(10), 10)), now: () => times[n++]! })
    expect(report.hosts.map((h: { verdict: string }) => h.verdict)).toEqual(['ZERO', 'UNKNOWN'])
  })
})

describe('windowLines and parseExpected', () => {
  it('prints each host, its reasons, the notice and the fleet line', async () => {
    const read = async (_p: string, base: string) => base === A ? ok(A, win(zeros(10), 10)) : { ok: false, home: B, code: 'unreachable', error: 'unreachable: ETIMEDOUT' }
    const lines = windowLines(await collectWindow({ bases: [A, B], expected: null, read, now: () => NOW })).join('\n')
    expect(lines).toContain(WINDOW_NOTICE)
    expect(lines).toContain(A + '  ZERO')
    expect(lines).toMatch(/b\.example:1  UNKNOWN[\s\S]*unreachable: ETIMEDOUT/)
    expect(lines).toMatch(/fleet NOT_READY: 1 ZERO, 0 DRAINING, 1 UNKNOWN of 2 host\(s\); no host list was given/)
  })
  it('reads a host list as lines (comments and blanks ignored) or as a JSON array', () => {
    expect(parseExpected('# fleet\n' + A + '\n\n' + B + '/  # second\n')).toEqual([A, B])
    expect(parseExpected(JSON.stringify([A, B + '/']))).toEqual([A, B])
    expect(() => parseExpected('[1,2]')).toThrow(/array of strings/)
    expect(parseExpected('   \n# nothing\n')).toEqual([])
  })
})

/** A real WindowMeasure that has run `wholeDays` clean days up to the day before 2026-12-10T12:00Z. */
function realView(wholeDays: number) {
  const path = join(mkdtempSync(join(tmpdir(), 'window-evidence-')), 'a2a', 'origin-claim-window.json')
  mkdirSync(dirname(path), { recursive: true })
  const days = Array.from({ length: wholeDays }, (_, i) => ({ day: dayAgo(wholeDays - i), legacy: 0, unbound: 0, boundMiss: 0 }))
  writeFileSync(path, JSON.stringify({ run: { since: dayAgo(wholeDays), clean: true, lastSeenAt: NOW - 2 * 60_000 }, days }))
  return new WindowMeasure(path, () => NOW).view()
}

describe('a node that ran longer than the state face shows (review P0)', () => {
  it('pins the view and keep limits to the measure', () => {
    expect([WINDOW_VIEW_DAYS, WINDOW_KEEP_DAYS]).toEqual([SRC_VIEW, SRC_KEEP])
  })
  it.each([7, 13, 14, 15, 19, 29])('a real measure after %i clean whole days is ZERO', wholeDays => {
    const view = realView(wholeDays)
    expect(view.zeroStreakDays).toBe(wholeDays)
    expect(judge(ok(A, view))).toMatchObject({ verdict: 'ZERO', reasons: [] })
  })
  it('a node that ran 14 days shows 14 buckets of which 13 are whole days, and is still ZERO', () => {
    const view = realView(19)
    expect(view.days).toHaveLength(WINDOW_VIEW_DAYS)
    expect(judge(ok(A, view)).verdict).toBe('ZERO')
  })
  it('a cut view still refuses a streak below what its buckets show, or above what the node keeps', () => {
    const view = realView(19)
    expect(judge(ok(A, { ...view, zeroStreakDays: 5 })).reasons.join()).toMatch(/^streak-mismatch.*view is cut/)
    expect(judge(ok(A, { ...view, zeroStreakDays: WINDOW_KEEP_DAYS + 1 })).verdict).toBe('UNKNOWN')
  })
  it('a view that is not cut keeps the exact match: 10 buckets saying 12 days is still a mismatch', () => {
    expect(judge(ok(A, win(zeros(10), 12, { since: dayAgo(10) }))).reasons.join()).toMatch(/^streak-mismatch/)
  })
})

describe('the evidence rows (review P1)', () => {
  it('a ZERO host carries the last 7 whole days as the node reports them and the sum of the three counters', () => {
    const row = judge(ok(A, { since: dayAgo(10), zeroStreakDays: 10, persisted: true, days: [zero(0), ...zeros(10).map((d, i) => i === 2 ? { ...d, secret: 'SECRET-DAY-FIELD' } : d)] }))
    expect(row.verdict).toBe('ZERO')
    expect(row.days).toEqual(Array.from({ length: 7 }, (_, i) => zero(i + 1)))
    expect(row.totals).toEqual({ legacy: 0, unbound: 0, boundMiss: 0 })
    expect(JSON.stringify(row)).not.toContain('SECRET')
  })
  it('a DRAINING host sums the counters over the 7 days; an invalid or malformed bucket is shown but not summed', () => {
    const d = zeros(10); d[1] = { ...zero(2), legacy: 3, unbound: 1 }; d[4] = { ...zero(5), boundMiss: 2 }
    expect(judge(ok(A, win(d, 1))).totals).toEqual({ legacy: 3, unbound: 1, boundMiss: 2 })
    const inv = zeros(10); inv[2] = { ...zero(3), invalid: true, legacy: 99 }
    const row = judge(ok(A, win(inv, 2, { since: dayAgo(10) })))
    expect(row.totals).toEqual({ legacy: 0, unbound: 0, boundMiss: 0 })
    expect(row.days.find((x: { day: string }) => x.day === dayAgo(3))).toEqual({ day: dayAgo(3), invalid: true })
  })
  it('a host that did not answer has no days and no totals, and the lines print the sums', () => {
    expect(judge({ ok: false, home: A, code: 'unreachable', error: 'x' })).toMatchObject({ days: [], totals: null })
    const lines = windowLines({ hosts: [judge(ok(A, win(zeros(10), 10)))], unlisted: [], expected: null, verdict: 'UNVERIFIED', summary: { hosts: 1, ZERO: 1, DRAINING: 0, UNKNOWN: 0 } }).join('\n')
    expect(lines).toContain('last 7 whole days (7 buckets read): legacy 0, unbound 0, boundMiss 0')
  })
})

describe('a window that contradicts itself is UNKNOWN (review P1)', () => {
  it.each([
    ['an invalid bucket first, a clean one for the same day after', () => [{ ...zero(1), legacy: 99, invalid: true }, ...zeros(10)]],
    ['a non-zero bucket first, a clean one for the same day after', () => [{ ...zero(2), unbound: 4 }, ...zeros(10)]],
    ['a clean bucket first, a non-zero one for the same day after', () => [...zeros(10), { ...zero(3), boundMiss: 1 }]],
  ])('%s', (_label, make) => {
    const row = judge(ok(A, { since: dayAgo(10), zeroStreakDays: 10, persisted: true, days: make() }))
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.reasons.join()).toMatch(/duplicate bucket/)
  })
  it('a since in the future is UNKNOWN, not a measuring node', () => {
    const row = judge(ok(A, win(zeros(3), 3, { since: dayAgo(-2) })))
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.reasons.join()).toMatch(/since is in the future/)
  })
})

describe('originClaimSources and boundMissRecent gate (#64)', () => {
  it('missing originClaimSources is UNKNOWN (never ZERO), while still surfacing boundMissRecent', () => {
    const row = judge({
      ok: true,
      home: A,
      body: {
        version: '0.8.10-hotfix.4',
        originClaimWindow: win(zeros(10), 10),
        boundMissRecent: [{ caller: 'ecom-pd-rsi', audience: 'http://100.75.181.127:12080', count: 3, lastAt: NOW - 60_000, secret: 'SECRET-BM' }],
      },
    })
    expect(row.verdict).toBe('UNKNOWN')
    expect(row.reasons.join('|')).toMatch(/no-sources/)
    expect(row.sources).toBeNull()
    expect(row.boundMissRecent).toEqual([{
      caller: 'ecom-pd-rsi',
      audience: 'http://100.75.181.127:12080',
      count: 3,
      lastAt: new Date(NOW - 60_000).toISOString(),
      inWindow: true,
    }])
    expect(JSON.stringify(row)).not.toContain('SECRET')
  })

  it('uncountable hosts, dropped sources, and malformed originClaimSources are UNKNOWN', () => {
    const unc = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: cleanSources({ uncountable: [{ source: 'http://bad.example', team: '中文队' }] }),
    }))
    expect(unc.verdict).toBe('UNKNOWN')
    expect(unc.reasons.join('|')).toMatch(/uncountable-sources/)

    const drop = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: cleanSources({ dropped: 2 }),
    }))
    expect(drop.verdict).toBe('UNKNOWN')
    expect(drop.reasons.join('|')).toMatch(/dropped-sources/)

    const badShape = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: { since: 'not-a-date', sources: [], uncountable: [], dropped: 0 },
    }))
    expect(badShape.verdict).toBe('UNKNOWN')
    expect(badShape.reasons.join('|')).toMatch(/bad-sources-shape/)
  })

  it('in-window offending sources (and pre-timestamp offending sources) hold the host at DRAINING; pre-window historical hits do not deadlock ZERO', () => {
    const inWin = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: cleanSources({
        sources: [{
          source: 'ecom-pd-rsi/fdb20e67c761407d', team: 'ecom-pd-rsi', verified: true, cli: true,
          bound: 10, unbound: 3, noEnvelope: 0,
          lastAt: new Date(NOW - 30_000).toISOString(),
          lastUnboundAt: new Date(NOW - 30_000).toISOString(),
          secretField: 'SECRET-SRC',
        }],
      }),
    }))
    expect(inWin.verdict).toBe('DRAINING')
    expect(inWin.reasons.join('|')).toMatch(/offending-sources.*ecom-pd-rsi/)
    expect(inWin.sources?.offending).toHaveLength(1)
    expect(inWin.sources?.offending[0]).toMatchObject({ source: 'ecom-pd-rsi/fdb20e67c761407d', unbound: 3, inWindow: true })
    expect(JSON.stringify(inWin)).not.toContain('SECRET')

    // Pre-timestamp build with unbound > 0 fails closed as inWindow: true.
    const noTs = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: cleanSources({
        sources: [{ source: 'http://legacy.example', team: 'dsh', verified: true, bound: 5, unbound: 1, noEnvelope: 0, lastAt: new Date(NOW - 9 * 86_400_000).toISOString() }],
      }),
    }))
    expect(noTs.verdict).toBe('DRAINING')
    expect(noTs.sources?.offending[0]?.inWindow).toBe(true)

    // Historical offense strictly before the 7-day clean window does NOT deadlock a continuously running ZERO host.
    const historical = judge(ok(A, win(zeros(10), 10), {
      originClaimSources: cleanSources({
        sources: [{
          source: 'http://migrated.example', team: 'dsh', verified: true,
          bound: 100, unbound: 2, noEnvelope: 0,
          lastAt: new Date(NOW - 60_000).toISOString(),
          lastUnboundAt: new Date(NOW - 9 * 86_400_000).toISOString(),
        }],
      }),
      boundMissRecent: [{ caller: 'migrated', audience: 'http://old.example', count: 2, lastAt: NOW - 9 * 86_400_000 }],
    }))
    expect(historical.verdict).toBe('ZERO')
    expect(historical.sources?.offending[0]?.inWindow).toBe(false)
    expect(historical.boundMissRecent[0]?.inWindow).toBe(false)

    // In-window boundMissRecent holds a host at DRAINING and appears in windowLines.
    const missInWin = judge(ok(A, win(zeros(10), 10), {
      boundMissRecent: [{ caller: 'ecom-pd-rsi', audience: 'http://100.75.181.127:12080', count: 1, lastAt: NOW - 30_000 }],
    }))
    expect(missInWin.verdict).toBe('DRAINING')
    const rendered = windowLines({ hosts: [inWin, missInWin], unlisted: [], expected: null, verdict: 'NOT_READY', summary: { hosts: 2, ZERO: 0, DRAINING: 2, UNKNOWN: 0 } }).join('\n')
    expect(rendered).toContain('source offending ecom-pd-rsi/fdb20e67c761407d')
    expect(rendered).toContain('boundMissRecent ecom-pd-rsi -> http://100.75.181.127:12080')
  })
})
