// @vitest-environment node
/** #931: which seats stand behind a ticket or context answer, and which of them make the reader take the mark. */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import { toolTaint } from '../../src/node-self.ts'

async function team(marked: Set<string>, remote: Array<{ ref: string; key: string; url: string }> = []) {
  const presets: Record<string, string> = { 'session-o': 'superagent-observer' }
  const h = new SuperagentHost({
    canvasTeam: (name: string) => name === 'team' ? { local: ['session-r', 'session-a', 'session-o'], remote } : undefined, home: mkdtempSync(join(tmpdir(), 'sa-sources-')), logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id, presetOf: (id: string) => presets[id],
    externalMarkOf: (id: string) => marked.has(id),
  } as never)
  expect(h.saveSettings({ canvas: 'team', router: 'session-r', maxConcurrent: 1 }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('写文档') as { triggerId: string }
  h.pass()
  const ticket = (routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: '写文档', scope: '只写文档', reason: 'r' } as never) as { ticket_id: string }).ticket_id
  await vi.waitFor(() => { expect(h.executor.memberOfTicket(ticket)).toBeDefined() }, { timeout: 8_000 })
  return { h, ticket, holder: h.executor.memberOfTicket(ticket)!.member }
}

describe('#931 the seats behind a read', () => {
  it('a ticket, alone or in a list, carries its holder\'s mark', async () => {
    const marked = new Set<string>()
    const m = await team(marked)
    const one = { ok: true, ticket: { id: m.ticket } }, many = { ok: true, tickets: [null, { id: 'unknown' }, { id: m.ticket }] }
    expect(m.h.readCarriesExternal('session-o', one)).toBe(false)
    marked.add(m.holder)
    expect(m.h.readCarriesExternal('session-o', one)).toBe(true)
    expect(m.h.readCarriesExternal('session-o', many)).toBe(true)
    // its own text is not something it is handed by another
    expect(m.h.readCarriesExternal(m.holder, one)).toBe(false)
    await m.h.stop()
  }, 20_000)

  it('a ticket that is no longer held still counts the member that last ran it', async () => {
    const marked = new Set<string>()
    const m = await team(marked)
    marked.add(m.holder)
    m.h.executor.clearMember(m.ticket)
    expect(m.h.executor.memberOfTicket(m.ticket)).toBeUndefined()
    expect(m.h.readCarriesExternal('session-o', { tickets: [{ id: m.ticket }] })).toBe(true)
    await m.h.stop()
  }, 20_000)

  it('decisions are the router\'s text, a context read is the session it names, and an answer naming nothing is nothing', async () => {
    const marked = new Set<string>(['session-r'])
    const m = await team(marked)
    expect(m.h.readCarriesExternal('session-o', { decisions: [] })).toBe(true)
    expect(m.h.readCarriesExternal('session-o', { session: 'session-r' })).toBe(true)
    expect(m.h.readCarriesExternal('session-o', { session: 'session-a' })).toBe(false)
    expect(m.h.readCarriesExternal('session-o', {})).toBe(false)
    await m.h.stop()
  }, 20_000)

  it('a seat on another host counts without any mark: its text is from outside this host', async () => {
    const ref = 'far/0123abcd'
    const m = await team(new Set(), [{ ref, key: 'remote-key', url: 'https://member-host.example' }])
    expect(m.h.settings.remoteMembers.map(row => row.ref)).toEqual([ref])
    expect(m.h.readCarriesExternal('session-o', { session: ref })).toBe(true)
    await m.h.stop()
  }, 20_000)

  it('marks through the read tool\'s name only when the answer says so', () => {
    expect(toolTaint('a2a_ticket_read', { ok: true, carries_external: true })).toBe('a2a-ticket_read')
    for (const value of [{ ok: true }, { ok: true, carries_external: 'true' }, null]) expect(toolTaint('a2a_ticket_read', value), JSON.stringify(value)).toBe('')
    expect(toolTaint('a2a_ticket_report', { carries_external: true })).toBe('')
  })
})
