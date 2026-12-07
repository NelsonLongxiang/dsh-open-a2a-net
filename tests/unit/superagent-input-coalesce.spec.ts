// @vitest-environment node
/**
 * #1142: while a member has not taken the last Input card of its ticket in, new Inputs wait and go out as one card when it
 * does. A member's queue then holds at most one untaken Input card per ticket. Public host APIs and synthetic tasks only.
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'

const R = 'session-a0000000aaaa3333', M = 'session-b1111111bbbb4444'
const tick = (): Promise<void> => new Promise<void>(r => setImmediate(r))
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await tick() }

async function fixture(opts: { refuse?: () => boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'input-coalesce-'))
  const sent: string[] = []
  const h = new SuperagentHost({
    home, canvasTeam: () => ({ local: [R, M], remote: [] }), logger: { info() {}, warn() {} }, interval: () => () => {},
    memberTurn: () => ({ quiet: false, text: '' }),
    deliverToSession: ((id: string, text: string) => {
      if (id !== M) return true
      if (text.startsWith('[superagent input]') && opts.refuse?.() === true) return false
      sent.push(text)
      return true
    }) as never,
  })
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'fixture', router: R, maxConcurrent: 1 }, () => true)).toMatchObject({ ok: true })
  h.start()
  const req = h.request('A runs for a long time') as { triggerId: string; thread: string }
  const out = routeItem(h, { trigger_id: req.triggerId, kind: 'accept', title: 'A', scope: 'synthetic fixture', reason: 'test owner request' }) as { ok: boolean; ticket_id: string }
  expect(out.ok).toBe(true)
  await vi.waitFor(() => expect(h.executor.bindingOf(M)?.ticketId).toBe(out.ticket_id))
  // The member takes its assignment card in and keeps running.
  h.memberClaimed(M)
  const inputCards = () => sent.filter(t => t.startsWith('[superagent input]'))
  const ticket = () => h.store.tickets.get(out.ticket_id)!
  const assignment = () => ticket().assignments.at(-1)!.id
  const delivered = () => ticket().inputs.filter(i => i.kind === 'trigger' && i.deliveredTo === assignment()).length
  const followUp = async (text: string) => { h.request(text, req.thread); await settle() }
  return { h, inputCards, ticket, delivered, followUp }
}

describe('#1142 one untaken Input card per ticket in a member\'s queue', () => {
  it('five Inputs during one long turn: one card; once taken, the other four go out as a second card; all five recorded delivered', async () => {
    const f = await fixture()
    for (let i = 1; i <= 5; i++) await f.followUp(`follow-up ${String(i)}`)
    expect(f.inputCards()).toHaveLength(1)
    expect(f.inputCards()[0]).toContain('follow-up 1')
    expect(f.ticket().undelivered).toHaveLength(4)
    f.h.memberClaimed(M)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    for (let i = 2; i <= 5; i++) expect(f.inputCards()[1]).toContain(`follow-up ${String(i)}`)
    expect(f.inputCards()[1]).not.toContain('follow-up 1')
    expect(f.ticket().undelivered).toEqual([])
    expect(f.delivered()).toBe(5)
  })
  it('a member that took each card in before the next Input gets each one at once, as before', async () => {
    const f = await fixture()
    for (let i = 1; i <= 3; i++) { await f.followUp(`step ${String(i)}`); f.h.memberClaimed(M) }
    expect(f.inputCards()).toHaveLength(3)
    expect(f.ticket().undelivered).toEqual([])
  })
  it('a claim with nothing waiting sends nothing', async () => {
    const f = await fixture()
    await f.followUp('only one')
    f.h.memberClaimed(M)
    await settle()
    expect(f.inputCards()).toHaveLength(1)
  })
  it('a refused card holds nothing back: the next Input is tried at once', async () => {
    let refuse = true
    const f = await fixture({ refuse: () => refuse })
    await f.followUp('refused')
    expect(f.inputCards()).toHaveLength(0)
    refuse = false
    await f.followUp('next')
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(1))
  })
})
