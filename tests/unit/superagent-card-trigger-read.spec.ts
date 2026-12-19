// @vitest-environment node
/**
 * #1261: a host queues each followup for its own turn. The messages already waiting when a ticket's assignment card goes out
 * travel in that card, so the turn that takes the card in has them; they count as delivered with it and as read once it is
 * taken in, and a ticket that then ends keeps them instead of handing them back to be routed to it again. Public host APIs only.
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'

const R = 'session-a0000000aaaa5555', M = 'session-b1111111bbbb6666'
const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise<void>(r => setImmediate(r)) }
// A report counts what was read strictly before it.
const later = (): Promise<void> => new Promise<void>(r => setTimeout(r, 10))
// Host persistence fsyncs can exceed the default 1s waitFor under parallel load (#1044).
const WAIT = { timeout: 10_000 }
const BUDGET = 20_000

/** When the member's session takes an assignment card in, relative to that card's send. */
type Claim = 'during-send' | 'after-send' | 'never'
type Input = { kind: string; triggerId?: string; deliveredTo?: string; readAt?: string | null }

async function team(opts: { prepare?: () => Promise<{ ok: boolean; output: string }> } = {}) {
  const sent: string[] = []
  let claim: Claim = 'during-send'
  let onCard: () => void = () => {}
  let h: SuperagentHost
  // The member's own workspace: the host makes each ticket's a2a-tickets/<month>/<id> directory in it (#1420 A).
  const workspace = mkdtempSync(join(tmpdir(), 'card-read-ws-'))
  h = new SuperagentHost({
    home: mkdtempSync(join(tmpdir(), 'card-read-')), canvasTeam: () => ({ local: [R, M], remote: [] }),
    logger: { info() {}, warn() {} }, interval: () => () => {}, memberTurn: () => ({ quiet: true, text: '' }),
    ...(opts.prepare !== undefined ? { workspaceOf: () => workspace, runPrepare: opts.prepare } : {}),
    deliverToSession: ((id: string, text: string) => {
      if (id !== M) return true
      sent.push(text)
      // Only the first queued message starts the turn: an input card queued behind the assignment card waits for the next one.
      if (text.startsWith('[superagent assignment]')) { if (claim === 'during-send') h.memberClaimed(M); onCard() }
      return true
    }) as never,
  })
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'fixture', router: R, maxConcurrent: 1, ...(opts.prepare !== undefined ? { prepare: { command: 'p', timeoutMinutes: 1 } } : {}) }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('do the first thing') as { triggerId: string; thread: string }
  h.pass()
  const out = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 'A', scope: 'synthetic fixture', reason: 'test owner request' }) as { ok: boolean; ticket_id: string }
  expect(out.ok).toBe(true)
  const ticket = () => h.store.tickets.get(out.ticket_id)!
  const cards = () => sent.filter(t => t.startsWith('[superagent assignment]'))
  const inputCards = () => sent.filter(t => t.startsWith('[superagent input]'))
  const carded = async (n: number) => {
    await vi.waitFor(() => {
      expect(cards()).toHaveLength(n)
      expect(h.executor.bindingOf(M)?.card).toBeUndefined()
      expect(ticket().assignments.at(-1)!.state).toBe('running')
    }, WAIT)
    await settle()
  }
  const ready = async () => {
    await later()
    expect(h.report(M, { state: 'ready', summary: 'done' }, out.ticket_id)).toMatchObject({ ok: true })
    h.memberIdle(M)
    h.pass()
    await settle()
  }
  const followUp = (text: string): string => (h.request(text, asked.thread) as { triggerId: string }).triggerId
  const input = (triggerId: string) => ticket().inputs.filter(i => (i as Input).triggerId === triggerId && i.kind === 'trigger').at(-1) as Input | undefined
  /** Whether the ticket still holds a message: one it lets go of is routed again. */
  const held = (triggerId: string) => h.store.triggers.disposition(triggerId)?.fanout.includes(out.ticket_id)
  return { h, ticket, cards, inputCards, carded, ready, followUp, input, held, claimAs: (next: Claim) => { claim = next }, onCard: (hook: () => void) => { onCard = hook } }
}

/** A ticket that finished once, and whose person then wrote again: it resumes with that message waiting. */
async function resumed(claim: Claim) {
  const f = await team()
  await f.carded(1)
  await f.ready()
  expect(f.ticket().ended).toBeDefined()
  f.claimAs(claim)
  const more = f.followUp('now do the second thing')
  await f.carded(2)
  return { ...f, more }
}

describe('#1261 messages waiting when the assignment card goes out', () => {
  it('a resumed ticket: the card carries the new message; no second card is queued behind it', async () => {
    const f = await resumed('during-send')
    expect(f.cards()[1]).toContain('now do the second thing')
    expect(f.cards()[1]).toContain(f.more)
    expect(f.inputCards()).toHaveLength(0)
    expect(f.ticket().undelivered).toEqual([])
    expect(f.input(f.more)!.deliveredTo).toBe(f.ticket().assignments.at(-1)!.id)
  }, BUDGET)

  for (const claim of ['during-send', 'after-send'] as const) {
    it(`the member takes the card in ${claim} and reports ready in that turn: read, kept, not resumed again`, async () => {
      const f = await resumed(claim === 'during-send' ? 'during-send' : 'never')
      if (claim === 'after-send') f.h.memberClaimed(M)
      expect(typeof f.input(f.more)!.readAt).toBe('string')
      await f.ready()
      expect(f.ticket().ended).toBeDefined()
      expect(f.held(f.more)).toBe(true)
      expect(f.ticket().assignments).toHaveLength(2)
      expect(f.cards()).toHaveLength(2)
    }, BUDGET)
  }

  it('a card the member has not taken in leaves its messages delivered and unread', async () => {
    const f = await resumed('never')
    expect(f.input(f.more)!.deliveredTo).toBe(f.ticket().assignments.at(-1)!.id)
    expect(f.input(f.more)!.readAt).toBeNull()
  }, BUDGET)

  it('a message that arrives after the card went out still goes as an input card, unread until taken in', async () => {
    const f = await resumed('during-send')
    const third = f.followUp('and a third thing')
    await settle()
    expect(f.inputCards()).toHaveLength(1)
    expect(f.inputCards()[0]).toContain('and a third thing')
    expect(f.input(third)!.readAt).toBeNull()
  }, BUDGET)

  it('a prepared ticket: a message that arrives while preparing waits for the card and travels in it', async () => {
    let release: () => void = () => {}
    const f = await team({ prepare: () => new Promise(resolve => { release = () => resolve({ ok: true, output: '' }) }) })
    await vi.waitFor(() => expect(f.ticket().assignments.at(-1)!.state).toBe('running'), WAIT)
    const more = f.followUp('one more while preparing')
    await settle()
    expect(f.inputCards()).toHaveLength(0)
    expect(f.cards()).toHaveLength(0)
    release()
    await f.carded(1)
    expect(f.cards()[0]).toContain('one more while preparing')
    expect(f.inputCards()).toHaveLength(0)
    expect(typeof f.input(more)!.readAt).toBe('string')
    await f.ready()
    expect(f.held(more)).toBe(true)
    expect(f.ticket().assignments).toHaveLength(1)
  }, BUDGET)

  it('a prepared ticket: a message that arrives while the card is being sent goes out right after it', async () => {
    let release: () => void = () => {}
    const f = await team({ prepare: () => new Promise(resolve => { release = () => resolve({ ok: true, output: '' }) }) })
    await vi.waitFor(() => expect(f.ticket().assignments.at(-1)!.state).toBe('running'), WAIT)
    f.onCard(() => { f.onCard(() => {}); f.followUp('sent while the card was on its way') })
    release()
    await f.carded(1)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(1), WAIT)
    expect(f.cards()[0]).not.toContain('sent while the card was on its way')
    expect(f.inputCards()[0]).toContain('sent while the card was on its way')
  }, BUDGET)
})
