// @vitest-environment node
/**
 * #931 R3d (design docs/design/931-team-assistant-remaining-design.md §2.3 A, B & D):
 * G8 team balance core — frozen `DEFAULT_NEGATION_TERMS_V1` + custom lexicon injection, `lessons` unavailable honesty,
 * `minSampleChars = 100` suppression, `BALANCE` / `BACK` event transitions, and end-to-end `a2a_ticket_read { kind: "balance" }`
 * + `SuperagentHost` integration.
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
  countNonWhitespaceChars,
  DEFAULT_BALANCE_MAX_NEGATION_PER_100,
  DEFAULT_BALANCE_MIN_SAMPLE_CHARS,
  DEFAULT_BALANCE_RECENT_REPORTS,
  DEFAULT_LESSONS_UNAVAILABLE_REASON,
  DEFAULT_NEGATION_TERMS_V1,
  evaluateLessonBalance,
  evaluateSeatBalance,
  evaluateTeamBalance,
  measureNegationPer100,
  type NegationTermsSpec,
} from '../../src/superagent/host/assistant-balance.ts'
import {
  ASSISTANT_EVENT_CODES,
  DEFAULT_EVENT_CONFIG,
  FRESH_STATE,
  parseEngineState,
  stepAssistantEvents,
  type BalanceSeatSnapshot,
  type EngineState,
  type EventConfig,
  type SeatSnapshot,
  type TeamSnapshot,
} from '../../src/superagent/host/assistant-events.ts'
import { eventLine } from '../../src/superagent/host/assistant-events-runner.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { registerSuperagentTools } from '../../src/superagent/host/tools.ts'

const T0 = Date.parse('2026-12-15T00:00:00.000Z')
const MIN = 60_000
const iso = (ms: number): string => new Date(ms).toISOString()

describe('G8 negation lexicon & measureNegationPer100', () => {
  it('exports a frozen versioned DEFAULT_NEGATION_TERMS_V1 with all 16 Chinese terms and 10 English terms', () => {
    expect(Object.isFrozen(DEFAULT_NEGATION_TERMS_V1)).toBe(true)
    expect(Object.isFrozen(DEFAULT_NEGATION_TERMS_V1.zh)).toBe(true)
    expect(Object.isFrozen(DEFAULT_NEGATION_TERMS_V1.en)).toBe(true)
    expect(DEFAULT_NEGATION_TERMS_V1.version).toBe('v1')
    expect(DEFAULT_NEGATION_TERMS_V1.zh).toEqual([
      '不要', '不能', '禁止', '严禁', '别', '勿', '不行', '不可',
      '错误', '不对', '失败', '拒绝', '漏了', '遗漏', '违背', '违反',
    ])
    expect(DEFAULT_NEGATION_TERMS_V1.en).toEqual([
      "don't", 'do not', 'never', 'cannot', "can't", 'must not',
      'wrong', 'failed', 'forbidden', 'missing',
    ])
  })

  it('counts non-overlapping Chinese and case-insensitive word-boundary English hits accurately', () => {
    // 4 zh hits (不要, 严禁, 失败, 遗漏) + 4 en hits (Don't, DO NOT, never, failed) = 8 hits; "unfailed" / "nevermore" must NOT match!
    const text = "不要这样，严禁跳过检查，失败并遗漏了细节。Don't retry; DO NOT skip; never ignore failed checks; unfailed nevermore x".padEnd(200, 'a')
    const out = measureNegationPer100([text])
    expect(out.hits).toBe(8)
    expect(out.sampleChars).toBe(countNonWhitespaceChars(text))
    expect(out.sufficient).toBe(true)
    expect(out.density).toBe(Number(((8 * 100) / out.sampleChars).toFixed(4)))
    expect(out.exceeded).toBe(true)
  })

  it('NEVER triggers exceeded when sampleChars < 100 (even with extreme negation density)', () => {
    const shortText = '不要不能禁止严禁错误失败拒绝遗漏'.repeat(3) // 48 non-whitespace chars, 24 hits -> density 50.0, but < 100 chars!
    expect(countNonWhitespaceChars(shortText)).toBe(48)
    const out = measureNegationPer100([shortText])
    expect(out.hits).toBe(24)
    expect(out.sampleChars).toBe(48)
    expect(out.minSampleChars).toBe(DEFAULT_BALANCE_MIN_SAMPLE_CHARS)
    expect(out.sufficient).toBe(false)
    expect(out.exceeded).toBe(false)

    // Exactly 99 non-whitespace chars -> still insufficient
    const n99 = '失败失败失败' + 'a'.repeat(93)
    expect(countNonWhitespaceChars(n99)).toBe(99)
    expect(measureNegationPer100([n99])).toMatchObject({ sampleChars: 99, sufficient: false, exceeded: false })

    // Exactly 100 non-whitespace chars with 2 hits -> density = 2.0 (not strictly > 2.0 -> not exceeded)
    const n100At2 = '失败失败' + 'a'.repeat(96)
    expect(countNonWhitespaceChars(n100At2)).toBe(100)
    expect(measureNegationPer100([n100At2])).toMatchObject({ sampleChars: 100, hits: 2, density: 2, sufficient: true, exceeded: false })

    // Exactly 100 non-whitespace chars with 3 hits -> density = 3.0 > 2.0 -> exceeded!
    const n100At3 = '失败失败失败' + 'a'.repeat(94)
    expect(countNonWhitespaceChars(n100At3)).toBe(100)
    expect(measureNegationPer100([n100At3])).toMatchObject({ sampleChars: 100, hits: 3, density: 3, sufficient: true, exceeded: true })
  })

  it('samples at most recent N reports (default 5) and supports injecting custom lexicons deterministically', () => {
    const reports = [
      'clean report one ' + 'x'.repeat(25),
      'clean report two ' + 'x'.repeat(25),
      'clean report three ' + 'x'.repeat(25),
      'clean report four ' + 'x'.repeat(25),
      'clean report five ' + 'x'.repeat(25),
      '失败失败失败失败失败失败失败', // 6th report must be ignored when recentReports=5!
    ]
    const out = measureNegationPer100(reports)
    expect(out.reportsSampled).toBe(DEFAULT_BALANCE_RECENT_REPORTS)
    expect(out.hits).toBe(0)
    expect(out.exceeded).toBe(false)

    const custom: NegationTermsSpec = { version: 'test-custom', zh: ['告警词'], en: ['badword'] }
    const text = '告警词 告警词 badword BADWORD ' + 'a'.repeat(90)
    const res = measureNegationPer100([text], { terms: custom, maxNegationPer100: DEFAULT_BALANCE_MAX_NEGATION_PER_100 })
    expect(res.lexiconVersion).toBe('test-custom')
    expect(res.hits).toBe(4)
    expect(res.exceeded).toBe(true)
  })
})

describe('G8 lesson balance & seat balance evaluation', () => {
  it('returns explicit unavailable when plugin is absent or counts malformed — NEVER fabricates 0/0', () => {
    expect(evaluateLessonBalance(undefined)).toEqual({ status: 'unavailable', reason: DEFAULT_LESSONS_UNAVAILABLE_REASON })
    expect(evaluateLessonBalance(undefined, 'plugin not installed')).toEqual({ status: 'unavailable', reason: 'plugin not installed' })
    expect(evaluateLessonBalance({ right: -1, wrong: 0 })).toMatchObject({ status: 'unavailable' })
    expect(evaluateLessonBalance({ right: Number.NaN, wrong: 1 })).toMatchObject({ status: 'unavailable' })
  })

  it('flags wrong > right or (total > 0 && right === 0), while treating 0/0 as balanced', () => {
    expect(evaluateLessonBalance({ right: 0, wrong: 0 })).toEqual({ status: 'ok', source: 'dsh-prompt-templates', right: 0, wrong: 0, imbalanced: false })
    expect(evaluateLessonBalance({ right: 2, wrong: 2 })).toMatchObject({ status: 'ok', imbalanced: false })
    expect(evaluateLessonBalance({ right: 3, wrong: 1 })).toMatchObject({ status: 'ok', imbalanced: false })
    expect(evaluateLessonBalance({ right: 1, wrong: 2 })).toMatchObject({ status: 'ok', imbalanced: true })
    expect(evaluateLessonBalance({ right: 0, wrong: 1 })).toMatchObject({ status: 'ok', imbalanced: true })
  })

  it('marks seats with unavailable lessons and insufficient report chars as insufficient-data (never imbalanced)', () => {
    const out = evaluateSeatBalance({ session: 's1', role: 'member', recentReports: ['short 失败'] })
    expect(out.lessons).toEqual({ status: 'unavailable', reason: DEFAULT_LESSONS_UNAVAILABLE_REASON })
    expect(out.negationPer100.sufficient).toBe(false)
    expect(out.status).toBe('insufficient-data')
    expect(out.reasons).toEqual([])

    const team = evaluateTeamBalance([
      { session: 's1', role: 'member', lessons: { right: 1, wrong: 3 }, recentReports: [] },
      { session: 'obs', role: 'observer', lessons: { right: 2, wrong: 1 }, recentReports: ['失败失败失败' + 'a'.repeat(94)] },
    ])
    expect(team.seats[0]).toMatchObject({ session: 's1', status: 'imbalanced', reasons: ['lessons'] })
    expect(team.seats[1]).toMatchObject({ session: 'obs', status: 'imbalanced', reasons: ['negation'] })
  })
})

describe('BALANCE event decision core & BACK recovery', () => {
  const balanceOnly: EventConfig = { ...DEFAULT_EVENT_CONFIG, on: ['BALANCE'] }
  const baselined: EngineState = { v: 1, baselined: true, conditions: {}, cards: {} }
  const seat: SeatSnapshot = { session: 'session-m1', role: 'member', loaded: true, idle: false, openTickets: 1, queued: 0 }
  const snap = (nowMs: number, balance: readonly BalanceSeatSnapshot[]): TeamSnapshot => ({
    nowMs,
    seats: [seat],
    lastActivityMs: nowMs,
    cards: [],
    balance,
  })

  it('is registered in ASSISTANT_EVENT_CODES, fires edge-triggered on lessons or negation imbalance, and recovers once with BACK', () => {
    expect(ASSISTANT_EVENT_CODES).toContain('BALANCE')
    // Unavailable + insufficient -> silent
    const s0 = stepAssistantEvents(baselined, snap(T0, [{
      session: 'session-m1', lessonsStatus: 'unavailable', lessonsImbalanced: false, negationSufficient: false, negationExceeded: false, negationPer100: 50, sampleChars: 20,
    }]), balanceOnly)
    expect(s0.events).toEqual([])

    // Lessons become imbalanced -> BALANCE fires once
    const badRow: BalanceSeatSnapshot = {
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: true, right: 1, wrong: 3, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 0,
    }
    const s1 = stepAssistantEvents(s0.state, snap(T0 + MIN, [badRow]), balanceOnly)
    expect(s1.events).toHaveLength(1)
    expect(s1.events[0]).toMatchObject({ code: 'BALANCE', subject: 'session-m1', detail: { lessonsImbalanced: true, right: 1, wrong: 3 } })
    expect(eventLine(s1.events[0]!)).toContain('lessons imbalanced (right=1, wrong=3)')

    // Still imbalanced -> quiet
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 2 * MIN, [badRow]), balanceOnly)
    expect(s2.events).toEqual([])

    // Plugin disappears while negation sample is still insufficient -> NO fake BACK recovery!
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 3 * MIN, [{
      session: 'session-m1', lessonsStatus: 'unavailable', lessonsImbalanced: false, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 0,
    }]), balanceOnly)
    expect(s3.events).toEqual([])

    // Plugin back and lessons balanced (right=4, wrong=3) -> genuine BACK recovery fires once
    const s4 = stepAssistantEvents(s3.state, snap(T0 + 4 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 3, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 0,
    }]), balanceOnly)
    expect(s4.events).toEqual([{ code: 'BACK', of: 'BALANCE', subject: 'session-m1', detail: {} }])

    // Staying balanced on the following beat -> quiet (BACK fires once only)
    const s5 = stepAssistantEvents(s4.state, snap(T0 + 5 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 3, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 0,
    }]), balanceOnly)
    expect(s5.events).toEqual([])
  })

  it('does not emit BACK when lessons triggered BALANCE, then lessons become unavailable while negation reports are normal', () => {
    const s1 = stepAssistantEvents(baselined, snap(T0, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: true, right: 1, wrong: 3, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 150,
    }]), balanceOnly)
    expect(s1.events).toHaveLength(1)
    expect(s1.events[0]).toMatchObject({ code: 'BALANCE', subject: 'session-m1', detail: { lessonsImbalanced: true, negationExceeded: false } })
    expect(s1.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['lessons'])

    // Lessons plugin disappears while reports still have >= 100 chars and normal negation density -> MUST NOT emit BACK
    const s2 = stepAssistantEvents(s1.state, snap(T0 + MIN, [{
      session: 'session-m1', lessonsStatus: 'unavailable', lessonsImbalanced: false, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 150,
    }]), balanceOnly)
    expect(s2.events).toEqual([])
    expect(s2.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['lessons'])

    // Lessons return balanced -> genuine BACK fires once
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 2 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 3, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 150,
    }]), balanceOnly)
    expect(s3.events).toEqual([{ code: 'BACK', of: 'BALANCE', subject: 'session-m1', detail: {} }])

    const s4 = stepAssistantEvents(s3.state, snap(T0 + 3 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 3, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 150,
    }]), balanceOnly)
    expect(s4.events).toEqual([])
  })

  it('does not emit BACK when negation triggered BALANCE, then report sample drops below 100 chars while lessons are normal', () => {
    const s1 = stepAssistantEvents(baselined, snap(T0, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 1, negationSufficient: true, negationExceeded: true, negationPer100: 3.5, sampleChars: 120,
    }]), balanceOnly)
    expect(s1.events).toHaveLength(1)
    expect(s1.events[0]).toMatchObject({ code: 'BALANCE', subject: 'session-m1', detail: { lessonsImbalanced: false, negationExceeded: true } })
    expect(s1.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['negation'])

    // Report sample drops below 100 chars while lessons are ok & balanced -> MUST NOT emit BACK
    const s2 = stepAssistantEvents(s1.state, snap(T0 + MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 1, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 40,
    }]), balanceOnly)
    expect(s2.events).toEqual([])
    expect(s2.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['negation'])

    // Report sample recovers with normal density -> genuine BACK fires once
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 2 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 1, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 140,
    }]), balanceOnly)
    expect(s3.events).toEqual([{ code: 'BACK', of: 'BALANCE', subject: 'session-m1', detail: {} }])

    const s4 = stepAssistantEvents(s3.state, snap(T0 + 3 * MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 1, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 140,
    }]), balanceOnly)
    expect(s4.events).toEqual([])
  })

  it('tracks both triggering dimensions across state persistence and waits until every triggered dimension has recovery evidence', () => {
    const s1 = stepAssistantEvents(baselined, snap(T0, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: true, right: 1, wrong: 3, negationSufficient: true, negationExceeded: true, negationPer100: 4.0, sampleChars: 120,
    }]), balanceOnly)
    expect(s1.events).toHaveLength(1)
    expect(s1.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['lessons', 'negation'])

    // State round-trips through parseEngineState, and malformed balanceDims resets to FRESH_STATE
    const roundTripped = parseEngineState(JSON.parse(JSON.stringify(s1.state)))
    expect(roundTripped).toEqual(s1.state)
    expect(parseEngineState({ v: 1, baselined: true, conditions: { 'BALANCE:session-m1': { since: T0, told: 'told', balanceDims: [] } }, cards: {} })).toEqual(FRESH_STATE)
    expect(parseEngineState({ v: 1, baselined: true, conditions: { 'BALANCE:session-m1': { since: T0, told: 'told', balanceDims: ['bogus'] } }, cards: {} })).toEqual(FRESH_STATE)

    // Lessons recover while negation sample drops below 100 -> still waiting on negation, no BACK
    const s2 = stepAssistantEvents(roundTripped, snap(T0 + MIN, [{
      session: 'session-m1', lessonsStatus: 'ok', lessonsImbalanced: false, right: 4, wrong: 3, negationSufficient: false, negationExceeded: false, negationPer100: 0, sampleChars: 30,
    }]), balanceOnly)
    expect(s2.events).toEqual([])
    expect(s2.state.conditions['BALANCE:session-m1']?.balanceDims).toEqual(['negation'])

    // Negation recovers with evidence (even if lessons plugin is unavailable now, since lessons already recovered) -> BACK fires once
    const s3 = stepAssistantEvents(s2.state, snap(T0 + 2 * MIN, [{
      session: 'session-m1', lessonsStatus: 'unavailable', lessonsImbalanced: false, negationSufficient: true, negationExceeded: false, negationPer100: 0.5, sampleChars: 150,
    }]), balanceOnly)
    expect(s3.events).toEqual([{ code: 'BACK', of: 'BALANCE', subject: 'session-m1', detail: {} }])
  })

  it('adopts an already-imbalanced seat on first beat (!baselined) and announces carriedOver after cooldownMin', () => {
    const badRow: BalanceSeatSnapshot = {
      session: 'session-obs', lessonsStatus: 'unavailable', lessonsImbalanced: false, negationSufficient: true, negationExceeded: true, negationPer100: 4.5, sampleChars: 120,
    }
    const s1 = stepAssistantEvents(FRESH_STATE, snap(T0, [badRow]), { ...balanceOnly, cooldownMin: 60 })
    expect(s1.events).toEqual([])
    const s2 = stepAssistantEvents(s1.state, snap(T0 + 60 * MIN, [badRow]), { ...balanceOnly, cooldownMin: 60 })
    expect(s2.events).toHaveLength(1)
    expect(s2.events[0]).toMatchObject({ code: 'BALANCE', subject: 'session-obs', detail: { carriedOver: true, negationExceeded: true, negationPer100: 4.5 } })
    expect(eventLine(s2.events[0]!)).toContain('negation density 4.5/100 chars')
  })
})

describe('a2a_ticket_read { kind: "balance" } & BALANCE on SuperagentHost', () => {
  const router = 'session-router', worker = 'session-member', observer = 'session-observer', assistant = 'session-assistant'
  const remoteRef = 'peer/11111111@22222222'

  function bootHost(opts: {
    nowRef: { ms: number }
    tickets?: object[]
    lessonsBySeat?: Record<string, { right: number; wrong: number } | undefined>
  }) {
    const home = mkdtempSync(join(tmpdir(), 'assistant-balance-'))
    if (opts.tickets !== undefined) {
      mkdirSync(join(home, 'superagent'), { recursive: true })
      writeFileSync(join(home, 'superagent', 'state.json'), JSON.stringify({
        v: 1, triggers: [], dispositions: [], threads: [], tickets: opts.tickets, decisions: [], outbox: [],
      }))
    }
    const delivered: Array<{ session: string; text: string }> = []
    const presetOf = (id: string) => id === observer ? 'superagent-observer' : id === router ? 'superagent-router' : id === assistant ? 'personal-assistant' : 'superagent-member'
    const h = new SuperagentHost({
      home,
      canvasTeam: (name: string) => name === 'team' ? { local: [router, worker, observer, assistant], remote: [{ ref: remoteRef, key: 'k'.repeat(32), url: 'https://peer.example/a2a' }] } : undefined,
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
      ...(opts.lessonsBySeat !== undefined ? { seatNotes: (id: string) => { const l = opts.lessonsBySeat![id]; return l !== undefined ? { lessons: l } : {} } } : {}),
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

  it('serves kind=balance to observer only, covers local router/member/observer (excluding personal-assistant & remote), marks unavailable when plugin absent, and never leaks raw report text', async () => {
    const nowRef = { ms: T0 }
    const secretSummary = 'SECRET-RAW-REPORT 失败失败失败 ' + 'a'.repeat(94)
    const ticket = {
      id: 't-1',
      title: 'T1',
      channels: [],
      origin: { triggerId: 'wb-11111111-1111-1111-1111-111111111111', triggerIds: [] },
      assignments: [{ id: 'a-1', state: 'ended', createdAt: iso(T0), report: { state: 'failed', summary: secretSummary, at: iso(T0) } }],
      inputs: [],
      undelivered: [],
      createdAt: iso(T0),
      updatedAt: iso(T0),
    }
    const { h, delivered, save } = bootHost({ nowRef, tickets: [ticket] })
    try {
      expect(save({})).toMatchObject({ ok: true })
      h.executor.setMember('t-1', worker)

      await withReadTool(h, async read => {
        // Non-observer callers are refused (member -> not-observer; router -> not-member; personal-assistant -> not-observer)
        expect((await read(worker, { kind: 'balance' })).value).toMatchObject({ ok: false, code: 'not-observer' })
        expect((await read(router, { kind: 'balance' })).value).toMatchObject({ ok: false, code: 'not-member' })
        expect((await read(assistant, { kind: 'balance' })).value).toMatchObject({ ok: false })

        // Observer reads kind=balance cleanly
        const out = (await read(observer, { kind: 'balance' })).value as { ok: boolean; seats: Array<{ session: string; role: string; lessons: Record<string, unknown>; negationPer100: Record<string, unknown>; status: string; reasons: string[] }> }
        expect(out.ok).toBe(true)
        const ids = out.seats.map(s => s.session)
        expect(ids).toEqual(expect.arrayContaining([router, worker, observer]))
        expect(ids).not.toContain(assistant)
        expect(ids).not.toContain(remoteRef)
        // Raw report text is NEVER returned
        expect(JSON.stringify(out)).not.toContain('SECRET-RAW-REPORT')

        const workerRow = out.seats.find(s => s.session === worker)!
        expect(workerRow.lessons).toEqual({ status: 'unavailable', reason: DEFAULT_LESSONS_UNAVAILABLE_REASON })
        expect(workerRow.negationPer100).toMatchObject({ sufficient: true, exceeded: true, hits: 3 })
        expect(workerRow.status).toBe('imbalanced')
        expect(workerRow.reasons).toEqual(['negation'])

        const obsRow = out.seats.find(s => s.session === observer)!
        expect(obsRow.lessons).toEqual({ status: 'unavailable', reason: DEFAULT_LESSONS_UNAVAILABLE_REASON })
        expect(obsRow.status).toBe('insufficient-data')
      })

      // assistantEvents is OFF by default -> ticking fires nothing
      h.assistantEventsTick()
      expect(delivered).toEqual([])
    } finally { await h.stop() }
  })

  it('fires BALANCE and BACK on SuperagentHost when assistantEvents is enabled and lessons cross the threshold, and settles via token', async () => {
    const nowRef = { ms: T0 }
    const lessonsBySeat: Record<string, { right: number; wrong: number } | undefined> = {
      [router]: { right: 2, wrong: 1 },
      [worker]: { right: 2, wrong: 1 },
      [observer]: { right: 2, wrong: 1 },
    }
    const { h, delivered, save } = bootHost({ nowRef, lessonsBySeat })
    try {
      expect(save({ assistantEvents: { enabled: true, on: ['BALANCE'] } })).toMatchObject({ ok: true })
      // First beat baselines cleanly (all balanced)
      h.assistantEventsTick()
      expect(delivered).toEqual([])

      // Observer itself becomes imbalanced (wrong > right) -> BALANCE fires once!
      lessonsBySeat[observer] = { right: 1, wrong: 3 }
      nowRef.ms = T0 + MIN
      h.assistantEventsTick()
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.session).toBe(observer)
      expect(delivered[0]!.text).toContain(`BALANCE ${observer}`)
      expect(delivered[0]!.text).toContain('lessons imbalanced (right=1, wrong=3)')

      // Settle token
      const token = delivered[0]!.text.match(/\[助理事件 [0-9a-f]{8}\]/)?.[0]
      expect(token).toBeTruthy()
      h.assistantEventsSettle(observer, `Noted ${token!}`)

      // Observer balances lessons -> BACK fires once!
      lessonsBySeat[observer] = { right: 4, wrong: 3 }
      nowRef.ms = T0 + 2 * MIN
      h.assistantEventsTick()
      expect(delivered).toHaveLength(2)
      expect(delivered[1]!.text).toContain(`BACK ${observer}`)
    } finally { await h.stop() }
  })
})
