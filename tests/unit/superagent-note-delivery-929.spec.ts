// @vitest-environment node
/**
 * #929 gap 2: where an owner note stands with the holding seat. `user answer` on a ticket with no open question returns the
 * note's delivery (queued -> delivered -> read) from fields the host already keeps; `user request status <trigger>` reads it
 * again for a note that reached the ticket as a trigger. Nothing new is stored.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function makeTeam() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const presetOf = (id: string) => id === 'session-r' ? 'superagent-router' : 'superagent-member'
  const host = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined,
    home: mkdtempSync(join(tmpdir(), 'sa-929-notedelivery-')), logger: { info: () => {}, warn: () => {} }, presetOf,
    sessionLoaded: () => true, bootSettled: () => true,
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true },
    interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  } as never)
  expect(host.saveSettings({ canvas: 'team', router: 'session-r' }, () => true, presetOf)).toMatchObject({ ok: true })
  host.start()
  const asked = host.request('修复节点阻塞') as { triggerId: string }
  host.pass()
  const ticketId = (routeItem(host, { trigger_id: asked.triggerId, kind: 'accept', title: '修复节点阻塞', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')?.ticketId).toBe(ticketId) })
  return { host, ticketId, sent }
}

type Delivery = { state: string; deliveredAt?: string; readAt?: string }

describe('#929 gap 2: owner note delivery readback', () => {
  it('a note on a blocked ticket: queued in the answer, delivered once the holder got it, read once its session took it in; request status reads each', async () => {
    const { host, ticketId, sent } = await makeTeam()
    try {
      expect(host.report('session-m', { state: 'blocked', summary: '缺少环境配置' }, ticketId)).toMatchObject({ ok: true })
      host.memberIdle('session-m')
      const res = host.answer(ticketId, '已补齐配置，请重试') as { ok: boolean; noted: boolean; note?: { inputId: string; triggerId?: string; delivery: Delivery } }
      expect(res).toMatchObject({ ok: true, noted: true, ticketId })
      expect(res.note?.triggerId).toMatch(/^wb-/)
      expect(res.note!.delivery.state).toBe('queued')
      const trigger = res.note!.triggerId!
      await vi.waitFor(() => { expect(sent.some(([id, text]) => id === 'session-m' && text.includes('已补齐配置，请重试'))).toBe(true) })
      const delivered = host.requestStatus(trigger) as { tickets: Array<{ id: string; delivery?: Delivery }> }
      expect(delivered.tickets.find(t => t.id === ticketId)?.delivery?.state).toBe('delivered')
      host.memberIdle('session-m')
      const read = host.requestStatus(trigger) as { tickets: Array<{ id: string; delivery?: Delivery }> }
      const after = read.tickets.find(t => t.id === ticketId)?.delivery
      expect(after?.state).toBe('read')
      expect(typeof after?.readAt).toBe('string')
    } finally { await host.stop() }
  })

  it('a plain note on a running ticket: the answer names the note and its standing; delivery then read are recorded with their times', async () => {
    const { host, ticketId, sent } = await makeTeam()
    try {
      expect(host.store.tickets.get(ticketId)!.attention).toBeUndefined()
      const res = host.answer(ticketId, '顺便说一下：别动 main') as { ok: boolean; noted: boolean; note?: { inputId: string; triggerId?: string; delivery: Delivery } }
      expect(res).toMatchObject({ ok: true, noted: true, ticketId })
      expect(res.note?.inputId).toBeTruthy()
      expect(res.note!.delivery.state).toBe('queued')
      const noteOf = () => host.store.tickets.get(ticketId)!.inputs.find(input => input.id === res.note!.inputId)!
      await vi.waitFor(() => { expect(sent.some(([id, text]) => id === 'session-m' && text.includes('别动 main'))).toBe(true) })
      await vi.waitFor(() => { expect(host.inputDelivery(host.store.tickets.get(ticketId)!, noteOf()).state).not.toBe('queued') })
      const delivered = host.inputDelivery(host.store.tickets.get(ticketId)!, noteOf())
      expect(delivered.state === 'delivered' || delivered.state === 'read').toBe(true)
      expect(typeof delivered.deliveredAt).toBe('string')
      host.memberIdle('session-m')
      const read = host.inputDelivery(host.store.tickets.get(ticketId)!, noteOf())
      expect(read.state).toBe('read')
      expect(typeof read.readAt).toBe('string')
    } finally { await host.stop() }
  })

  it('refusals carry no note, and an ordinary request status still names its ticket', async () => {
    const { host, ticketId } = await makeTeam()
    try {
      expect(host.answer(ticketId, '', '1')).toMatchObject({ ok: false, code: 'no-question' })
      expect(host.answer(ticketId, '')).toMatchObject({ ok: false, code: 'text' })
      const origin = host.store.tickets.get(ticketId)!.origin.triggerId
      const status = host.requestStatus(origin) as { ok: boolean; status: string; tickets: Array<{ id: string }> }
      expect(status).toMatchObject({ ok: true, status: 'ticketed' })
      expect(status.tickets.map(t => t.id)).toContain(ticketId)
    } finally { await host.stop() }
  })
})
