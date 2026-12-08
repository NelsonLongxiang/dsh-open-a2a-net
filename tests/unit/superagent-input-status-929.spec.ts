// @vitest-environment node
/**
 * #929 gap 2 leftover: a plain note (no trigger id) is readable after `user answer` returns. `inputStatus(ticket, input)` reads the
 * same fields `inputDelivery` reads; nothing is stored.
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
    home: mkdtempSync(join(tmpdir(), 'sa-929-inputstatus-')), logger: { info: () => {}, warn: () => {} }, presetOf,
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
type Status = { ok: boolean; code?: string; ticketId?: string; inputId?: string; delivery?: Delivery }

describe('#929 gap 2 leftover: a plain note is readable by ticket and input id', () => {
  it('a plain note has no trigger id, and its standing is readable after the answer: queued, then delivered, then read, with times', async () => {
    const { host, ticketId, sent } = await makeTeam()
    try {
      const res = host.answer(ticketId, '顺便说一下：别动 main') as { ok: boolean; note?: { inputId: string; triggerId?: string; delivery: Delivery } }
      expect(res.note?.inputId).toBeTruthy()
      expect(res.note?.triggerId).toBeUndefined()
      const inputId = res.note!.inputId
      await vi.waitFor(() => { expect(sent.some(([id, text]) => id === 'session-m' && text.includes('别动 main'))).toBe(true) })
      await vi.waitFor(() => { expect((host.inputStatus(ticketId, inputId) as Status).delivery?.state).not.toBe('queued') })
      const delivered = host.inputStatus(ticketId, inputId) as Status
      expect(delivered).toMatchObject({ ok: true, ticketId, inputId })
      expect(['delivered', 'read']).toContain(delivered.delivery?.state)
      expect(typeof delivered.delivery?.deliveredAt).toBe('string')
      host.memberIdle('session-m')
      const read = host.inputStatus(ticketId, inputId) as Status
      expect(read.delivery?.state).toBe('read')
      expect(typeof read.delivery?.readAt).toBe('string')
      // the same fields the answer's snapshot came from
      expect(read.delivery).toEqual(host.inputDelivery(host.store.tickets.get(ticketId)!, host.store.tickets.get(ticketId)!.inputs.find(i => i.id === inputId)!))
    } finally { await host.stop() }
  }, 30000)

  it('a trigger input reads too; a missing ticket, a missing input and an input that has no delivery are refused by name, and reading changes nothing', async () => {
    const { host, ticketId } = await makeTeam()
    try {
      const ticket = () => host.store.tickets.get(ticketId)!
      // a trigger input the holder was handed but whose session has not read it yet: the same reader names it delivered, with the time
      const withTrigger = ticket(); withTrigger.inputs.push({ id: 'trig-1', kind: 'trigger', triggerId: 'wb-00000000-0000-0000-0000-000000000001', at: '2026-12-08T00:00:00.000Z', deliveredTo: 'asg-1', deliveredAt: '2026-12-08T00:00:01.000Z', readAt: null } as never); host.store.tickets.save(withTrigger)
      expect(host.inputStatus(ticketId, 'trig-1')).toMatchObject({ ok: true, inputId: 'trig-1', delivery: { state: 'delivered', deliveredAt: '2026-12-08T00:00:01.000Z' } })
      expect(host.inputStatus('', 'x')).toMatchObject({ ok: false, code: 'ticket' })
      expect(host.inputStatus(ticketId, '')).toMatchObject({ ok: false, code: 'input' })
      expect(host.inputStatus('no-such-ticket', 'x')).toMatchObject({ ok: false, code: 'unknown' })
      expect(host.inputStatus(ticketId, 'no-such-input')).toMatchObject({ ok: false, code: 'unknown' })
      // an input that is neither a note nor a trigger has no delivery to read
      const withPolicy = ticket(); withPolicy.inputs.push({ id: 'policy-1', kind: 'policy-changed', from: 'a', to: 'b', at: '2026-12-08T00:00:00.000Z' } as never); host.store.tickets.save(withPolicy)
      expect(host.inputStatus(ticketId, 'policy-1')).toMatchObject({ ok: false, code: 'input' })
      const before = JSON.stringify(ticket())
      for (const input of ['trig-1', 'policy-1', 'no-such-input', '']) host.inputStatus(ticketId, input) // reads change nothing
      expect(JSON.stringify(ticket())).toBe(before)
    } finally { await host.stop() }
  }, 30000)
})
