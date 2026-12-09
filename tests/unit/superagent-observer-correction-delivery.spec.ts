// @vitest-environment node
/** #931 A: the owner's correction of an observer's answer reaches the member that asked, through the real assignment. */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'

vi.setConfig({ testTimeout: 25_000 })

async function team() {
  const home = mkdtempSync(join(tmpdir(), 'observer-correction-'))
  const deliveries: Array<{ session: string; text: string }> = []
  let seq = 0
  const presetOf = (id: string) => id === 'session-r' ? 'superagent-router' : id === 'session-o' ? 'superagent-observer' : 'superagent-member'
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-o', 'session-m'], remote: [] } : undefined,
    home, logger: { info: () => {}, warn: () => {} }, presetOf, sessionLoaded: () => true, bootSettled: () => true,
    deliverToSession: (session: string, text: string) => { deliveries.push({ session, text }); return true },
    interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
    now: () => new Date(Date.parse('2026-12-09T10:00:00.000Z') + (seq++) * 1000).toISOString(),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r', observerDecides: { maxLevel: 'P1', perHour: 5 } }, () => true, presetOf)).toMatchObject({ ok: true })
  h.start()
  return { h, deliveries }
}

describe('owner correction of an observer answer (#931)', () => {
  it('tells the member on its ticket and carries nothing out', async () => {
    const { h, deliveries } = await team()
    try {
      const asked = h.request('选一个标题') as { triggerId: string }
      h.pass()
      const { ticket_id: id } = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '定标题', scope: '定标题', reason: 'requested', member: 'session-m' } as never) as { ticket_id: string }
      await vi.waitFor(() => { expect(h.executor.memberOfTicket(id)).toBeDefined() })
      expect(h.report('session-m', { state: 'waiting', summary: '要定', question: '用哪个？', decision: { level: 'P1', options: ['甲案', '乙案'], recommended: '甲案' } }, id)).toMatchObject({ ok: true })
      // A question first waits with the observer (reliability R7b); its card can be decided once that wait is over.
      vi.spyOn((h as unknown as { questionGate: { held(ticketId: string): boolean } }).questionGate, 'held').mockReturnValue(false)
      const row = (h.observerDecisionCards('session-o').cards as Array<{ cardId: string; generation?: string; eligible: boolean }>).find(item => item.eligible)!
      expect(h.observerOrApproverDecide('session-o', row.cardId, row.generation, 'o1', '先用甲')).toMatchObject({ ok: true, state: 'applied' })
      h.pass()
      deliveries.length = 0
      const before = h.store.tickets.list().length
      expect(h.ownerObserverDecision(row.cardId, 'observer-correct', row.generation, 'o2', '改用乙')).toMatchObject({ ok: true, corrected: true })
      await vi.waitFor(() => {
        expect(deliveries.some(item => item.session === 'session-m' && item.text.includes('[决策卡改判]') && item.text.includes('乙案') && item.text.includes('note from the host'))).toBe(true)
      })
      expect(h.store.tickets.list()).toHaveLength(before)
      expect(h.store.tickets.get(id)!.ended).toBeUndefined()
    } finally { await h.stop() }
  })
})
