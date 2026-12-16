// @vitest-environment node
/**
 * #64 step 2: `originClaimUnboundWindow` hit counter, persisted zero-streak evidence,
 * and health reading across `WindowMeasure`, `/__dsh_a2a/state`, and `SuperagentHost` state/health
 * (aligned with #1279 `decision-push-refused` style; default flipped to `originClaimUnboundWindow: false`).
 */
import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
import { Config as ConfigSchema } from '../../src/config.ts'
import {
  originClaimUnboundWindowReading,
  WindowMeasure,
  type OriginClaimUnboundWindowReading,
} from '../../src/window-measure.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { problemKey, problemText } from '../../src/superagent/host/health-reminders.ts'
import { parseStateQuery, STATE_SECTIONS } from '../../src/superagent/host/state-query.ts'

const DAY_MS = 86_400_000
const at = (iso: string): number => Date.parse(iso)

describe('#64 originClaimUnboundWindow hit counter and health reading', () => {
  it('defaults both originClaimWindow and originClaimUnboundWindow to false (#64 step 2) while explicit true reopens for rollback', () => {
    const defaults = ConfigSchema({} as never)
    expect(defaults.originClaimWindow).toBe(false)
    expect(defaults.originClaimUnboundWindow).toBe(false)

    const reopened = ConfigSchema({ originClaimUnboundWindow: true } as never)
    expect(reopened.originClaimUnboundWindow).toBe(true)
    expect(reopened.originClaimWindow).toBe(false)
  })

  it('produces clean zero-hit evidence over 7+ consecutive UTC days and never double-counts boundMiss or hides hits across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-unbound-window-health-'))
    const file = join(dir, 'origin-claim-window.json')
    let now = at('2026-12-01T12:00:00Z')
    const measure = new WindowMeasure(file, () => now)

    // Advance 8 clean uninterrupted UTC days (2026-12-02 .. 2026-12-08 are 7 whole valid zero days before 12-09).
    for (let d = 1; d <= 8; d++) {
      now = at('2026-12-01T12:00:00Z') + d * DAY_MS
      measure.touch()
    }
    const clean = originClaimUnboundWindowReading({
      open: true,
      hits: 0,
      boundMissHits: 0,
      window: measure.view(),
      lastHitAt: measure.lastUnboundHitAt(),
    })
    expect(clean).toMatchObject({
      open: true,
      hits: 0,
      boundMissHits: 0,
      windowHits: 0,
      windowBoundMissHits: 0,
      zeroStreakDays: 7,
      persisted: true,
      lastHitAt: null,
      health: {
        code: 'origin-claim-unbound-window-ok',
        ok: true,
        count: 0,
        zeroStreakDays: 7,
        persisted: true,
      },
    })

    // Record one boundMiss fallback (note('unbound') + note('boundMiss')) and one pure unbound hit -> 2 hits total (never 3).
    measure.note('unbound')
    measure.note('boundMiss')
    now += 5_000
    measure.note('unbound')
    const hitIso = new Date(now).toISOString()

    const active = originClaimUnboundWindowReading({
      open: true,
      hits: 2,
      boundMissHits: 1,
      window: measure.view(),
      lastHitAt: measure.lastUnboundHitAt(),
    })
    expect(active).toMatchObject({
      open: true,
      hits: 2,
      boundMissHits: 1,
      windowHits: 2,
      windowBoundMissHits: 1,
      lastHitAt: hitIso,
      health: {
        code: 'origin-claim-unbound-window-hit',
        ok: false,
        count: 2,
        persisted: true,
      },
    })
    expect(active.health.detail).toContain('processHits=2')
    expect(active.health.detail).toContain('windowHits=2')
    expect(active.health.detail).toContain('boundMiss=1')
    expect(active.health.detail).toContain(`lastHitAt=${hitIso}`)

    // Restart the process on the same day: in-process hits reset to 0 and today's bucket becomes invalid,
    // but persisted windowHits (2) and lastHitAt MUST remain visible and keep health degraded (never hide hits as zero).
    measure.close()
    now += 60_000
    const restarted = new WindowMeasure(file, () => now)
    expect(restarted.lastUnboundHitAt()).toBe(hitIso)
    const afterRestart = originClaimUnboundWindowReading({
      open: true,
      hits: 0,
      boundMissHits: 0,
      window: restarted.view(),
      lastHitAt: restarted.lastUnboundHitAt(),
    })
    expect(afterRestart).toMatchObject({
      open: true,
      hits: 0,
      windowHits: 2,
      windowBoundMissHits: 1,
      lastHitAt: hitIso,
      health: {
        code: 'origin-claim-unbound-window-hit',
        ok: false,
        count: 2,
      },
    })

    // When the operator closes originClaimUnboundWindow, health reports closed/ok.
    const closed = originClaimUnboundWindowReading({
      open: false,
      hits: 0,
      boundMissHits: 0,
      window: restarted.view(),
      lastHitAt: restarted.lastUnboundHitAt(),
    })
    expect(closed.health).toMatchObject({
      code: 'origin-claim-unbound-window-closed',
      ok: true,
      count: 0,
    })
  })

  it.each([
    ['out-of-Date-range finite positive (1e20)', 1e20],
    ['one ms past Date max (8.64e15 + 1)', 8_640_000_000_000_001],
    ['negative number', -1000],
    ['non-number string', 'not-a-timestamp'],
  ])('drops damaged persisted lastUnboundHitAt (%s) on restart, warns, and never throws from state/health', (_label, badTimestamp) => {
    const dir = mkdtempSync(join(tmpdir(), 'a2a-unbound-window-damaged-'))
    const file = join(dir, 'origin-claim-window.json')
    const now = at('2026-12-14T06:00:00Z')
    writeFileSync(file, JSON.stringify({
      run: { since: '2026-12-13', clean: true, lastSeenAt: at('2026-12-13T23:59:00Z') },
      lastUnboundHitAt: badTimestamp,
      days: [{ day: '2026-12-13', legacy: 0, unbound: 1, boundMiss: 0 }],
    }))

    const warnings: string[] = []
    const restarted = new WindowMeasure(file, () => now, msg => warnings.push(msg))
    expect(warnings.some(w => w.includes('1 damaged'))).toBe(true)
    expect(restarted.lastUnboundHitAt()).toBeNull()

    const reading = originClaimUnboundWindowReading({
      open: true,
      hits: 0,
      boundMissHits: 0,
      window: restarted.view(),
      lastHitAt: restarted.lastUnboundHitAt(),
    })
    expect(reading).toMatchObject({
      open: true,
      hits: 0,
      windowHits: 1,
      lastHitAt: null,
      health: {
        code: 'origin-claim-unbound-window-hit',
        ok: false,
        count: 1,
      },
    })
    expect(reading.health.detail).not.toContain('lastHitAt=')

    // Verify SuperagentHost state() and health() never throw when reading a restarted measure with damaged lastUnboundHitAt.
    const host = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r'], remote: [] } : undefined,
      home: mkdtempSync(join(tmpdir(), 'sa-unbound-damaged-')),
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      sessionLoaded: () => true,
      now: () => '2026-12-14T06:00:00.000Z',
      originClaimUnboundWindow: () => reading,
    } as never)
    expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    host.start()
    expect(host.state({ only: ['originClaimUnboundWindow'] })).toEqual({ originClaimUnboundWindow: reading })
    expect(host.health().filter(p => p.code === 'origin-claim-unbound-window-hit')).toEqual([
      { code: 'origin-claim-unbound-window-hit', count: 1, detail: reading.health.detail },
    ])
  })

  it('wires originClaimUnboundWindow into SuperagentHost state(), ?only= filtering, health(), problemKey, and problemText', () => {
    expect(STATE_SECTIONS).toContain('originClaimUnboundWindow')
    expect(parseStateQuery(new URLSearchParams('only=originClaimUnboundWindow'))).toEqual({
      only: ['originClaimUnboundWindow'],
    })

    let current: OriginClaimUnboundWindowReading = {
      open: true,
      hits: 0,
      boundMissHits: 0,
      windowHits: 0,
      windowBoundMissHits: 0,
      zeroStreakDays: 3,
      persisted: true,
      since: '2026-12-10',
      lastHitAt: null,
      health: {
        code: 'origin-claim-unbound-window-ok',
        ok: true,
        count: 0,
        zeroStreakDays: 3,
        persisted: true,
        detail: 'zero hits (zeroStreakDays=3, persisted=true)',
      },
    }

    const home = mkdtempSync(join(tmpdir(), 'sa-unbound-window-'))
    const host = new SuperagentHost({
      canvasTeam: (name: string) => name === 'team' ? { local: ['session-r'], remote: [] } : undefined,
      home,
      logger: { info: () => {}, warn: () => {} },
      deliverToSession: () => true,
      interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }),
      sessionName: (id: string) => id,
      sessionLoaded: () => true,
      now: () => '2026-12-14T05:00:00.000Z',
      originClaimUnboundWindow: () => current,
    } as never)
    expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    host.start()

    // Zero hits: state exposes the reading, health() has NO origin-claim-unbound-window-hit problem.
    const fullZero = host.state()
    expect(fullZero.originClaimUnboundWindow).toEqual(current)
    expect(host.state({ only: ['originClaimUnboundWindow'] })).toEqual({ originClaimUnboundWindow: current })
    expect(host.health().filter(p => p.code === 'origin-claim-unbound-window-hit')).toEqual([])

    // Non-zero hits while open: health() emits one `origin-claim-unbound-window-hit` problem matching #1279 style.
    current = {
      ...current,
      hits: 2,
      boundMissHits: 1,
      windowHits: 2,
      windowBoundMissHits: 1,
      lastHitAt: '2026-12-14T04:55:00.000Z',
      health: {
        code: 'origin-claim-unbound-window-hit',
        ok: false,
        count: 2,
        zeroStreakDays: 0,
        persisted: true,
        detail: 'processHits=2, windowHits=2, boundMiss=1, zeroStreakDays=0, lastHitAt=2026-12-14T04:55:00.000Z',
      },
    }
    const problems = host.health().filter(p => p.code === 'origin-claim-unbound-window-hit')
    expect(problems).toEqual([
      {
        code: 'origin-claim-unbound-window-hit',
        count: 2,
        detail: current.health.detail,
      },
    ])
    expect(problemKey(problems[0]!)).toBe('origin-claim-unbound-window-hit')
    expect(problemText(problems[0]!)).toContain('originClaimUnboundWindow')
    expect(problemText(problems[0]!)).toContain('2 次')

    // Clearing hits (or closing window) removes the health problem automatically.
    current = {
      ...current,
      open: false,
      hits: 0,
      windowHits: 0,
      health: {
        code: 'origin-claim-unbound-window-closed',
        ok: true,
        count: 0,
        zeroStreakDays: 0,
        persisted: true,
        detail: 'originClaimUnboundWindow is closed',
      },
    }
    expect(host.health().filter(p => p.code === 'origin-claim-unbound-window-hit')).toEqual([])
  })
})
