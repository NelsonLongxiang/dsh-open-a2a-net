// @vitest-environment node
/**
 * #1051: after a host restart a member that was idle between turns still holds its running assignment (parked), and its
 * acknowledgement of the ticket's own trigger must find that ticket, not "no ticket is assigned" and not another ticket.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function boot() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const deps = {
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-rebind-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true }, interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
  }
  const h = new SuperagentHost(deps as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const accept = async (text: string): Promise<{ ticket: string; trigger: string }> => {
    const before = sent.filter(([id, t]) => id === 'session-m' && t.startsWith('[superagent assignment]')).length
    const asked = h.request(text) as { triggerId: string }
    h.pass()
    const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: text, scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
    await vi.waitFor(() => { expect(sent.filter(([id, t]) => id === 'session-m' && t.startsWith('[superagent assignment]')).length).toBe(before + 1) })
    return { ticket, trigger: asked.triggerId }
  }
  const idle = async (host: typeof h) => { host.memberIdle('session-m'); await vi.waitFor(() => { expect(host.executor.bindingOf('session-m')).toBeUndefined() }) }
  const restart = async (host: typeof h) => { await host.stop(); const next = new SuperagentHost(deps as never); next.start(); return next }
  return { h, accept, idle, restart }
}

describe('#1051 a member that was idle between turns, before and after a host restart', () => {
  it('still reports on its running assignment by ticket id', async () => {
    const m = await boot()
    const { ticket } = await m.accept('做一件事')
    await m.idle(m.h)
    const h2 = await m.restart(m.h)
    const a = h2.store.tickets.get(ticket)!.assignments.at(-1)!
    expect(a.state).toBe('running')
    expect(h2.executor.list().map(b => b.ticketId)).toEqual([ticket])
    expect(h2.report('session-m', { state: 'progress', summary: 'still on it' }, ticket)).toMatchObject({ ok: true, ticketId: ticket })
    await h2.stop()
  })

  it('acknowledges the ticket\'s own trigger, on that ticket (parked, then after a restart)', async () => {
    const m = await boot()
    const { ticket, trigger } = await m.accept('做一件事')
    await m.idle(m.h)
    expect(m.h.takeUp('session-m', 'ack', trigger, 'taking it')).toMatchObject({ ok: true, ticketId: ticket, trigger_id: trigger })
    const h2 = await m.restart(m.h)
    expect(h2.takeUp('session-m', 'ack', trigger, 'taking it again')).toMatchObject({ ok: true, ticketId: ticket, trigger_id: trigger })
    await h2.stop()
  })

  it('acknowledges a parked ticket\'s trigger on that ticket, not on the ticket the member holds now', async () => {
    const m = await boot()
    const first = await m.accept('第一件事')
    await m.idle(m.h)
    const second = await m.accept('第二件事')
    expect(m.h.executor.bindingOf('session-m')?.ticketId).toBe(second.ticket)
    expect(m.h.takeUp('session-m', 'ack', first.trigger, 'the first one')).toMatchObject({ ok: true, ticketId: first.ticket })
    expect(m.h.takeUp('session-m', 'ack', second.trigger, 'the second one')).toMatchObject({ ok: true, ticketId: second.ticket })
    const h2 = await m.restart(m.h)
    expect(h2.takeUp('session-m', 'ack', first.trigger, 'again')).toMatchObject({ ok: true, ticketId: first.ticket })
    await h2.stop()
  })

  it('a trigger that belongs to none of the member\'s tickets is still refused', async () => {
    const m = await boot()
    await m.accept('做一件事')
    await m.idle(m.h)
    expect(m.h.takeUp('session-m', 'ack', 'not-a-trigger-of-this-team', 'x')).toMatchObject({ ok: false, code: 'not-assigned' })
    await m.h.stop()
  })
})
