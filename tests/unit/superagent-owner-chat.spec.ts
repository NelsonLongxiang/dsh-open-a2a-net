// @vitest-environment node
/** docs/design/superagent-router-owner-asks.md D14a: the owner talking to a member directly is not the ticket's business. */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

async function team() {
  const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
  const { routeItem } = await import('../../src/superagent/host/tools.ts')
  const sent: Array<[string, string]> = []
  const acceptance = { on: true }
  const now = { person: undefined as { id: string; atMs: number; text: string } | undefined, text: '', stopped: false }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-m'], remote: [] } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-chat-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: (id: string, text: string) => { sent.push([id, text]); return true }, interval: () => () => {},
    memberAccepting: () => acceptance.on,
    memberTurn: () => ({ quiet: true, text: now.text, stopped: now.stopped }), personMessage: () => now.person, sessionName: (id: string) => id,
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('做一件事') as { triggerId: string }
  h.pass()
  const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(sent.some(([id, t]) => id === 'session-m' && t.startsWith('[superagent assignment]'))).toBe(true) })
  const assignment = () => h.store.tickets.get(ticket)!.assignments.at(-1)!
  const toMember = () => sent.filter(([id]) => id === 'session-m').map(([, t]) => t)
  return { h, now, ticket, assignment, toMember, acceptance }
}

describe('the owner talks to a member that holds a ticket', () => {
  it.each([true, false])('records no report and resumes the held ticket (accepting=%s)', async accepting => {
    const m = await team()
    m.acceptance.on = accepting
    m.now.person = { id: 'msg-1', atMs: 1, text: '你现在在做什么' }
    m.now.text = '我在做那张单'
    m.h.memberIdle('session-m')
    await vi.waitFor(() => { expect(m.toMember().some(t => t.includes('separate from this ticket'))).toBe(true) })
    expect(m.assignment().report).toBeUndefined()
    expect(m.assignment().state).toBe('running')
    expect(m.h.executor.bindingOf('session-m')?.ticketId).toBe(m.ticket)
    await m.h.stop()
  })

  it('the turn after it, on the ticket, ends as any other does', async () => {
    const m = await team()
    m.now.person = { id: 'msg-1', atMs: 1, text: '在吗' }
    m.h.memberIdle('session-m')
    m.now.person = undefined
    m.now.text = '做不下去了，等信息'
    m.h.memberIdle('session-m')
    expect(m.assignment().report).toMatchObject({ state: 'waiting', summary: '做不下去了，等信息' })
    await m.h.stop()
  })

  it('a turn that the owner stopped ends as any other does, and the member is left at rest', async () => {
    const m = await team()
    m.now.person = { id: 'msg-1', atMs: 1, text: '先停一下' }; m.now.text = '做到一半'; m.now.stopped = true
    m.h.memberIdle('session-m')
    expect(m.assignment().report).toMatchObject({ state: 'waiting', summary: '做到一半' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(m.toMember()).toEqual([expect.stringMatching(/^\[superagent assignment\]/)])
    await m.h.stop()
  })

  it('so it is with a member of another host, which tells of the stop with the end of the turn', async () => {
    const { SuperagentHost } = await import('../../src/superagent/host/index.ts')
    const { routeItem } = await import('../../src/superagent/host/tools.ts')
    // What one host signs to the other is handed over here.
    const told: string[] = [], keys = { here: `MCowBQYDK2VwAyEA${'A'.repeat(44)}`, there: `MCowBQYDK2VwAyEA${'B'.repeat(44)}` }
    const more = (name: string) => ({ home: mkdtempSync(join(tmpdir(), name)), logger: { info: () => {}, warn: () => {} }, interval: () => () => {}, sessionName: (id: string) => id })
    const here = new SuperagentHost({
      ...more('sa-here-'), canvasTeam: () => ({ local: ['session-r'], remote: [{ ref: 'far/bbbbbbbb@12345678', key: keys.there, url: 'http://there' }] }), deliverToSession: () => true,
      signedPost: async (_url: string, _path: string, body: Record<string, unknown>) => there.assignedWork(body.op, body.member, keys.here, body.text, body.run, body.ticket),
    } as never)
    const there: InstanceType<typeof SuperagentHost> = new SuperagentHost({
      ...more('sa-there-'), canvasTeam: () => undefined, localSessionOf: () => 'session-m', handleOf: () => 'far/bbbbbbbb',
      memberTurn: () => ({ quiet: true, text: '做到一半', stopped: true }), personMessage: () => ({ id: 'msg-1', atMs: 1, text: '先停一下' }),
      deliverToSession: (id: string, text: string, _meta: unknown, options?: { onMessageId?(id: string): void }) => { told.push(text); options?.onMessageId?.('card'); there.memberInboxClaimed(id, 'card', 1); return { ok: true, messageId: 'card' } },
      signedPost: async (_url: string, _path: string, body: Record<string, unknown>) => here.remoteEvent(String(body.op), String(body.member), keys.there, body.report as never, false),
    } as never)
    expect(here.saveSettings({ canvas: 'team', router: 'session-r' }, () => true)).toMatchObject({ ok: true })
    expect(there.serveTeam({ url: 'http://here', canvas: 'dsh/canvas/team', key: keys.here }, ['session-m'], () => true)).toEqual({ ok: true })
    here.start()
    const { ticket_id } = routeItem(here, { trigger_id: (here.request('做一件事') as { triggerId: string }).triggerId, kind: 'accept', title: 't', scope: 's', reason: 'r' } as never) as { ticket_id: string }
    await vi.waitFor(() => { expect(here.store.tickets.get(ticket_id)!.assignments.at(-1)?.state).toBe('running') })
    there.memberIdle('session-m', undefined, 1)
    await vi.waitFor(() => { expect(here.store.tickets.get(ticket_id)!.assignments.at(-1)!.report).toMatchObject({ state: 'waiting', summary: '做到一半' }) })
    expect(told).toEqual([expect.stringMatching(/^\[superagent assignment\]/)])
    await here.stop(); await there.stop()
  })

  it('a member with no ticket is left alone', async () => {
    const m = await team()
    m.h.engine.stopTicket(m.ticket, 'done with it')
    m.h.pass()
    const before = m.toMember().length
    m.now.person = { id: 'msg-1', atMs: 1, text: '聊聊' }
    m.h.memberIdle('session-m')
    await Promise.resolve()
    expect(m.toMember().filter(t => t.includes('separate from this ticket'))).toHaveLength(0)
    expect(m.toMember().length).toBeGreaterThanOrEqual(before)
    await m.h.stop()
  })
})
