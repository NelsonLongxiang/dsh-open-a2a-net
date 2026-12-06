// @vitest-environment node
/**
 * Standing ruling (finance card d-d5743b2f): an old outbound request the network ledger has already archived (an answer,
 * a refusal from the other side, an abandon) or dead-lettered raises no `receipt-unsettled` health problem; the team is
 * told again only when its standing moves back to owed. Real SuperagentHost and real HealthReminders.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
vi.setConfig({ testTimeout: 25_000 })
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Trigger } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'
import { HealthReminders, HEALTH_TICK_MS } from '../../src/superagent/host/health-reminders.ts'

type Standing = 'pending' | 'dead' | 'archived' | undefined
const OUT = 'direct-out000001', REVIEW = 'direct-rv0001'
const canvasOf = (local: readonly string[]) => (name: string) => name === 'team' ? { local, remote: [] } : undefined
const wb = (id: string): Trigger => ({ id, source: 'workbench', threads: [{ source: 'workbench', id: 't1' }], actor: { source: 'workbench', id: 'owner' }, human: true, addressed: 'direct',
  at: '2026-11-24T00:00:01Z', text: 'request ' + id, channel: { source: 'workbench', thread: 't1', address: { trigger: id } }, meta: {} })

/** A team with one unsettled outbound request and one unsettled review, and a ledger whose standing per task the test moves. */
async function team(initial: Record<string, Standing>) {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const home = mkdtempSync(join(tmpdir(), 'sa-quiet-'))
  const standing: Record<string, Standing> = { ...initial }
  const calls: string[] = []
  let broken = false
  const outboundStanding = (task: string): Standing => { calls.push(task); if (broken) throw Error('ledger unreadable'); return standing[task] }
  const host = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true, outboundStanding } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  host.engine.receive(wb('1')); host.pass()
  expect(routeItem(host, { trigger_id: '1', kind: 'accept', title: '调研', scope: 's', reason: 'asked' })).toMatchObject({ ok: true })
  const ticketId = host.store.tickets.list()[0]!.id
  mkdirSync(join(home, 'superagent'), { recursive: true })
  writeFileSync(join(home, 'superagent', 'outbound.json'), JSON.stringify({ c1: { card: 'c1', ticketId, address: 'dsh/canvas/other', text: '原文', by: 'session-r', at: '2026-11-24T00:00:02Z',
    state: 'sent', task: OUT, unsettled: [{ key: 'r-1', at: '2026-11-24T00:00:04Z', settlement: 'refused', reason: 'settler-off-chain' }] } }))
  writeFileSync(join(home, 'superagent', 'reviews.json'), JSON.stringify({ 'o/net#7': { thread: 'o/net#7', ticketId, head: 'abcdef1234567890', task: REVIEW, reviewer: 'dsh/f49961b0',
    at: '2026-11-24T00:00:02Z', unsettled: [{ key: 'v-1', at: '2026-11-24T00:00:05Z', settlement: 'none', reason: 'not-payer' }] } }))
  const fresh = new SuperagentHost({ canvasTeam: canvasOf(['session-r', 'session-m']), home, logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true, outboundStanding } as never)
  const unsettled = () => fresh.health().filter(p => p.code === 'receipt-unsettled')
  return { fresh, standing, calls, unsettled, breakLedger: () => { broken = true } }
}

describe('receipt-unsettled and the ledger standing of the request', () => {
  it.each(['archived', 'dead'] as const)('a %s request and a %s review raise no problem', async state => {
    const t = await team({ [OUT]: state, [REVIEW]: state })
    expect(t.unsettled()).toEqual([])
    expect(t.calls).toEqual(expect.arrayContaining([OUT, REVIEW]))
  })

  it('one that is still owed, and one the ledger has no row for, are reported as before', async () => {
    const owed = await team({ [OUT]: 'pending', [REVIEW]: undefined })
    expect(owed.unsettled().map(p => p.task).sort()).toEqual([OUT, REVIEW])
    const mixed = await team({ [OUT]: 'archived', [REVIEW]: 'pending' })
    expect(mixed.unsettled().map(p => p.task)).toEqual([REVIEW])
  })

  it('a ledger that cannot be read does not hide the problem', async () => {
    const t = await team({ [OUT]: 'archived', [REVIEW]: 'archived' })
    expect(t.unsettled()).toEqual([])
    t.breakLedger()
    expect(t.unsettled().map(p => p.task).sort()).toEqual([OUT, REVIEW])
  })

  it('a host without the ledger lookup behaves as before', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const home = mkdtempSync(join(tmpdir(), 'sa-quiet-none-'))
    mkdirSync(join(home, 'superagent'), { recursive: true })
    const host = new SuperagentHost({ canvasTeam: canvasOf(['session-r']), home, logger: { info: () => {}, warn: () => {} }, deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true } as never)
    expect(host.health().filter(p => p.code === 'receipt-unsettled')).toEqual([])
  })

  it('over the timer: owed is told once, archived and dead say nothing for days, owed again is told again', async () => {
    const t = await team({ [OUT]: 'pending', [REVIEW]: 'archived' })
    const told: string[] = [], raised: string[] = []
    const T0 = Date.parse('2026-12-05T00:00:00Z')
    const r = new HealthReminders(question => { raised.push(question); return 'owner-card' }, () => {}, () => [], () => new Date(T0).toISOString(),
      { pick: () => 'session-o', tell: (_id, text) => { told.push(text); return true } })
    r.tick(t.fresh.health(), T0)
    expect(told).toHaveLength(1)
    expect(told[0]).toContain(OUT)
    expect(told[0]).not.toContain(REVIEW)
    // The request is archived, then dead-lettered in a later book: nothing more for three days of looks.
    t.standing[OUT] = 'archived'
    const day = 24 * 3_600_000
    for (let at = T0 + HEALTH_TICK_MS; at <= T0 + 3 * day; at += HEALTH_TICK_MS) r.tick(t.fresh.health(), at)
    t.standing[OUT] = 'dead'
    for (let at = T0 + 3 * day; at <= T0 + 6 * day; at += HEALTH_TICK_MS) r.tick(t.fresh.health(), at)
    expect(told).toHaveLength(1)
    expect(raised).toEqual([])
    // Its standing moves back to owed: that is news.
    t.standing[OUT] = 'pending'
    r.tick(t.fresh.health(), T0 + 6 * day + HEALTH_TICK_MS)
    expect(told).toHaveLength(2)
    expect(told[1]).toContain(OUT)
    expect(raised).toEqual([])
  })
})
