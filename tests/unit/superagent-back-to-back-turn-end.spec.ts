// @vitest-environment node
/**
 * #1565 follow-up: a ticket's turn end has to reach the executor, or the ticket keeps the member's one execution slot for
 * good and a parked ticket of the same member never comes back for its new input. Two turns lost it: one that took a
 * message without a run midway (a host's injected self-check), which unbound the turn from the ticket's run; and one that
 * another turn followed at once, since the host heard a turn end only when the whole agent went idle. Public host APIs
 * and synthetic tasks only.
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
  const home = mkdtempSync(join(tmpdir(), 'turn-end-'))
  const sent: Array<{ text: string; messageId: string; ticketId?: string; run?: string }> = []
  let seq = 0
  const h = new SuperagentHost({
    home, canvasTeam: () => ({ local: [R, M], remote: [] }), logger: { info() {}, warn() {} }, interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    deliverToSession: ((id: string, text: string, meta?: { ticketId: string; run?: string }) => {
      const messageId = `msg-${String(++seq)}`
      if (id === M) sent.push({ text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, run: meta.run } : {}) })
      return { ok: true, messageId }
    }) as never,
  })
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
  const card = (ticketId: string) => sent.find(s => s.ticketId === ticketId && !s.text.startsWith('[superagent input]'))!
  const inputCards = (ticketId: string) => sent.filter(s => s.ticketId === ticketId && s.text.startsWith('[superagent input]'))
  return { h, open, card, inputCards }
}

describe('#1565 follow-up: a ticket\'s turn end reaches the executor', () => {
  it('a turn that took a message without a run midway still ends for the ticket: its slot frees, and a parked ticket comes back for its new input', async () => {
    const f = await fixture()
    // B: its card is taken in turn 1, which ends with the whole agent idle: B is parked, as before.
    const b = await f.open('B')
    f.h.memberInboxClaimed(M, f.card(b.id).messageId, 1)
    f.h.memberIdle(M, undefined, 1)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
    // A takes the one slot: its card is taken in turn 2, and midway the host injects a self-check into that turn.
    const a = await f.open('A')
    f.h.memberInboxClaimed(M, f.card(a.id).messageId, 2)
    f.h.memberInboxClaimed(M, 'selfcheck-1', 2)
    await settle()
    expect(f.h.executor.bindingOf(M)?.ticketId).toBe(a.id)
    // Turn 2 ends with the whole agent idle: that end is A's, and A settles off the slot.
    f.h.memberIdle(M, undefined, 2)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
    // B's new input goes out on the free slot.
    f.h.request('a question for B', b.thread)
    await vi.waitFor(() => expect(f.inputCards(b.id)).toHaveLength(1))
    expect(f.h.store.tickets.get(b.id)!.undelivered).toEqual([])
  })

  it('a turn that another turn followed at once ends when that one starts', async () => {
    const f = await fixture()
    const a = await f.open('A')
    f.h.memberInboxClaimed(M, f.card(a.id).messageId, 1)
    // Turn 2, the seat's own plan, starts right after turn 1: the whole agent never went idle in between.
    f.h.memberInboxClaimed(M, 'plan-1', 2)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
  })

  it('leaves a ticket bound while a turn of its own run still comes: this claim, or its message waiting in the session', async () => {
    const f = await fixture()
    const a = await f.open('A')
    f.h.memberInboxClaimed(M, f.card(a.id).messageId, 1)
    // An Input for A goes out during turn 1 and waits in the session.
    f.h.request('more for A', a.thread)
    await vi.waitFor(() => expect(f.inputCards(a.id)).toHaveLength(1))
    // Turn 2, the seat's own plan, comes first: A goes on, its Input opens a turn of its own.
    f.h.memberInboxClaimed(M, 'plan-1', 2)
    await settle()
    expect(f.h.executor.bindingOf(M)?.ticketId).toBe(a.id)
    // Turn 3 takes that Input in, A's own run: A goes on.
    f.h.memberInboxClaimed(M, f.inputCards(a.id)[0]!.messageId, 3)
    await settle()
    expect(f.h.executor.bindingOf(M)?.ticketId).toBe(a.id)
    // Turn 4, the plan again, right after it: turn 3 ended, and A settles.
    f.h.memberInboxClaimed(M, 'plan-2', 4)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
  })
})
