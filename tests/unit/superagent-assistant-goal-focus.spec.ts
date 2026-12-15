// @vitest-environment node
/**
 * #931 R3c (design docs/design/931-team-assistant-remaining-design.md §2.3 A & D):
 * `TeamSettings.goal` setting + `FOCUS` event + optional `yglEvidenceProbe` (3 deterministic stubs with explicit `ygl-skipped`
 * degradation) + `observerContext` / `teamView` goal projection + SuperagentHost integration.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  ASSISTANT_EVENT_CODES,
  DEFAULT_EVENT_CONFIG,
  FRESH_STATE,
  parseAssistantEvents,
  parseTeamGoal,
  restoreTeamGoal,
  stampTeamGoal,
  stepAssistantEvents,
  TEAM_GOAL_DEFAULT_EVERY_MIN,
  TEAM_GOAL_TEXT_MAX,
  type EngineState,
  type EventConfig,
  type GoalSnapshot,
  type SeatSnapshot,
  type TeamSnapshot,
} from '../../src/superagent/host/assistant-events.ts'
import {
  applyYglProbeResult,
  AssistantEventRunner,
  eventLine,
  type YglEvidenceProbe,
  type YglEvidenceProbeResult,
} from '../../src/superagent/host/assistant-events-runner.ts'
import { DEFAULT_SETTINGS, parseSettings, parseStoredSettings } from '../../src/superagent/host/policy.ts'
import { touchesRules } from '../../src/superagent/host/owner-proof.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const T0 = Date.parse('2026-12-15T00:00:00.000Z')
const MIN = 60_000
const iso = (ms: number): string => new Date(ms).toISOString()

const busySeat = (session = 'session-m1'): SeatSnapshot => ({
  session,
  role: 'member',
  loaded: true,
  idle: false,
  openTickets: 1,
  queued: 0,
})

const focusOnly: EventConfig = { ...DEFAULT_EVENT_CONFIG, on: ['FOCUS'] }

describe('TeamSettings.goal parsing, stamping, restoring, and owner-proof', () => {
  it('is absent by default, accepts valid goal with default everyMin=30, and clears with null', () => {
    expect(ASSISTANT_EVENT_CODES).toContain('FOCUS')
    expect(parseSettings({}, DEFAULT_SETTINGS)).toMatchObject({ ok: true })
    expect(parseTeamGoal(null)).toBeUndefined()
    expect(parseTeamGoal({ text: '  Ship #931 R3c  ' })).toEqual({ text: 'Ship #931 R3c', everyMin: TEAM_GOAL_DEFAULT_EVERY_MIN })
    expect(parseTeamGoal({ text: 'Ship #931', node: 'ygl:node/931-r3c', everyMin: 45 })).toEqual({ text: 'Ship #931', node: 'ygl:node/931-r3c', everyMin: 45 })
    expect(parseTeamGoal({ text: 'Ship #931', node: '', everyMin: 15 })).toEqual({ text: 'Ship #931', everyMin: 15 })
    expect(parseTeamGoal({ text: 'Ship #931', node: null })).toEqual({ text: 'Ship #931', everyMin: 30 })
  })

  it('ignores client-supplied updatedAt, stamps on set/change, preserves when unchanged, and restores cleanly', () => {
    const parsed = parseTeamGoal({ text: 'Ship #931', updatedAt: '2020-01-01T00:00:00.000Z' })
    expect(parsed).toEqual({ text: 'Ship #931', everyMin: 30 })
    expect(parsed).not.toHaveProperty('updatedAt')

    const first = stampTeamGoal(undefined, parsed as Exclude<typeof parsed, string | undefined>, iso(T0))!
    expect(first.updatedAt).toBe(iso(T0))
    // Unchanged goal keeps original updatedAt
    expect(stampTeamGoal(first, { text: 'Ship #931', everyMin: 30 }, iso(T0 + 10 * MIN))!.updatedAt).toBe(iso(T0))
    // Changed text, node, or everyMin restamps updatedAt
    expect(stampTeamGoal(first, { text: 'Ship #931 v2', everyMin: 30 }, iso(T0 + 10 * MIN))!.updatedAt).toBe(iso(T0 + 10 * MIN))
    expect(stampTeamGoal(first, { text: 'Ship #931', node: 'n1', everyMin: 30 }, iso(T0 + 10 * MIN))!.updatedAt).toBe(iso(T0 + 10 * MIN))
    expect(stampTeamGoal(first, { text: 'Ship #931', everyMin: 60 }, iso(T0 + 10 * MIN))!.updatedAt).toBe(iso(T0 + 10 * MIN))
    expect(stampTeamGoal(first, undefined, iso(T0 + 10 * MIN))).toBeUndefined()

    expect(restoreTeamGoal(first)).toEqual(first)
    expect(restoreTeamGoal({ text: 'Ship', everyMin: 30, updatedAt: 'not-a-date' })).toEqual({ text: 'Ship', everyMin: 30 })
    expect(restoreTeamGoal({ text: '' })).toBeUndefined()
    expect(parseStoredSettings({ goal: first })).toMatchObject({ ok: true, settings: { goal: first } })
    expect(parseStoredSettings({ goal: { bad: 1 } })).toMatchObject({ ok: true })
    expect((parseStoredSettings({ goal: { bad: 1 } }) as { settings: { goal?: unknown } }).settings.goal).toBeUndefined()
  })

  it('refuses malformed goal settings and requires owner rule proof', () => {
    const bads = [
      'text',
      7,
      [],
      {},
      { text: '' },
      { text: '   ' },
      { text: 'a'.repeat(TEAM_GOAL_TEXT_MAX + 1) },
      { text: 'bad\u0000text' },
      { text: 'ok', everyMin: 0 },
      { text: 'ok', everyMin: 1441 },
      { text: 'ok', everyMin: 1.5 },
      { text: 'ok', node: 'has space' },
      { text: 'ok', node: 'x'.repeat(121) },
      { text: 'ok', unknownField: true },
    ]
    for (const bad of bads) {
      expect(typeof parseTeamGoal(bad), JSON.stringify(bad)).toBe('string')
      expect(parseSettings({ goal: bad }, DEFAULT_SETTINGS), JSON.stringify(bad)).toMatchObject({ ok: false })
    }
    expect(touchesRules({ goal: { text: 'Ship' } })).toBe(true)
    expect(touchesRules({ goal: null })).toBe(true)
  })
})

describe('FOCUS event decision core', () => {
  const baselined: EngineState = { v: 1, baselined: true, conditions: {}, cards: {} }
  const snap = (nowMs: number, goal?: GoalSnapshot): TeamSnapshot => ({
    nowMs,
    seats: [busySeat()],
    lastActivityMs: nowMs,
    cards: [],
    ...(goal !== undefined ? { goal } : {}),
  })

  it('never fires when TeamSettings.goal is absent', () => {
    const step = stepAssistantEvents(baselined, snap(T0 + 120 * MIN), focusOnly)
    expect(step.events).toEqual([])
  })

  it('waits goal.everyMin after updatedAtMs, fires FOCUS once when overdue, stays quiet while overdue, and recovers once with MOVE on new ready progress', () => {
    const baseGoal: GoalSnapshot = {
      text: 'Complete #931 R3c',
      everyMin: 30,
      updatedAtMs: T0,
      lastReadyAtMs: null,
      yglStatus: 'ygl-skipped',
    }
    // 29m after goal set -> not overdue yet
    const s1 = stepAssistantEvents(baselined, snap(T0 + 29 * MIN, baseGoal), focusOnly)
    expect(s1.events).toEqual([])

    // 30m after goal set -> FOCUS fires once with explicit yglStatus: 'ygl-skipped'
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 30 * MIN, baseGoal), focusOnly)
    expect(s2.events).toHaveLength(1)
    expect(s2.events[0]).toMatchObject({
      code: 'FOCUS',
      detail: { everyMin: 30, staleMinutes: 30, goal: 'Complete #931 R3c', yglStatus: 'ygl-skipped' },
    })
    expect(eventLine(s2.events[0]!)).toContain('ygl-skipped')

    // 45m -> still overdue, edge-triggered so no repeat
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 45 * MIN, baseGoal), focusOnly)
    expect(s3.events).toEqual([])

    // 50m -> fresh ready report arrives -> recovers once with MOVE(FOCUS)
    const s4 = stepAssistantEvents(s3.state, snap(T0 + 50 * MIN, { ...baseGoal, lastReadyAtMs: T0 + 48 * MIN }), focusOnly)
    expect(s4.events).toEqual([{ code: 'MOVE', of: 'FOCUS', detail: {} }])

    // 55m -> still fresh -> silent
    const s5 = stepAssistantEvents(s4.state, snap(T0 + 55 * MIN, { ...baseGoal, lastReadyAtMs: T0 + 48 * MIN }), focusOnly)
    expect(s5.events).toEqual([])
  })

  it('adopts an already-overdue goal on first beat (!baselined) and announces it as carriedOver after cooldownMin', () => {
    const goal: GoalSnapshot = { text: 'Ship', everyMin: 30, updatedAtMs: T0 - 40 * MIN, lastReadyAtMs: null, yglStatus: 'ygl-skipped' }
    const s1 = stepAssistantEvents(FRESH_STATE, snap(T0, goal), { ...focusOnly, cooldownMin: 60 })
    expect(s1.events).toEqual([])
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 59 * MIN, goal), { ...focusOnly, cooldownMin: 60 })
    expect(s2.events).toEqual([])
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 60 * MIN, goal), { ...focusOnly, cooldownMin: 60 })
    expect(s3.events).toHaveLength(1)
    expect(s3.events[0]).toMatchObject({ code: 'FOCUS', detail: { carriedOver: true, yglStatus: 'ygl-skipped' } })
  })

  it('drops active FOCUS silently without emitting a spurious MOVE when the owner clears goal', () => {
    const goal: GoalSnapshot = { text: 'Ship', everyMin: 30, updatedAtMs: T0, lastReadyAtMs: null, yglStatus: 'ygl-skipped' }
    const s1 = stepAssistantEvents(baselined, snap(T0 + 35 * MIN, goal), focusOnly)
    expect(s1.events.map(e => e.code)).toEqual(['FOCUS'])
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 36 * MIN, undefined), focusOnly)
    expect(s2.events).toEqual([])
    expect(s2.state.conditions).toEqual({})
  })
})

describe('FOCUS optional yglEvidenceProbe — 3 deterministic stubs (design §2.3 D)', () => {
  function runnerWith(opts: {
    nowRef: { ms: number }
    goalRef: { goal: GoalSnapshot | undefined }
    probe?: YglEvidenceProbe
    timeoutMs?: number
  }) {
    let persisted: unknown = { v: 1, baselined: true, conditions: {}, cards: {}, runner: { open: [], toldAt: [] } }
    const delivered: string[] = []
    const rule = parseAssistantEvents({ enabled: true, on: ['FOCUS'] })
    if (typeof rule !== 'object' || rule === undefined) throw new Error('bad rule')
    const runner = new AssistantEventRunner({
      rule: () => rule,
      observers: () => ['session-obs'],
      snapshot: () => ({
        nowMs: opts.nowRef.ms,
        seats: [busySeat()],
        lastActivityMs: opts.nowRef.ms,
        cards: [],
        ...(opts.goalRef.goal !== undefined ? { goal: opts.goalRef.goal } : {}),
      }),
      deliver: (_session, text) => { delivered.push(text); return true },
      kept: { read: () => persisted, write: data => { persisted = data }, clear: () => { persisted = undefined } },
      escalate: () => true,
      now: () => iso(opts.nowRef.ms),
      logger: { info: () => undefined, warn: () => undefined },
      ...(opts.probe !== undefined ? { yglEvidenceProbe: opts.probe } : {}),
      ...(opts.timeoutMs !== undefined ? { yglProbeTimeoutMs: opts.timeoutMs } : {}),
    })
    return { runner, delivered }
  }

  it('stub ①: latestEvidenceAt within goal.everyMin suppresses FOCUS (and triggers MOVE recovery when previously overdue)', async () => {
    const nowRef = { ms: T0 + 40 * MIN }
    const goalRef: { goal: GoalSnapshot | undefined } = {
      goal: { text: 'Ship R3c', node: 'node-931', everyMin: 30, updatedAtMs: T0, lastReadyAtMs: null, yglStatus: 'ygl-skipped' },
    }
    let evidenceAt: number | null = T0 + 25 * MIN // 15m old < 30m -> fresh!
    const probe: YglEvidenceProbe = async () => ({ ok: true, latestEvidenceAt: evidenceAt })
    const { runner, delivered } = runnerWith({ nowRef, goalRef, probe })

    await runner.tickAsync()
    expect(delivered).toEqual([])

    // Evidence becomes stale (40m old) -> FOCUS fires
    evidenceAt = T0
    await runner.tickAsync()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('FOCUS')
    expect(delivered[0]).toContain('(ygl: stale)')

    // Fresh ygl evidence arrives -> MOVE recovery fires
    evidenceAt = T0 + 38 * MIN
    nowRef.ms = T0 + 41 * MIN
    await runner.tickAsync()
    expect(delivered).toHaveLength(2)
    expect(delivered[1]).toContain('MOVE')
  })

  it('stub ②: stale or null latestEvidenceAt with no fresh ready report fires FOCUS', async () => {
    const nowRef = { ms: T0 + 35 * MIN }
    const goalRef: { goal: GoalSnapshot | undefined } = {
      goal: { text: 'Ship R3c', node: 'node-931', everyMin: 30, updatedAtMs: T0, lastReadyAtMs: null, yglStatus: 'ygl-skipped' },
    }
    const probe: YglEvidenceProbe = async () => ({ ok: true, latestEvidenceAt: null })
    const { runner, delivered } = runnerWith({ nowRef, goalRef, probe })

    await runner.tickAsync()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toContain('FOCUS')
    expect(delivered[0]).toContain('(ygl: no evidence)')
  })

  it('stub ③: absent probe, { ok: false, reason }, rejection, or timeout explicitly marks ygl-skipped and judges by ticket ready timestamp alone', async () => {
    const cases: Array<[string, YglEvidenceProbe | undefined, number | undefined, string]> = [
      ['no probe configured', undefined, undefined, 'no-ygl-probe'],
      ['probe returns { ok: false }', async () => ({ ok: false, reason: 'ygl-offline' }), undefined, 'ygl-offline'],
      ['probe rejects', async () => { throw new Error('boom') }, undefined, 'probe-error'],
      ['probe times out', () => new Promise<YglEvidenceProbeResult>(() => undefined), 15, 'probe-timeout'],
    ]

    for (const [label, probe, timeoutMs, expectedReason] of cases) {
      // With stale/absent ticket ready -> fires FOCUS with explicit ygl-skipped and reason
      const nowRef = { ms: T0 + 35 * MIN }
      const goalRef: { goal: GoalSnapshot | undefined } = {
        goal: { text: 'Ship R3c', node: 'node-931', everyMin: 30, updatedAtMs: T0, lastReadyAtMs: null, yglStatus: 'ygl-skipped' },
      }
      const overdue = runnerWith({ nowRef, goalRef, probe, timeoutMs })
      await overdue.runner.tickAsync()
      expect(overdue.delivered, label).toHaveLength(1)
      expect(overdue.delivered[0], label).toContain('FOCUS')
      expect(overdue.delivered[0], label).toContain(`ygl-skipped: ${expectedReason}`)

      // With fresh ticket ready (10m ago < 30m) -> probe failure does NOT cause a false FOCUS alert!
      const freshGoalRef: { goal: GoalSnapshot | undefined } = {
        goal: { text: 'Ship R3c', node: 'node-931', everyMin: 30, updatedAtMs: T0, lastReadyAtMs: T0 + 25 * MIN, yglStatus: 'ygl-skipped' },
      }
      const fresh = runnerWith({ nowRef, goalRef: freshGoalRef, probe, timeoutMs })
      await fresh.runner.tickAsync()
      expect(fresh.delivered, `${label} (fresh ready)`).toEqual([])
    }

    // applyYglProbeResult handles non-finite timestamps fail-safely as ygl-skipped
    const badTs = applyYglProbeResult(
      { nowMs: T0, seats: [], lastActivityMs: T0, cards: [], goal: { text: 'x', node: 'n', everyMin: 30, lastReadyAtMs: null, yglStatus: 'ygl-skipped' } },
      { ok: true, latestEvidenceAt: Number.NaN },
    )
    expect(badTs.goal).toMatchObject({ yglStatus: 'ygl-skipped', yglSkipReason: 'invalid-timestamp' })
  })
})

describe('TeamSettings.goal and FOCUS on SuperagentHost', () => {
  const router = 'session-router', worker = 'session-member', observer = 'session-observer'

  function bootHost(opts: {
    nowRef: { ms: number }
    tickets?: object[]
    probe?: YglEvidenceProbe
  }) {
    const home = mkdtempSync(join(tmpdir(), 'assistant-goal-focus-'))
    if (opts.tickets !== undefined) {
      mkdirSync(join(home, 'superagent'), { recursive: true })
      writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({
        v: 1, triggers: [], dispositions: [], threads: [], tickets: opts.tickets, decisions: [], outbox: [],
      }))
    }
    const delivered: Array<{ session: string; text: string }> = []
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : 'superagent-member'
    const h = new SuperagentHost({
      home,
      canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer], remote: [] } : undefined,
      logger: { info: () => undefined, warn: () => undefined },
      deliverToSession: (session: string, text: string) => { delivered.push({ session, text }); return true },
      interval: () => () => undefined,
      sessionName: (id: string) => id,
      sessionLoaded: () => true,
      sessionBusy: () => true,
      bootSettled: () => true,
      now: () => iso(opts.nowRef.ms),
      presetOf,
      decisionTeamId: 'team-id',
      assistantUserAudit: () => true,
      ...(opts.probe !== undefined ? { yglEvidenceProbe: opts.probe } : {}),
    } as never)
    const save = (settings: object) => h.saveSettings({ canvas: 'team', router, ...settings }, () => true, presetOf)
    return { h, home, delivered, save }
  }

  it('persists goal with host updatedAt, exposes it in observerContext and a2a_user teams, stays off by default, and fires/settles FOCUS end-to-end', async () => {
    const nowRef = { ms: T0 }
    const { h, home, delivered, save } = bootHost({ nowRef })
    try {
      // Save goal while assistantEvents is off -> nothing fires
      expect(save({
        goal: { text: 'Ship R3c cleanly', node: 'ygl-node-1', everyMin: 30, updatedAt: '2020-01-01T00:00:00.000Z' },
        assistantScope: { enabled: true, allow: ['teams'] },
      })).toMatchObject({ ok: true })
      expect(h.settings.goal).toEqual({ text: 'Ship R3c cleanly', node: 'ygl-node-1', everyMin: 30, updatedAt: iso(T0) })
      const stored = JSON.parse(readFileSync(join(home, 'superagent', 'settings.json'), 'utf8')) as { goal?: object }
      expect(stored.goal).toEqual({ text: 'Ship R3c cleanly', node: 'ygl-node-1', everyMin: 30, updatedAt: iso(T0) })

      // observerContext summary and a2a_user teams expose the team's goal
      expect(h.observerContext(observer, { session_id: worker, view: 'summary' })).toMatchObject({ ok: true, goal: 'Ship R3c cleanly' })
      expect(h.assistantUser(observer, { command: 'teams' })).toMatchObject({ ok: true, teams: [{ goal: { text: 'Ship R3c cleanly', node: 'ygl-node-1', everyMin: 30 } }] })

      // With assistantEvents still off, ticking even after 40m fires nothing
      nowRef.ms = T0 + 40 * MIN
      await h.assistantEventsTickAsync()
      expect(delivered).toEqual([])

      // Turn assistantEvents on (FOCUS only), reset goal at T0+40m -> first beat baselines cleanly, 30m later FOCUS fires with ygl-skipped
      expect(save({ assistantEvents: { enabled: true, on: ['FOCUS'] }, goal: { text: 'Ship R3c cleanly v2', node: 'ygl-node-1', everyMin: 30 } })).toMatchObject({ ok: true })
      await h.assistantEventsTickAsync() // baselined at T0+40m (goal updatedAt = T0+40m)
      expect(delivered).toEqual([])

      nowRef.ms = T0 + 70 * MIN // 30m elapsed without ready report or ygl probe
      await h.assistantEventsTickAsync()
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.session).toBe(observer)
      expect(delivered[0]!.text).toContain('FOCUS')
      expect(delivered[0]!.text).toContain('ygl-skipped: no-ygl-probe')
      expect(delivered[0]!.text).toContain('Ship R3c cleanly v2')

      // Observer settles the FOCUS token via a2a_user call -> no escalation card after 1h
      const token = delivered[0]!.text.match(/\[助理事件 [0-9a-f]{8}\]/)?.[0]
      expect(token).toBeTruthy()
      h.assistantEventsSettle(observer, `Handled ${token!}`)
      nowRef.ms = T0 + 140 * MIN
      await h.assistantEventsTickAsync()
      expect(h.decisionCards()).toEqual([])

      // Clearing goal removes it from settings and observerContext returns goal: null
      expect(save({ goal: null })).toMatchObject({ ok: true })
      expect(h.settings.goal).toBeUndefined()
      expect(h.observerContext(observer, { session_id: worker, view: 'summary' })).toMatchObject({ ok: true, goal: null })
    } finally { await h.stop() }
  })

  it('suppresses FOCUS on SuperagentHost when a ticket has a fresh ready report within goal.everyMin', async () => {
    const nowRef = { ms: T0 }
    const ticket = {
      id: 't-1',
      title: 'Delivered feature',
      channels: [],
      origin: { triggerId: 'wb-11111111-1111-1111-1111-111111111111', triggerIds: [] },
      assignments: [{ id: 'a-1', member: worker, at: iso(T0), report: { state: 'ready', summary: 'done', at: iso(T0 + 20 * MIN) } }],
      inputs: [],
      undelivered: [],
      createdAt: iso(T0),
      updatedAt: iso(T0 + 20 * MIN),
    }
    const { h, delivered, save } = bootHost({ nowRef, tickets: [ticket] })
    try {
      expect(save({ assistantEvents: { enabled: true, on: ['FOCUS'] }, goal: { text: 'Ship R3c', everyMin: 30 } })).toMatchObject({ ok: true })
      await h.assistantEventsTickAsync() // baseline at T0
      nowRef.ms = T0 + 45 * MIN // 25m since ready report (at T0+20m) < 30m -> suppressed!
      await h.assistantEventsTickAsync()
      expect(delivered).toEqual([])

      nowRef.ms = T0 + 50 * MIN // 30m since ready report -> FOCUS fires!
      await h.assistantEventsTickAsync()
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.text).toContain('FOCUS')
    } finally { await h.stop() }
  })
})
