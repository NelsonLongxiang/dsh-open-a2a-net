// @vitest-environment node
/**
 * #1022: deduplicate unchanged `receipt-unsettled` health alerts across timer ticks and restarts.
 * Dedup key = (ticketId, outbound task id, alert code, content digest).
 * Duplicates are recorded without re-delivering to the observer/router queue or escalating to the owner,
 * while changed content/status, new tickets, or new outbound tasks are delivered normally and health() counts stay intact.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  HealthReminders,
  HEALTH_TICK_MS,
  HOLD_OTHER_MS,
  OBSERVER_SILENCE_MS,
  healthToken,
  problemKey,
  receiptUnsettledDedupKey,
  type HealthProblem,
  type ReceiptUnsettledDedupRow,
} from '../../src/superagent/host/health-reminders.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const T0 = Date.parse('2026-12-03T00:00:00Z')

const unsettled = (overrides: Partial<HealthProblem> = {}): HealthProblem => ({
  code: 'receipt-unsettled',
  ticketId: 'tk-ended-1',
  task: 'direct-out000001',
  title: '旧已结票',
  detail: '对外请求 task direct-out000001：none（settler-off-chain）',
  ...overrides,
})

describe('#1022: receipt-unsettled health alert deduplication', () => {
  it.each(['receipt-unsettled', 'ticket-quiet'])('the first %s notice matches the unhandled behavior beyond an hour', code => {
    const told: string[] = [], raised: string[] = [], duplicates: ReceiptUnsettledDedupRow[] = []
    const r = new HealthReminders(
      question => { raised.push(question); return 'owner-card' }, () => {}, () => [],
      () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (_id, text) => { told.push(text); return true } },
      { onDuplicate: row => duplicates.push(row) },
    )
    const p = unsettled({ code })
    r.tick([p], T0)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain(healthToken(problemKey(p)))
    // The observer does not act: include the exact one-hour boundary and the following look.
    for (let i = 1; i <= 5; i++) r.tick([p], T0 + i * HEALTH_TICK_MS)
    if (code === 'receipt-unsettled') {
      expect(told[0]).not.toContain('一小时内没有处理就直接交属主')
      expect(told[0]).toContain('相同告警后续仅记录')
      expect(told[0]).toContain('状态或内容变化后再通知')
      expect(raised).toEqual([])
      expect(duplicates).toHaveLength(5)
      const changed = unsettled({ detail: '对外请求 task direct-out000001：refused（not-payer）' })
      r.tick([changed], T0 + 6 * HEALTH_TICK_MS)
      expect(told).toHaveLength(2)
      expect(told[1]).toContain('refused（not-payer）')
      expect(told.filter(text => text.includes('none（settler-off-chain）'))).toHaveLength(1)
      expect(raised).toEqual([])
    } else {
      expect(told[0]).toContain('一小时内没有处理就直接交属主')
      expect(told[0]).not.toContain('相同告警后续仅记录')
      expect(raised).toHaveLength(1)
      expect(raised[0]).toContain('观察者一小时内没有处理')
      expect(duplicates).toEqual([])
    }
  })

  it('builds distinct dedup keys for ticket, outbound task, alert code, and content digest', () => {
    const base = unsettled()
    expect(receiptUnsettledDedupKey(base)).toBe(receiptUnsettledDedupKey(unsettled()))
    expect(receiptUnsettledDedupKey(base)).not.toBe(receiptUnsettledDedupKey(unsettled({ ticketId: 'tk-ended-2' })))
    expect(receiptUnsettledDedupKey(base)).not.toBe(receiptUnsettledDedupKey(unsettled({ task: 'direct-out000002' })))
    expect(receiptUnsettledDedupKey(base)).not.toBe(receiptUnsettledDedupKey(unsettled({ detail: '对外请求 task direct-out000001：refused（not-payer）' })))
    expect(problemKey(base)).not.toBe(problemKey(unsettled({ task: 'direct-out000002' })))
  })

  it('delivers once to observer and suppresses repeated ticks across 75m+ windows without escalating to owner', () => {
    const raised: Array<{ question: string; key: string }> = []
    const told: Array<[string, string]> = []
    const duplicates: ReceiptUnsettledDedupRow[] = []
    let next = 0
    const r = new HealthReminders(
      (question, key) => { raised.push({ question, key }); return `card-${String(++next)}` },
      () => {},
      () => [],
      () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (id, text) => { told.push([id, text]); return true } },
      { onDuplicate: row => { duplicates.push(row) } },
    )
    const p = unsettled()

    // Tick 0: first delivery to observer.
    r.tick([p], T0)
    expect(told).toHaveLength(1)
    expect(raised).toHaveLength(0)
    expect(duplicates).toHaveLength(0)

    // Even if observer files an action carrying the health token, subsequent ticks past HOLD_OTHER_MS (75m+) stay suppressed.
    r.observerActed('session-o', `已留痕 ${healthToken(problemKey(p))}`, T0 + 5 * 60_000)

    // Simulate 10 more 15-minute timer ticks (15m .. 150m, crossing both 60m silence & 75m hold-off).
    for (let i = 1; i <= 10; i++) {
      r.tick([p], T0 + i * HEALTH_TICK_MS)
    }
    expect(told).toHaveLength(1)
    expect(raised).toHaveLength(0)
    expect(duplicates).toHaveLength(10)
    expect(r.dedupRecords()).toHaveLength(1)
    expect(r.dedupRecords()[0]).toMatchObject({
      ticketId: 'tk-ended-1',
      task: 'direct-out000001',
      code: 'receipt-unsettled',
      duplicates: 10,
      firstDeliveredAt: T0,
      lastSeenAt: T0 + 10 * HEALTH_TICK_MS,
    })
  })

  it('without observer: raises one owner card and does not re-raise after decide across multiple timer ticks', () => {
    const cards: Array<{ id: string; reason: string; question: string }> = []
    const withdrawn: string[] = []
    const duplicates: ReceiptUnsettledDedupRow[] = []
    let next = 0
    const r = new HealthReminders(
      (question, key) => { const id = `card-${String(++next)}`; cards.push({ id, reason: key, question }); return id },
      id => { withdrawn.push(id) },
      () => cards,
      () => new Date(T0).toISOString(),
      undefined,
      { onDuplicate: row => { duplicates.push(row) } },
    )
    const p = unsettled()

    r.tick([p], T0)
    expect(cards).toHaveLength(1)

    // Owner clicks "去处理" (normal HOLD_OTHER_MS = 60m).
    r.decided(cards[0]!.id, '去处理', T0 + 10 * 60_000)
    cards.length = 0

    // Tick past HOLD_OTHER_MS (75m, 90m, 150m): identical alert must not re-raise a card.
    r.tick([p], T0 + 10 * 60_000 + HOLD_OTHER_MS)
    r.tick([p], T0 + 10 * 60_000 + HOLD_OTHER_MS + HEALTH_TICK_MS)
    r.tick([p], T0 + 10 * 60_000 + 2 * HOLD_OTHER_MS)
    expect(cards).toHaveLength(0)
    expect(duplicates).toHaveLength(3)
    expect(withdrawn).toEqual([])
  })

  it('delivers normally when content/status changes, or when a new ticket or new outbound task arrives', () => {
    const told: Array<[string, string]> = []
    const duplicates: ReceiptUnsettledDedupRow[] = []
    const r = new HealthReminders(
      () => 'card-1',
      () => {},
      () => [],
      () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (id, text) => { told.push([id, text]); return true } },
      { onDuplicate: row => { duplicates.push(row) } },
    )

    const p1 = unsettled()
    r.tick([p1], T0)
    r.tick([p1], T0 + HEALTH_TICK_MS)
    expect(told).toHaveLength(1)
    expect(duplicates).toHaveLength(1)

    // Content/status changes on the same (ticketId, task): delivered again!
    const p1Changed = unsettled({ detail: '对外请求 task direct-out000001：refused（not-payer）' })
    r.tick([p1Changed], T0 + 2 * HEALTH_TICK_MS)
    expect(told).toHaveLength(2)
    expect(told[1]![1]).toContain('refused（not-payer）')

    // New outbound task on the same ticket + new ticket: both delivered normally!
    const p1NewTask = unsettled({ task: 'direct-out000002', detail: '对外请求 task direct-out000002：none（settler-off-chain）' })
    const p2NewTicket = unsettled({ ticketId: 'tk-ended-2', task: 'direct-out000003', detail: '对外请求 task direct-out000003：none（settler-off-chain）' })
    r.tick([p1Changed, p1NewTask, p2NewTicket], T0 + 3 * HEALTH_TICK_MS)
    expect(told).toHaveLength(4)
    expect(duplicates).toHaveLength(2) // p1Changed duplicated once while the two new ones were delivered
  })

  it('on SuperagentHost: ended ticket unsettled alert fires once across multi-round timer and survives restart while keeping health() counts intact', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-health-dedup-'))
    const clock = { ms: T0 }
    const sent: Array<[string, string]> = []
    const infoLogs: string[] = []
    const timers: Array<{ fn: () => void; ms: number }> = []
    const presets: Record<string, string> = {
      'session-r': 'superagent-router',
      'session-a': 'superagent-member',
      'session-o': 'superagent-observer',
    }
    const makeHost = () => {
      const h = new SuperagentHost({
        canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-o'], remote: [] } : undefined,
        home,
        logger: { info: (fmt: string, ...args: unknown[]) => { infoLogs.push([fmt, ...args.map(String)].join(' ')) }, warn: () => {} },
        deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
        interval: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return () => {} },
        memberTurn: () => ({ quiet: true, text: '' }),
        sessionName: (id: string) => id,
        sessionLoaded: () => true,
        bootSettled: () => true,
        presetOf: (id: string) => presets[id],
        now: () => new Date(clock.ms).toISOString(),
      } as never)
      expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, id => presets[id])).toMatchObject({ ok: true })
      return h
    }

    // Seed an ended ticket + an unsettled outbound record on disk.
    const h0 = makeHost()
    const ticketId = 'tk-ended-old'
    writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({
      c1: {
        card: 'c1',
        ticketId,
        by: 'session-a',
        address: 'zone/other@11223344',
        text: '请协作',
        state: 'sent',
        task: 'direct-out999901',
        at: new Date(T0 - 3_600_000).toISOString(),
        unsettled: [{ key: 'r-1', at: new Date(T0 - 1_800_000).toISOString(), settlement: 'none', reason: 'settler-off-chain' }],
      },
    }))
    await h0.stop()

    const h1 = makeHost()
    h1.start()
    const healthTimer = timers.find(t => t.ms === HEALTH_TICK_MS)
    expect(healthTimer).toBeDefined()

    // Verify health() reports the unsettled problem with ticketId + task + detail.
    const problems = h1.health().filter(p => p.code === 'receipt-unsettled')
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatchObject({
      code: 'receipt-unsettled',
      ticketId,
      task: 'direct-out999901',
    })

    // Fire the host health timer 8 times across 2 hours (0m .. 105m).
    for (let i = 0; i < 8; i++) {
      clock.ms = T0 + i * HEALTH_TICK_MS
      healthTimer!.fn()
    }
    const observerNotices = sent.filter(([id, text]) => id === 'session-o' && text.startsWith('[superagent health]'))
    expect(observerNotices).toHaveLength(1)
    expect(h1.decisionCards().filter(card => card.source === 'health')).toEqual([])
    expect(infoLogs.some(line => line.includes('duplicate health alert suppressed'))).toBe(true)
    // Health face count is still preserved.
    expect(h1.health().filter(p => p.code === 'receipt-unsettled')).toHaveLength(1)
    await h1.stop()

    // Restart on the same home dir 2 hours later: persisted health-dedup.json prevents re-delivery.
    timers.length = 0
    const h2 = makeHost()
    h2.start()
    const healthTimer2 = timers.find(t => t.ms === HEALTH_TICK_MS)
    clock.ms = T0 + 2 * OBSERVER_SILENCE_MS + HEALTH_TICK_MS
    healthTimer2!.fn()
    const observerNoticesAfterRestart = sent.filter(([id, text]) => id === 'session-o' && text.startsWith('[superagent health]'))
    expect(observerNoticesAfterRestart).toHaveLength(1)
    expect(h2.decisionCards().filter(card => card.source === 'health')).toEqual([])
    expect(h2.health().filter(p => p.code === 'receipt-unsettled')).toHaveLength(1)
    await h2.stop()
  })
})
