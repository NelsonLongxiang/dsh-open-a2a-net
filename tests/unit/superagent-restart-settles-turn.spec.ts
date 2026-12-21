// @vitest-environment node
/**
 * #1565 follow-up: a host restart ends every turn a local member had. When upstream keeps the member's running Assignment
 * across the restart (its last report stands), no idle will ever come for that turn; unless the restart itself settles
 * the turn, the ticket keeps the member's one execution slot for good, and a parked ticket of the same member never comes
 * back for its new input. Public host APIs and synthetic tasks only.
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

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'restart-turn-'))
  const sent: Array<{ text: string; messageId: string; ticketId?: string; run?: string }> = []
  let seq = 0
  const deps = {
    home, canvasTeam: () => ({ local: [R, M], remote: [] }), logger: { info() {}, warn() {} }, interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    deliverToSession: ((id: string, text: string, meta?: { ticketId: string; run?: string }) => {
      const messageId = `msg-${String(++seq)}`
      if (id === M) sent.push({ text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, run: meta.run } : {}) })
      return { ok: true, messageId }
    }) as never,
  }
  let h = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'fixture', router: R, maxConcurrent: 1 }, () => true)).toMatchObject({ ok: true })
  h.start()
  const open = async (title: string): Promise<{ id: string; thread: string }> => {
    const req = h.request(title) as { triggerId: string; thread: string }
    const out = routeItem(h, { trigger_id: req.triggerId, kind: 'accept', title, scope: 'synthetic fixture', reason: 'test owner request' }) as { ok: boolean; ticket_id: string }
    expect(out.ok).toBe(true)
    await vi.waitFor(() => expect(h.executor.bindingOf(M)?.ticketId).toBe(out.ticket_id))
    return { id: out.ticket_id, thread: req.thread }
  }
  const restart = async (): Promise<SuperagentHost> => { await h.stop(); h = new SuperagentHost(deps as never); h.start(); return h }
  const card = (ticketId: string) => sent.find(s => s.ticketId === ticketId && !s.text.startsWith('[superagent input]'))!
  const inputCards = (ticketId: string) => sent.filter(s => s.ticketId === ticketId && s.text.startsWith('[superagent input]'))
  /** B parked with new input waiting; A holds the one slot, reported blocked, and its turn end never reached the host. */
  const stuck = async () => {
    const b = await open('B')
    h.memberInboxClaimed(M, card(b.id).messageId, 1)
    h.memberIdle(M, undefined, 1)
    await vi.waitFor(() => expect(h.executor.bindingOf(M)).toBeUndefined())
    const a = await open('A')
    h.memberInboxClaimed(M, card(a.id).messageId, 2)
    expect(h.report(M, { state: 'blocked', summary: 'waiting for a person' }, a.id)).toMatchObject({ ok: true })
    h.request('a question for B', b.thread)
    await settle()
    expect(inputCards(b.id)).toHaveLength(0)
    expect(h.executor.bindingOf(M)?.ticketId).toBe(a.id)
    return { a, b }
  }
  return { open, restart, inputCards, stuck, host: () => h }
}

describe('#1565 follow-up: a host restart settles the turn it ended', () => {
  it('a kept Assignment whose turn end was lost gives the slot back: it stays blocked, and the parked ticket comes back for its input', async () => {
    const f = await fixture()
    const { a, b } = await f.stuck()
    const h2 = await f.restart()
    await vi.waitFor(() => expect(f.inputCards(b.id)).toHaveLength(1))
    expect(h2.executor.bindingOf(M)?.ticketId).toBe(b.id)
    await vi.waitFor(() => expect(h2.store.tickets.get(b.id)!.undelivered).toEqual([]))
    // A keeps its Assignment and its report: it waits for a person, off the slot.
    const kept = h2.store.tickets.get(a.id)!.assignments.at(-1)!
    expect(kept.state).toBe('running')
    expect(kept.report?.state).toBe('blocked')
  })
})
