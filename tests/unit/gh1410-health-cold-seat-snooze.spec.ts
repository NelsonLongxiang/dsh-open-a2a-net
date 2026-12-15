// @vitest-environment node
/**
 * #1410:
 * 1. Sessions excluded from wake (`wakeExcludeSessions` / `sessionWakeExcluded`) do not raise
 *    `router-not-loaded` or `member-not-loaded` health problems / decision cards.
 * 2. Health reminder holds (especially `先忽略 24 小时` and observer-acted 1h holds) persist in
 *    `health-holds.json` across host restarts, including upgrade bootstrap from `decisions.json`
 *    and post-restart decisions made before the first health tick.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { Config, isWakeExcludedSession } from '../../src/config.ts'
import { SuperagentHost, type SuperagentHostDeps } from '../../src/superagent/host/index.ts'
import { HEALTH_TICK_MS, HOLD_IGNORE_MS, HOLD_OTHER_MS, HealthReminders, healthToken } from '../../src/superagent/host/health-reminders.ts'

const yes = (): boolean => true
const homes: string[] = []
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-gh1410-'))
  homes.push(dir)
  return dir
}

function bootTeam(opts: {
  home: string
  clock: { ms: number }
  loaded: (id: string) => boolean
  settled?: () => boolean
  excluded?: (id: string) => boolean
  local?: string[]
  router?: string
  presets?: Record<string, string>
  deliver?: (id: string, text: string) => boolean
  saveInitialSettings?: boolean
}) {
  const timers: Array<() => void> = []
  const local = opts.local ?? ['session-r1111111', 'session-51a6abcd-1111-2222-3333-444455556666', 'session-b2222222']
  const deps = {
    canvasTeam: () => ({ local, remote: [] }),
    home: opts.home,
    logger: { info: vi.fn(), warn: vi.fn() },
    deliverToSession: opts.deliver ?? vi.fn(() => false),
    sessionName: (id: string) => id,
    now: () => new Date(opts.clock.ms).toISOString(),
    interval: (fn: () => void, ms: number) => {
      if (ms === HEALTH_TICK_MS) timers.push(fn)
      return () => undefined
    },
    sessionLoaded: opts.loaded,
    ...(opts.excluded !== undefined ? { sessionWakeExcluded: opts.excluded } : {}),
    ...(opts.presets !== undefined ? { presetOf: (id: string) => opts.presets![id] } : {}),
    bootSettled: opts.settled ?? (() => true),
  } as unknown as SuperagentHostDeps
  const h = new SuperagentHost(deps)
  if (opts.saveInitialSettings !== false) {
    expect(h.saveSettings({
      canvas: 'finance',
      router: opts.router ?? 'session-r1111111',
    }, yes, opts.presets !== undefined ? id => opts.presets![id] : undefined)).toMatchObject({ ok: true })
  }
  h.start()
  return {
    h,
    tick: (advanceMs = HEALTH_TICK_MS) => {
      opts.clock.ms += advanceMs
      for (const fn of timers) fn()
    },
  }
}

describe('#1410 wakeExcludeSessions matching & config default', () => {
  it('defaults wakeExcludeSessions to [] and matches exact id, 8-hex short id, and import-<8hex>', () => {
    const parsed = Config({})
    expect(parsed.wakeExcludeSessions).toEqual([])
    const configured = Config({ wakeExcludeSessions: ['51a6abcd', 'session-exact-id'] })
    expect(configured.wakeExcludeSessions).toEqual(['51a6abcd', 'session-exact-id'])

    expect(isWakeExcludedSession('session-51a6abcd-1111-2222', undefined)).toBe(false)
    expect(isWakeExcludedSession('session-51a6abcd-1111-2222', [])).toBe(false)
    expect(isWakeExcludedSession('session-51a6abcd-1111-2222', ['session-51a6abcd-1111-2222'])).toBe(true)
    expect(isWakeExcludedSession('session-51a6abcd-1111-2222', ['51A6ABCD'])).toBe(true)
    expect(isWakeExcludedSession('51a6abcd-1111-2222', ['51a6abcd'])).toBe(true)
    expect(isWakeExcludedSession('session-import-51a6abcd9999', ['import-51a6abcd'])).toBe(true)
    expect(isWakeExcludedSession('session-import-51a6abcd9999', ['51a6abcd'])).toBe(true)
    expect(isWakeExcludedSession('session-deadbeef-1111-2222', ['51a6abcd', '   ', '51a6'])).toBe(false)
  })
})

describe('#1410 wake-excluded cold seats do not raise not-loaded health cards', () => {
  it('suppresses member-not-loaded and router-not-loaded for wake-excluded seats while keeping non-excluded seats alerted', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }
    const giantMember = 'session-51a6abcd-1111-2222-3333-444455556666'
    const excluded = (id: string) => isWakeExcludedSession(id, ['51a6abcd'])
    const notices: string[] = []
    const m = bootTeam({
      home,
      clock,
      loaded: id => id === 'session-r1111111' || id === 'session-obs11111',
      excluded,
      local: ['session-r1111111', giantMember, 'session-b2222222', 'session-obs11111'],
      presets: {
        'session-r1111111': 'superagent-router',
        [giantMember]: 'superagent-member',
        'session-b2222222': 'superagent-member',
        'session-obs11111': 'superagent-observer',
      },
      deliver: (id, text) => {
        if (id === 'session-obs11111') { notices.push(text); return true }
        return false
      },
    })
    try {
      // Only non-excluded unloaded member `session-b2222222` appears in health(); giantMember is suppressed.
      expect(m.h.health()).toEqual([{ code: 'member-not-loaded', session: 'session-b2222222' }])
      // membersView().members still honestly reports loaded: false for the excluded cold seat.
      expect(m.h.membersView().members.find(row => row.sessionId === giantMember)?.loaded).toBe(false)

      // Neither observer notices nor owner cards are emitted for the excluded cold seat.
      m.tick()
      expect(notices.every(n => !n.includes('51a6abcd'))).toBe(true)
      expect(notices.some(n => n.includes('session-b2222222'))).toBe(true)
      expect(m.h.decisionCards().some(c => c.reason === `member-not-loaded:${giantMember}`)).toBe(false)
    } finally {
      await m.h.stop()
    }
  })

  it('also suppresses router-not-loaded when router is wake-excluded, and withdraws stale open cards once excluded', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }
    const giantMember = 'session-51a6abcd-1111-2222-3333-444455556666'

    // First boot: not yet excluded -> raises router-not-loaded + member-not-loaded cards.
    const before = bootTeam({
      home,
      clock,
      loaded: () => false,
      local: ['session-r1111111', giantMember],
    })
    before.tick()
    expect(before.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(2)
    await before.h.stop()

    // Second boot: both router and giant member are now in wakeExcludeSessions -> stale open cards are withdrawn.
    const after = bootTeam({
      home,
      clock,
      loaded: () => false,
      excluded: id => isWakeExcludedSession(id, ['session-r1111111', '51a6abcd']),
      local: ['session-r1111111', giantMember],
      saveInitialSettings: false,
    })
    try {
      expect(after.h.health()).toEqual([])
      after.tick()
      expect(after.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    } finally {
      await after.h.stop()
    }
  })
})

describe('#1410 persistent health ignore holds across restarts', () => {
  it('persists 先忽略 24 小时 to health-holds.json, survives restarts and boot grace ticks, and re-raises after 24h', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }
    const holdsPath = join(home, 'superagent', 'health-holds.json')

    const run1 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'] })
    run1.tick()
    const cards = run1.h.decisionCards().filter(c => c.source === 'health')
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      expect(run1.h.decide(card.id, 'choose', '先忽略 24 小时')).toMatchObject({ ok: true })
    }
    expect(existsSync(holdsPath)).toBe(true)
    const saved = JSON.parse(readFileSync(holdsPath, 'utf8')) as Array<{ key: string; until: number }>
    expect(saved).toHaveLength(2)
    expect(saved.every(row => row.until === clock.ms + HOLD_IGNORE_MS)).toBe(true)
    await run1.h.stop()

    // Restart 1: boot grace tick (problems = []) must NOT drop persisted holds; settled ticks still stay silent.
    let settled = false
    const run2 = bootTeam({
      home,
      clock,
      loaded: () => false,
      settled: () => settled,
      local: ['session-r1111111', 'session-b2222222'],
      saveInitialSettings: false,
    })
    run2.tick() // boot grace (t + 15m)
    expect(run2.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    settled = true
    run2.tick(12 * 3_600_000) // t + 12h15m: still within 24h ignore window
    expect(run2.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    await run2.h.stop()

    // Restart 2: 23h45m still silent; crossing 24h re-raises both cards and prunes expired holds.
    const run3 = bootTeam({
      home,
      clock,
      loaded: () => false,
      local: ['session-r1111111', 'session-b2222222'],
      saveInitialSettings: false,
    })
    try {
      run3.tick(11 * 3_600_000 + 30 * 60_000) // t + 23h45m
      expect(run3.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
      run3.tick(15 * 60_000) // t + 24h00m: ignore expired -> cards return
      expect(run3.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(2)
      expect(JSON.parse(readFileSync(holdsPath, 'utf8'))).toEqual([])
    } finally {
      await run3.h.stop()
    }
  })

  it('persists 24h ignore even when owner decides an existing open card after restart before the first health tick', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }

    // Boot 1 raises open cards and restarts before owner clicks anything.
    const run1 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'] })
    run1.tick()
    const openIds = run1.h.decisionCards().filter(c => c.source === 'health').map(c => c.id)
    expect(openIds).toHaveLength(2)
    await run1.h.stop()

    // Boot 2: owner clicks 先忽略 24 小时 BEFORE any health tick has run on Boot 2.
    const run2 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'], saveInitialSettings: false })
    for (const id of openIds) {
      expect(run2.h.decide(id, 'choose', '先忽略 24 小时')).toMatchObject({ ok: true })
    }
    run2.tick()
    expect(run2.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    await run2.h.stop()

    // Boot 3: still ignored across another restart.
    const run3 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'], saveInitialSettings: false })
    try {
      run3.tick()
      expect(run3.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    } finally {
      await run3.h.stop()
    }
  })

  it('bootstraps active ignore holds once from decisions.json on upgrade, atomically writes health-holds.json, and keeps holds after deleting decisions.json and restarting', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }
    const holdsPath = join(home, 'superagent', 'health-holds.json')
    const decisionsPath = join(home, 'superagent', 'decisions.json')

    const run1 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'] })
    run1.tick()
    for (const card of run1.h.decisionCards().filter(c => c.source === 'health')) {
      expect(run1.h.decide(card.id, 'choose', '先忽略 24 小时')).toMatchObject({ ok: true })
    }
    const expectedUntil = clock.ms + HOLD_IGNORE_MS
    await run1.h.stop()

    // Simulate pre-upgrade state: decisions.json has the decided health cards, but health-holds.json does not exist yet.
    rmSync(holdsPath, { force: true })
    expect(existsSync(holdsPath)).toBe(false)

    // First boot after upgrade: immediately bootstraps and atomically persists health-holds.json on start.
    const upgraded = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'], saveInitialSettings: false })
    try {
      expect(existsSync(holdsPath)).toBe(true)
      const persisted = JSON.parse(readFileSync(holdsPath, 'utf8')) as Array<{ key: string; until: number }>
      expect(persisted).toHaveLength(2)
      expect(persisted.every(row => row.until === expectedUntil)).toBe(true)
      upgraded.tick()
      expect(upgraded.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
    } finally {
      await upgraded.h.stop()
    }

    // Delete old decisions.json completely and restart again: persisted health-holds.json alone keeps the ignore window active.
    rmSync(decisionsPath, { force: true })
    expect(existsSync(decisionsPath)).toBe(false)
    const afterDelete = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'], saveInitialSettings: false })
    try {
      afterDelete.tick(12 * 3_600_000) // t + 12h15m: still ignored without decisions.json
      expect(afterDelete.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(0)
      afterDelete.tick(12 * 3_600_000) // t + 24h15m: expired -> cards return
      expect(afterDelete.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(2)
    } finally {
      await afterDelete.h.stop()
    }
  })

  it('degrades cleanly when health-holds.json is corrupt and persists observerActed holds across restarts', async () => {
    const home = makeHome()
    const clock = { ms: Date.parse('2026-12-15T00:00:00.000Z') }
    const holdsPath = join(home, 'superagent', 'health-holds.json')

    const run1 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'] })
    await run1.h.stop()
    writeFileSync(holdsPath, '{corrupt json', 'utf8')

    const run2 = bootTeam({ home, clock, loaded: () => false, local: ['session-r1111111', 'session-b2222222'], saveInitialSettings: false })
    try {
      // Does not throw on corrupt health-holds.json; raises cards normally.
      run2.tick()
      expect(run2.h.decisionCards().filter(c => c.source === 'health')).toHaveLength(2)
    } finally {
      await run2.h.stop()
    }

    // Direct HealthReminders persistence test for observerActed 1h hold across restarts.
    const t0 = Date.parse('2026-12-15T00:00:00.000Z')
    let persistedObserver: Array<{ key: string; observer: string; since: number }> = []
    let persistedHolds: Array<{ key: string; until: number }> = []
    const told: string[] = []
    const makeReminders = () => new HealthReminders(
      () => 'card-1',
      () => undefined,
      () => [],
      () => new Date(t0).toISOString(),
      {
        pick: () => 'session-obs',
        tell: (_obs, text) => { told.push(text); return true },
        persist: { load: () => persistedObserver, save: rows => { persistedObserver = [...rows] } },
      },
      undefined,
      { persist: { load: () => persistedHolds, save: rows => { persistedHolds = [...rows] } } },
    )
    const r1 = makeReminders()
    r1.tick([{ code: 'member-not-loaded', session: 'session-x' }], t0)
    expect(told).toHaveLength(1)
    r1.observerActed('session-obs', `handled ${healthToken('member-not-loaded:session-x')}`, t0 + 60_000)
    expect(persistedHolds).toEqual([{ key: 'member-not-loaded:session-x', until: t0 + 60_000 + HOLD_OTHER_MS }])

    // Restart: within 1h hold, observer is NOT told again.
    const r2 = makeReminders()
    r2.tick([{ code: 'member-not-loaded', session: 'session-x' }], t0 + 30 * 60_000)
    expect(told).toHaveLength(1)
    // Past 1h hold, observer is told again.
    r2.tick([{ code: 'member-not-loaded', session: 'session-x' }], t0 + 60_000 + HOLD_OTHER_MS)
    expect(told).toHaveLength(2)
  })
})
