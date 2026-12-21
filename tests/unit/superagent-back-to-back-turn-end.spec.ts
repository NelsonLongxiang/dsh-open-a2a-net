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

/**
 * @param claimInside the session takes M's message into a new turn inside the delivery call, as an idle DSH session does.
 * @param throwInputs the session deliverer reports an Input's id, then throws, as when followup fails before it gets in.
 */
async function fixture(claimInside = false, throwInputs = false) {
  const home = mkdtempSync(join(tmpdir(), 'turn-end-'))
  const sent: Array<{ text: string; messageId: string; ticketId?: string; run?: string }> = []
  let seq = 0, turn = 0
  const h = new SuperagentHost({
    home, canvasTeam: () => ({ local: [R, M], remote: [] }), logger: { info() {}, warn() {} }, interval: () => () => {},
    memberTurn: () => ({ quiet: true, text: '' }),
    deliverToSession: ((id: string, text: string, meta?: { ticketId: string; run?: string }, options?: { onMessageId?: (messageId: string) => void }) => {
      const messageId = `msg-${String(++seq)}`
      if (id === M) sent.push({ text, messageId, ...(meta !== undefined ? { ticketId: meta.ticketId, run: meta.run } : {}) })
      options?.onMessageId?.(messageId)
      if (throwInputs && id === M && text.startsWith('[superagent input]')) throw new Error('followup failed before the message got in')
      if (claimInside && id === M) h.memberInboxClaimed(M, messageId, ++turn)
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

  it('an idle session that takes the message in before the delivery call returns still ends the ticket\'s turn (#1602)', async () => {
    const f = await fixture(true)
    // A's card goes to an idle session, which takes it into turn 1 inside the call; turn 1's end parks A.
    const a = await f.open('A')
    f.h.memberIdle(M, undefined, 1)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
    // A's new input comes back on the free slot and is taken into turn 2 the same way; turn 2's end parks A again.
    f.h.request('a question for A', a.thread)
    await vi.waitFor(() => expect(f.inputCards(a.id)).toHaveLength(1))
    expect(f.h.executor.bindingOf(M)?.ticketId).toBe(a.id)
    f.h.memberIdle(M, undefined, 2)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
  })

  it('work a served team host sends, taken in inside its delivery, is read and ends for its run on the team host (#1602)', async () => {
    const posts: Array<{ op: unknown; run: unknown }> = []
    let host: SuperagentHost | undefined
    host = new SuperagentHost({
      home: mkdtempSync(join(tmpdir(), 'turn-end-served-')), canvasTeam: () => undefined, logger: { info() {}, warn() {} }, interval: () => () => {},
      memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
      localSessionOf: (handle: string) => handle === 'dsh/m-remote' ? M : undefined, handleOf: (id: string) => id === M ? 'dsh/m-remote' : id,
      deliverToSession: ((id: string, _text: string, _meta: unknown, options?: { onMessageId?: (messageId: string) => void }) => {
        options?.onMessageId?.('served-1')
        host!.memberInboxClaimed(id, 'served-1', 1)
        return { ok: true, messageId: 'served-1' }
      }) as never,
      signedPost: async (_url: string, _path: string, body: { op: unknown; report?: { run_id?: unknown } }) => { posts.push({ op: body.op, run: body.report?.run_id }); return { ok: true } },
    } as never)
    cleanupBeforeTempDirs(() => host!.stop())
    expect(host.serveTeam({ url: 'http://team-host', canvas: 'dsh/canvas/team', key: 'team-key' }, [M], () => true)).toEqual({ ok: true })
    expect(host.assignedWork('assign', 'dsh/m-remote', 'team-key', '[superagent assignment] ticket t-rem', 'run-9', 't-rem')).toEqual({ ok: true })
    host.memberIdle(M, undefined, 1)
    expect(posts).toEqual([{ op: 'read', run: 'run-9' }, { op: 'idle', run: 'run-9' }])
  })

  it('a card an idle session took in inside the call, followed at once by the seat\'s own plan, still ends for the ticket (#1603 review)', async () => {
    const f = await fixture(true)
    await f.open('A')
    // Turn 2, the seat's own plan, starts right after turn 1 took A's card in: turn 1's end is A's, and A settles.
    f.h.memberInboxClaimed(M, 'plan-1', 2)
    await vi.waitFor(() => expect(f.h.executor.bindingOf(M)).toBeUndefined())
  })

  it('an Input whose delivery throws after its id was reported leaves no binding behind (#1603 review)', async () => {
    const f = await fixture(false, true)
    const a = await f.open('A')
    f.h.memberInboxClaimed(M, f.card(a.id).messageId, 1)
    f.h.request('more for A', a.thread)
    await vi.waitFor(() => expect(f.inputCards(a.id).length).toBeGreaterThan(0))
    // The card was claimed and the Input never got in: no message of A's run is waiting in the session.
    expect(f.h.inMemoryCacheSizes().deliveredMessageRuns).toBe(0)
  })

  for (const outcome of ['refused', 'thrown'] as const) {
    it(`served work whose delivery is ${outcome} after its id was reported leaves the run's turn end to be told (#1603 review)`, () => {
      const posts: Array<{ op: unknown; run: unknown }> = []
      let next = { id: 'a-1', fail: false }
      let host: SuperagentHost | undefined
      host = new SuperagentHost({
        home: mkdtempSync(join(tmpdir(), 'turn-end-served-fail-')), canvasTeam: () => undefined, logger: { info() {}, warn() {} }, interval: () => () => {},
        memberTurn: () => ({ quiet: true, text: '' }), sessionName: (id: string) => id,
        localSessionOf: (handle: string) => handle === 'dsh/m-remote' ? M : undefined, handleOf: (id: string) => id === M ? 'dsh/m-remote' : id,
        deliverToSession: ((_id: string, _text: string, _meta: unknown, options?: { onMessageId?: (messageId: string) => void }) => {
          options?.onMessageId?.(next.id)
          if (next.fail && outcome === 'thrown') throw new Error('followup failed before the message got in')
          return next.fail ? { ok: false } : { ok: true, messageId: next.id }
        }) as never,
        signedPost: async (_url: string, _path: string, body: { op: unknown; report?: { run_id?: unknown } }) => { posts.push({ op: body.op, run: body.report?.run_id }); return { ok: true } },
      } as never)
      cleanupBeforeTempDirs(() => host!.stop())
      expect(host.serveTeam({ url: 'http://team-host', canvas: 'dsh/canvas/team', key: 'team-key' }, [M], () => true)).toEqual({ ok: true })
      expect(host.assignedWork('assign', 'dsh/m-remote', 'team-key', '[superagent assignment] ticket t-rem', 'run-9', 't-rem')).toEqual({ ok: true })
      host.memberInboxClaimed(M, 'a-1', 1)
      next = { id: 'i-1', fail: true }
      const input = (): unknown => host!.assignedWork('input', 'dsh/m-remote', 'team-key', '[superagent input] more', 'run-9', 't-rem')
      if (outcome === 'thrown') expect(input).toThrow()
      else expect(input()).toEqual({ ok: false })
      // Turn 2, the seat's own plan, follows turn 1 at once (#1565 follow-up): turn 1's end is run-9's.
      host.memberInboxClaimed(M, 'plan-1', 2)
      expect(posts.filter(p => p.op === 'idle')).toEqual([{ op: 'idle', run: 'run-9' }])
    })
  }
})
