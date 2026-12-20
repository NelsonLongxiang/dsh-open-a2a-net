// @vitest-environment node
/**
 * #1142: while a member has not taken the last Input card of its ticket in, new Inputs wait and go out as one card when it
 * does. A member's queue then holds at most one untaken Input card per ticket. Public host APIs and synthetic tasks only.
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'

const R = 'session-a0000000aaaa3333', M = 'session-b1111111bbbb4444'
const tick = (): Promise<void> => new Promise<void>(r => setImmediate(r))
const settle = async (): Promise<void> => { for (let i = 0; i < 6; i++) await tick() }

async function fixture(opts: { refuse?: () => boolean; quiet?: boolean; hold?: (release: (ok: boolean) => void) => void; seasoned?: boolean; queued?: () => number; steered?: () => number; busy?: () => boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'input-coalesce-'))
  if (opts.seasoned === true) {
    // A seat that released a delivered slot before (#965): reads without a run no longer count as its claims.
    mkdirSync(join(home, 'superagent'), { recursive: true })
    writeFileSync(join(home, 'superagent', 'executor.json'), JSON.stringify({ bindings: [], parked: [], repos: {}, consumedRuns: {
      'run-old': { kind: 'delivery-release', ticketId: 'ticket-old', assignmentId: 'assignment-old', member: M, operationId: 'op-old', at: '2026-12-01T00:00:00.000Z' } } }))
  }
  const sent: string[] = []
  const h = new SuperagentHost({
    home, canvasTeam: () => ({ local: [R, M], remote: [] }), logger: { info() {}, warn() {} }, interval: () => () => {},
    memberTurn: () => ({ quiet: opts.quiet === true, text: '' }),
    deliverToSession: ((id: string, text: string) => {
      if (id !== M) return true
      if (text.startsWith('[superagent input]') && opts.refuse?.() === true) return false
      sent.push(text)
      if (text.startsWith('[superagent input]') && opts.hold !== undefined) return new Promise<boolean>(resolve => { opts.hold!(resolve) })
      return true
    }) as never,
    ...(opts.queued !== undefined ? { seatQueues: (id: string) => id === M ? { queued: opts.queued!(), steered: opts.steered?.() ?? 0 } : undefined } : {}),
    ...(opts.busy !== undefined ? { sessionBusy: (id: string) => id === M ? opts.busy!() : undefined } : {}),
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
  const note = async (text: string) => { h.noteAs(out.ticket_id, text, 'host'); h.pass(); await settle() }
  return { h, inputCards, ticket, delivered, followUp, note }
}

describe('#1142 one untaken Input card per ticket in a member\'s queue', () => {
  it('a seat whose reads carry no run gets the held Inputs once its queue is empty (#1565)', async () => {
    let queued = 1
    const f = await fixture({ seasoned: true, queued: () => queued })
    await f.followUp('first')
    await f.followUp('second')
    expect(f.inputCards()).toHaveLength(1)
    // Its own schedule starts its turns: reads with no run, which are not its claims; while the card waits, nothing more goes.
    f.h.memberClaimed(M)
    await settle()
    expect(f.inputCards()).toHaveLength(1)
    queued = 0
    f.h.memberClaimed(M)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    expect(f.inputCards()[1]).toContain('second')
    // A read under a run that is not its binding's re-checks the same way.
    queued = 1
    await f.followUp('third')
    expect(f.inputCards()).toHaveLength(2)
    queued = 0
    f.h.memberClaimed(M, 'run-old')
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(3))
    expect(f.ticket().undelivered).toEqual([])
  })

  it('a queue the host can read decides alone: a claim while the card still waits there sends nothing more (review of #1567, N1)', async () => {
    let queued = 1
    const f = await fixture({ queued: () => queued })
    await f.followUp('first')
    await f.followUp('second')
    expect(f.inputCards()).toHaveLength(1)
    // A new seat's read counts as its claim, here of its own plan message, while the first card still waits in its queue.
    f.h.memberClaimed(M)
    await settle()
    expect(f.inputCards()).toHaveLength(1)
    queued = 0
    f.h.memberClaimed(M)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    expect(f.inputCards()[1]).toContain('second')
    expect(f.ticket().undelivered).toEqual([])
  })

  it('only a card that may still wait holds the next Input back: a steered message or an idle seat\'s queue does not (review of #1577, B1)', async () => {
    let queued = 0, steered = 1, busy = true
    const f = await fixture({ queued: () => queued, steered: () => steered, busy: () => busy })
    await f.followUp('first')
    // A running seat: an Input card goes only to its next turn, so a message steered into this turn holds nothing back.
    await f.followUp('second')
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    // A message waits in its next-turn queue: the next card waits until that is taken in (review of #1577, round two).
    queued = 1; steered = 0
    await f.followUp('held')
    expect(f.inputCards()).toHaveLength(2)
    // An idle seat (its stop kept its queue, or a message was inserted without waking it) is woken by the card and takes
    // its queue in order: the next card goes, also while the last one still waits there.
    busy = false; queued = 2; steered = 0
    await f.followUp('third')
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(3))
    expect(f.inputCards()[2]).toContain('held')
    expect(f.inputCards()[2]).toContain('third')
    expect(f.ticket().undelivered).toEqual([])
  })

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

  it('notes only (nothing for inputsRead to mark): the second card goes out on the claim itself, and only on it', async () => {
    const f = await fixture()
    await f.note('note A')
    expect(f.inputCards()).toHaveLength(1)
    await f.note('note B')
    await f.note('note C')
    // Held while the first card is in the queue, however long we wait.
    for (let i = 0; i < 5; i++) await settle()
    expect(f.inputCards()).toHaveLength(1)
    expect(f.ticket().undelivered).toHaveLength(2)
    // The claim is the only event: nothing else (no turn end, no trigger read, no new Input) happens before the second card.
    f.h.memberClaimed(M)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    expect(f.inputCards()[1]).toContain('note B')
    expect(f.inputCards()[1]).toContain('note C')
    expect(f.inputCards()[1]).not.toContain('note A')
    expect(f.ticket().undelivered).toEqual([])
  })
})

describe('#1142 a held Input closes the delivery pass it arrived in', () => {
  it('an Input arriving while the first card is on its way is held; a quiet turn end in between neither parks the ticket nor loses the held Input', async () => {
    const releases: Array<(ok: boolean) => void> = []
    const f = await fixture({ quiet: true, hold: release => { releases.push(release) } })
    await f.followUp('first')
    await vi.waitFor(() => expect(releases).toHaveLength(1))
    // Arrives while the first card is still being delivered: queued behind it (deliverAgain), then held once it lands.
    await f.followUp('second')
    // The member's turn ends while the first card is in flight; the claim it made came before that card.
    f.h.memberIdle(M)
    releases[0]!(true)
    for (let i = 0; i < 6; i++) await settle()
    expect(f.inputCards()).toHaveLength(1)
    expect(f.ticket().undelivered).toHaveLength(1)
    // Not parked, not reported away: the assignment still runs and the member still holds the ticket.
    expect(f.ticket().assignments.at(-1)!.state).toBe('running')
    expect(f.h.executor.bindingOf(M)?.ticketId).toBe(f.ticket().id)
    f.h.memberClaimed(M)
    await vi.waitFor(() => expect(f.inputCards()).toHaveLength(2))
    releases[1]!(true)
    await vi.waitFor(() => expect(f.ticket().undelivered).toEqual([]))
    expect(f.inputCards()[1]).toContain('second')
  })
})
