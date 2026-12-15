// @vitest-environment node
/**
 * #931 R3e (design docs/design/931-team-assistant-remaining-design.md §2.3 A & C):
 * J 7-layer assistant self-scorecard (`a2a_ticket_read { kind: "scorecard" }`), honesty on unavailable sources,
 * low-sample suppression, `SELF` event transitions, runner flow telemetry, and end-to-end `SuperagentHost` integration.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtempSync } from '../temp-dirs.ts'
import {
  DEFAULT_SCORECARD_THRESHOLDS,
  evaluateScorecard,
  type ScorecardInput,
} from '../../src/superagent/host/assistant-scorecard.ts'
import {
  ASSISTANT_EVENT_CODES,
  DEFAULT_EVENT_CONFIG,
  FRESH_STATE,
  parseAssistantEvents,
  stepAssistantEvents,
  type EngineState,
  type EventConfig,
  type SeatSnapshot,
  type TeamSnapshot,
} from '../../src/superagent/host/assistant-events.ts'
import { AssistantEventRunner, eventLine } from '../../src/superagent/host/assistant-events-runner.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const T0 = Date.parse('2026-12-15T00:00:00.000Z')
const MIN = 60_000
const iso = (ms: number): string => new Date(ms).toISOString()

function baseInput(over: Partial<ScorecardInput> = {}): ScorecardInput {
  return {
    nowMs: T0 + 60 * MIN,
    results: { readyCount: 0, lastReadyAtMs: null },
    ownerBurden: { ownerDecisionsCount: 0, waitingCardsCount: 0, ownerHandleDurationsMs: [] },
    teamFlow: { available: false, freeMinutes: 0, haltMinutes: 0, pileCount: 0, jamCount: 0, openEventsCount: 0, responseDelaysMs: [] },
    interventions: { byMethod: {} },
    decisions: { total: 0, overriddenWithin24h: 0, byTargetKind: {} },
    selfBalance: { observerSession: 'session-obs', recentTexts: [] },
    ...over,
  }
}

describe('J 7-layer evaluateScorecard — honesty, low-sample suppression, and SELF breaches', () => {
  it('marks unwired sources explicitly unavailable and NEVER triggers SELF on missing data or small samples', () => {
    const empty = evaluateScorecard(baseInput())
    expect(empty.results).toEqual({ status: 'no-data', readyCount: 0, minutesSinceLastReady: null })
    expect(empty.ownerBurden).toEqual({ status: 'no-data', ownerDecisionsCount: 0, waitingCardsCount: 0, meanHandleMinutes: null })
    expect(empty.teamFlow.status).toBe('unavailable')
    expect(empty.interventions.status).toBe('unavailable')
    expect(empty.interventions.reason).toBeTruthy()
    expect(empty.decisions).toMatchObject({ status: 'no-data', total: 0, overriddenWithin24h: 0, overrideRate: null, repeatedCount: 0 })
    expect(empty.claimAccuracy).toMatchObject({ status: 'unavailable', checkedCount: null, falseCompletionCount: null })
    expect(empty.selfBalance.lessons).toMatchObject({ status: 'unavailable' })
    expect(empty.selfCheck).toEqual({ ok: true, breaches: [], skippedForLowSample: [] })

    // Low sample sizes (< 5 moves, < 5 decisions) must NEVER trigger SELF even with 0% reviewed and 100% override!
    const lowSample = evaluateScorecard(baseInput({
      interventions: { byMethod: { steer: 2, request: 2 }, reviewedCount: 0 },
      decisions: { total: 4, overriddenWithin24h: 4, byTargetKind: { 'ticket-answer': 4 } },
    }))
    expect(lowSample.interventions.status).toBe('insufficient-data')
    expect(lowSample.selfCheck.ok).toBe(true)
    expect(lowSample.selfCheck.breaches).toEqual([])
    expect(lowSample.selfCheck.skippedForLowSample).toEqual([
      'reviewedRatio (4/5 moves)',
      'overrideRate (4/5 decisions)',
    ])
  })

  it('computes all 7 layers accurately and triggers SELF on every hard threshold breach once sample thresholds are met', () => {
    const report = evaluateScorecard(baseInput({
      results: { readyCount: 3, lastReadyAtMs: T0 + 45 * MIN },
      ownerBurden: { ownerDecisionsCount: 2, waitingCardsCount: 1, ownerHandleDurationsMs: [5 * MIN, 15 * MIN] },
      teamFlow: { available: true, freeMinutes: 12, haltMinutes: 4, pileCount: 2, jamCount: 1, openEventsCount: 1, responseDelaysMs: [2 * MIN, 6 * MIN] },
      interventions: {
        byMethod: { steer: 3, request: 2, card: 5 },
        reviewedCount: 7, // 7/10 = 0.70 < 0.80
        adoptedCount: 8,
        interruptedGoodDirectionCount: 1, // >= 1
      },
      decisions: {
        total: 5,
        overriddenWithin24h: 2, // 2/5 = 0.40 > 0.20
        byTargetKind: { 'ticket-answer': 3, 'router-receipt': 2 },
      },
      claimAccuracy: { checkedCount: 6, falseCompletionCount: 1 }, // >= 1
      selfBalance: {
        observerSession: 'session-obs',
        lessons: { right: 3, wrong: 1 },
        recentTexts: ['clean report without negations ' + 'a'.repeat(90)],
      },
    }))

    expect(report.thresholds).toEqual(DEFAULT_SCORECARD_THRESHOLDS)
    expect(report.results).toEqual({ status: 'ok', readyCount: 3, minutesSinceLastReady: 15 })
    expect(report.ownerBurden).toEqual({ status: 'ok', ownerDecisionsCount: 2, waitingCardsCount: 1, meanHandleMinutes: 10 })
    expect(report.teamFlow).toEqual({ status: 'ok', freeMinutes: 12, haltMinutes: 4, meanResponseDelayMinutes: 4, responseSamples: 2, pileCount: 2, jamCount: 1, openEventsCount: 1 })
    expect(report.interventions).toMatchObject({ status: 'ok', totalMoves: 10, reviewedCount: 7, reviewedRatio: 0.7, adoptedCount: 8, adoptionRate: 0.8, interruptedGoodDirectionCount: 1 })
    expect(report.decisions).toEqual({ status: 'ok', total: 5, overriddenWithin24h: 2, overrideRate: 0.4, repeatedTargetKinds: { 'ticket-answer': 3, 'router-receipt': 2 }, repeatedCount: 3 })
    expect(report.claimAccuracy).toEqual({ status: 'ok', checkedCount: 6, falseCompletionCount: 1 })
    expect(report.selfBalance.lessons).toEqual({ status: 'ok', source: 'dsh-prompt-templates', right: 3, wrong: 1, imbalanced: false })
    expect(report.selfBalance.negationPer100).toMatchObject({ sufficient: true, exceeded: false, hits: 0 })

    expect(report.selfCheck.ok).toBe(false)
    expect(report.selfCheck.breaches.map(b => b.metric)).toEqual([
      'reviewedRatio',
      'overrideRate',
      'falseCompletions',
      'interruptedGoodDirection',
    ])
  })

  it('passes boundary values cleanly (reviewedRatio=0.8, overrideRate=0.2, falseCompletions=0, interrupted=0)', () => {
    const ok = evaluateScorecard(baseInput({
      interventions: { byMethod: { request: 5 }, reviewedCount: 4, interruptedGoodDirectionCount: 0 },
      decisions: { total: 5, overriddenWithin24h: 1, byTargetKind: { 'ticket-answer': 5 } },
      claimAccuracy: { checkedCount: 5, falseCompletionCount: 0 },
    }))
    expect(ok.selfCheck).toEqual({ ok: true, breaches: [], skippedForLowSample: [] })
  })
})

describe('SELF event decision core & runner flow telemetry', () => {
  const selfOnly: EventConfig = { ...DEFAULT_EVENT_CONFIG, on: ['SELF'] }
  const baselined: EngineState = { v: 1, baselined: true, conditions: {}, cards: {} }
  const seat: SeatSnapshot = { session: 'session-m1', role: 'member', loaded: true, idle: false, openTickets: 1, queued: 0 }
  const snap = (nowMs: number, breaches: string[], summary = ''): TeamSnapshot => ({
    nowMs,
    seats: [seat],
    lastActivityMs: nowMs,
    cards: [],
    self: { breaches, summary },
  })

  it('registers SELF with no recovery event, edge-triggers once, clears silently when healthy, and re-arms for a new breach', () => {
    expect(ASSISTANT_EVENT_CODES).toContain('SELF')
    const s1 = stepAssistantEvents(baselined, snap(T0, ['overrideRate'], '24h owner override rate 40% > 20%'), selfOnly)
    expect(s1.events).toHaveLength(1)
    expect(s1.events[0]).toMatchObject({ code: 'SELF', detail: { breaches: 'overrideRate', count: 1, summary: '24h owner override rate 40% > 20%' } })
    expect(eventLine(s1.events[0]!)).toContain('self-scorecard below threshold (overrideRate)')

    // Still breached -> silent
    const s2 = stepAssistantEvents(s1.state, snap(T0 + MIN, ['overrideRate'], 'still breached'), selfOnly)
    expect(s2.events).toEqual([])

    // Breaches resolved -> drops silently with NO BACK/MOVE recovery event!
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 2 * MIN, []), selfOnly)
    expect(s3.events).toEqual([])
    expect(s3.state.conditions).toEqual({})

    // New breach later -> fires SELF again cleanly
    const s4 = stepAssistantEvents(s3.state, snap(T0 + 3 * MIN, ['falseCompletions'], '1 verified false completion claim(s)'), selfOnly)
    expect(s4.events.map(e => e.code)).toEqual(['SELF'])
  })

  it('adopts an existing SELF breach on !baselined startup and announces carriedOver after cooldownMin', () => {
    const s1 = stepAssistantEvents(FRESH_STATE, snap(T0, ['falseCompletions'], '1 false'), { ...selfOnly, cooldownMin: 60 })
    expect(s1.events).toEqual([])
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 60 * MIN, ['falseCompletions'], '1 false'), { ...selfOnly, cooldownMin: 60 })
    expect(s2.events).toHaveLength(1)
    expect(s2.events[0]).toMatchObject({ code: 'SELF', detail: { carriedOver: true, breaches: 'falseCompletions' } })
  })

  it('tracks flow telemetry (freeMinutes, haltMinutes, pileCount, responseDelaysMs) in AssistantEventRunner across restarts', () => {
    let persisted: unknown
    const nowRef = { ms: T0 }
    const delivered: string[] = []
    const rule = parseAssistantEvents({ enabled: true, on: ['FREE', 'HALT', 'PILE'], freeMin: 1, haltMin: 1, pile: 3 })
    if (typeof rule !== 'object' || rule === undefined) throw new Error('bad rule')

    const makeRunner = (queued: number) => new AssistantEventRunner({
      rule: () => rule,
      observers: () => ['session-obs'],
      snapshot: () => ({
        nowMs: nowRef.ms,
        seats: [{ session: 'session-m1', role: 'member', loaded: true, idle: true, openTickets: 0, queued }],
        lastActivityMs: nowRef.ms,
        cards: [],
      }),
      deliver: (_s, text) => { delivered.push(text); return true },
      kept: { read: () => persisted, write: data => { persisted = data }, clear: () => { persisted = undefined } },
      escalate: () => true,
      now: () => iso(nowRef.ms),
      logger: { info: () => undefined, warn: () => undefined },
    })

    // Beat 1 (baseline): free + halt idle, queued=0 -> records 1 freeMinute, 1 haltMinute
    const r1 = makeRunner(0)
    r1.tick()
    expect(r1.flowMetrics()).toMatchObject({ available: true, freeMinutes: 1, haltMinutes: 1, pileCount: 0 })

    // Beat 2 (+2m): queued=3 -> PILE fires!
    nowRef.ms = T0 + 2 * MIN
    const r2 = makeRunner(3)
    r2.tick()
    expect(delivered.some(t => t.includes('PILE'))).toBe(true)
    const token = delivered.at(-1)!.match(/\[助理事件 [0-9a-f]{8}\]/)![0]

    // Settle 3 minutes later -> records response delay (3m) and survives a fresh runner restart!
    nowRef.ms = T0 + 5 * MIN
    expect(r2.settle('session-obs', `Handled ${token}`)).toBe(1)

    const r3 = makeRunner(0)
    expect(r3.flowMetrics()).toMatchObject({
      available: true,
      pileCount: 1,
      responseDelaysMs: [3 * MIN],
    })
  })
})

describe('a2a_ticket_read { kind: "scorecard" } & SELF on SuperagentHost', () => {
  const router = 'session-router', worker = 'session-member', observer = 'session-observer', assistant = 'session-assistant'

  function bootHost(opts: {
    nowRef: { ms: number }
    cards?: object[]
    tickets?: object[]
    signals?: () => { reviewedCount?: number; adoptedCount?: number; interruptedGoodDirectionCount?: number; checkedCount?: number; falseCompletionCount?: number } | undefined
    observerLessons?: { right: number; wrong: number }
  }) {
    const home = mkdtempSync(join(tmpdir(), 'assistant-scorecard-'))
    mkdirSync(join(home, 'superagent'), { recursive: true })
    if (opts.tickets !== undefined) {
      writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({
        v: 1, triggers: [], dispositions: [], threads: [], tickets: opts.tickets, decisions: [], outbox: [],
      }))
    }
    if (opts.cards !== undefined) {
      writeFileSync(join(home, 'superagent', 'decisions.json'), JSON.stringify(opts.cards))
    }
    const delivered: Array<{ session: string; text: string }> = []
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : id === assistant ? 'personal-assistant' : 'superagent-member'
    const h = new SuperagentHost({
      home,
      canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer, assistant], remote: [] } : undefined,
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
      ...(opts.observerLessons !== undefined ? { seatNotes: (id: string) => id === observer ? { lessons: opts.observerLessons } : {} } : {}),
      ...(opts.signals !== undefined ? { scorecardSignals: opts.signals } : {}),
    } as never)
    const save = (settings: object) => h.saveSettings({ canvas: 'team', router, ...settings }, () => true, presetOf)
    return { h, delivered, save }
  }

  async function withReadTool<T>(h: SuperagentHost, use: (read: (who: string, args: object) => Promise<{ isError?: boolean; value: unknown }>) => Promise<T>): Promise<T> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin({ inject: ['tools'], apply: scoped => { registerSuperagentTools(scoped, () => h) } })
    const read = (who: string, args: object) => ctx.tools.execute({
      callId: 'c' as never,
      name: 'a2a_ticket_read',
      arguments: args,
      agent: { id: who } as never,
      signal: new AbortController().signal,
    }) as Promise<{ isError?: boolean; value: unknown }>
    return await use(read)
  }

  it('serves kind=scorecard to observer only, derives real owner/decision/result layers, marks missing plugins unavailable, and fires SELF only when assistantEvents is enabled', async () => {
    const nowRef = { ms: T0 + 60 * MIN }
    const makeObsCard = (n: number, overridden: boolean) => {
      const generation = `gen-${String(n)}`
      const target = { kind: 'router-receipt', session: router }
      return {
        id: `card-obs-${String(n)}`,
        source: 'router',
        by: router,
        level: 'P2',
        question: `Q${String(n)}`,
        options: ['yes', 'no'],
        recommended: 'yes',
        at: iso(T0),
        observerBinding: { generation, createdAt: iso(T0), proposer: router, target },
        observerDecision: {
          id: `observer-${generation}`,
          teamId: 'team-id',
          cardId: `card-obs-${String(n)}`,
          generation,
          human: false,
          session: observer,
          name: observer,
          at: iso(T0 + 5 * MIN),
          option: 0,
          reason: 'looks good',
          level: 'P2',
          target,
          state: 'applied',
          ...(overridden ? { correction: { at: iso(T0 + 20 * MIN), option: 1, reason: 'owner reversed' } } : {}),
        },
        decided: { at: iso(T0 + 5 * MIN), text: 'yes', by: 'observer', option: 0 },
      }
    }
    const ownerCard = {
      id: 'card-owner-1',
      source: 'health',
      by: 'host',
      level: 'P1',
      question: 'Approve?',
      options: ['ok'],
      recommended: 'ok',
      at: iso(T0),
      decided: { at: iso(T0 + 10 * MIN), text: 'ok', option: 0 },
    }
    const ticket = {
      id: 't-1',
      title: 'T1',
      channels: [],
      origin: { triggerId: 'wb-11111111-1111-1111-1111-111111111111', triggerIds: [] },
      assignments: [{ id: 'a-1', state: 'ended', createdAt: iso(T0), report: { state: 'ready', summary: 'SECRET-SUMMARY', at: iso(T0 + 50 * MIN) } }],
      inputs: [{ id: 'n-1', kind: 'note', by: observer, text: 'SECRET-OBSERVER-NOTE', at: iso(T0 + 52 * MIN) }],
      undelivered: [],
      createdAt: iso(T0),
      updatedAt: iso(T0 + 52 * MIN),
    }

    // 5 observer decisions with 2 overridden within 24h -> overrideRate = 0.40 > 0.20!
    const cards = [ownerCard, makeObsCard(1, true), makeObsCard(2, true), makeObsCard(3, false), makeObsCard(4, false), makeObsCard(5, false)]
    let falseCompletions = 0
    const { h, delivered, save } = bootHost({
      nowRef,
      cards,
      tickets: [ticket],
      signals: () => ({ checkedCount: 3, falseCompletionCount: falseCompletions }),
    })
    try {
      expect(save({})).toMatchObject({ ok: true })

      await withReadTool(h, async read => {
        expect((await read(worker, { kind: 'scorecard' })).value).toMatchObject({ ok: false, code: 'not-observer' })
        expect((await read(router, { kind: 'scorecard' })).value).toMatchObject({ ok: false, code: 'not-member' })
        expect((await read(assistant, { kind: 'scorecard' })).value).toMatchObject({ ok: false })

        const sc = (await read(observer, { kind: 'scorecard' })).value as Record<string, unknown>
        expect(sc).toMatchObject({
          ok: true,
          results: { status: 'ok', readyCount: 1, minutesSinceLastReady: 10 },
          ownerBurden: { status: 'ok', ownerDecisionsCount: 1, waitingCardsCount: 0, meanHandleMinutes: 10 },
          decisions: { status: 'ok', total: 5, overriddenWithin24h: 2, overrideRate: 0.4, repeatedCount: 4 },
          claimAccuracy: { status: 'ok', checkedCount: 3, falseCompletionCount: 0 },
          selfBalance: { observerSession: observer, lessons: { status: 'unavailable' } },
          selfCheck: { ok: false, breaches: [{ metric: 'overrideRate' }] },
        })
        // Never leaks raw ticket/note text
        expect(JSON.stringify(sc)).not.toContain('SECRET-SUMMARY')
        expect(JSON.stringify(sc)).not.toContain('SECRET-OBSERVER-NOTE')
      })

      // Default off: ticking fires nothing while assistantEvents is off
      h.assistantEventsTick()
      expect(delivered).toEqual([])

      // Turn assistantEvents on (SELF only): first beat adopts already-breached overrideRate; after cooldownMin announces carriedOver
      expect(save({ assistantEvents: { enabled: true, on: ['SELF'], cooldownMin: 60 } })).toMatchObject({ ok: true })
      h.assistantEventsTick()
      expect(delivered).toEqual([])

      nowRef.ms = T0 + 120 * MIN
      falseCompletions = 1
      h.assistantEventsTick()
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.session).toBe(observer)
      expect(delivered[0]!.text).toContain('SELF')
      expect(delivered[0]!.text).toContain('overrideRate')
      expect(delivered[0]!.text).toContain('falseCompletions')
    } finally { await h.stop() }
  })
})
