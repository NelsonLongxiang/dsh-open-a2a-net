// @vitest-environment node
/**
 * #1542: a split part that follows a pull request reports ready again after each review, with the same declaration. Each
 * report used to leave one more pending declaration in the delivery ledger, and at 100 every ready report with a
 * deliverable, from any member, was refused as "delivery ledger unavailable".
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DeliverableBook, DeliveryLedgerFull, PENDING_DELIVERY_LIMIT, type ReadyDelivery } from '../../src/superagent/host/deliverables.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'

const ROOT = 'b1234567000000000000000000000000', PART = 'c1234567000000000000000000000000', OTHER = 'd1234567000000000000000000000000'
const ROOT2 = 'e1234567000000000000000000000000'
const declared = (over: Partial<ReadyDelivery> = {}): ReadyDelivery => ({ deliverableId: ROOT, ticketIds: [ROOT, PART], team: 'primary', memberSession: 'member', seatId: 'seat-one',
  start: '2026-11-25T00:00:00.000Z', at: '2026-11-25T01:00:00.000Z', assignmentId: 'assignment-1', reportingTicket: PART, input: { result: 'PR #41', to: 'owner' }, reworkEvents: [], ...over })
const book = () => new DeliverableBook(join(mkdtempSync(join(tmpdir(), 'sa-repeats-')), 'deliverables.json'))
const shape = (b: DeliverableBook) => b.pendingFor(ROOT).map(p => [p.reportingTicket, p.input.result, p.at])

describe('the delivery ledger keeps one pending copy of a repeated declaration (#1542)', () => {
  it('recovery drops the older copies its reporting ticket made of the same declaration, and nothing else', () => {
    const b = book()
    b.prepare(declared())
    b.prepare(declared({ reportingTicket: OTHER, ticketIds: [ROOT, OTHER], at: '2026-11-25T01:30:00.000Z' }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z', assignmentId: 'assignment-2' }))
    b.prepare(declared({ input: { result: 'PR #41, rebased', to: 'owner' }, at: '2026-11-25T02:30:00.000Z' }))
    b.prepare(declared({ memberSession: 'member-two', at: '2026-11-25T02:45:00.000Z' }))
    b.prepare(declared({ input: { result: 'PR #41', to: 'router' }, at: '2026-11-25T02:50:00.000Z' }))
    b.prepare(declared({ deliverableId: ROOT2, ticketIds: [ROOT2, PART], at: '2026-11-25T02:55:00.000Z' }))
    const last = b.prepare(declared({ at: '2026-11-25T03:00:00.000Z', assignmentId: 'assignment-3' }))
    expect(b.pendingFor(ROOT)).toHaveLength(7)
    b.recover(() => false)
    expect(shape(b)).toEqual([
      [OTHER, 'PR #41', '2026-11-25T01:30:00.000Z'],
      [PART, 'PR #41, rebased', '2026-11-25T02:30:00.000Z'],
      [PART, 'PR #41', '2026-11-25T02:45:00.000Z'],
      [PART, 'PR #41', '2026-11-25T02:50:00.000Z'],
      [PART, 'PR #41', '2026-11-25T03:00:00.000Z'],
    ])
    expect(b.pendingFor(ROOT).map(p => p.memberSession === 'member-two' || p.input.to === 'router')).toEqual([false, false, true, true, false])
    expect(b.pendingFor(ROOT2)).toHaveLength(1)
    expect(b.pendingFor(ROOT).at(-1)!.intentId).toBe(last)
    expect(b.pendingFor(ROOT).at(-1)!.assignmentId).toBe('assignment-3')
    b.recover(() => false)
    expect(b.pendingFor(ROOT)).toHaveLength(5)
  })

  it('recovery keeps the newest witnessed copy, so a ledger a host filled before the fix shrinks', () => {
    const b = book()
    const ids = [1, 2, 3].map(h => b.prepare(declared({ at: `2026-11-25T0${String(h)}:00:00.000Z` })))
    const unwitnessed = b.prepare(declared({ at: '2026-11-25T04:00:00.000Z' }))
    b.recover(p => p.intentId === unwitnessed ? null : false)
    expect(shape(b)).toEqual([[PART, 'PR #41', '2026-11-25T03:00:00.000Z']])
    expect(b.pendingFor(ROOT)[0]!.intentId).toBe(ids[2])
  })

  it('recovery leaves the copies of a root the router has integrated and the host has not projected yet: the integration names them', () => {
    const b = book()
    b.prepare(declared({ at: '2026-11-25T01:00:00.000Z' }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z' }))
    b.prepareIntegration({ root: ROOT, children: [PART, OTHER], declarations: b.pendingFor(ROOT), by: 'router', at: '2026-11-25T05:00:00.000Z',
      input: { result: 'PR #41', to: 'owner' }, text: 'integrated', splitVersion: 'a'.repeat(64) })
    b.recover(() => false)
    expect(b.pendingFor(ROOT)).toHaveLength(2)
    expect(JSON.stringify(b.pendingFor(ROOT))).toBe(JSON.stringify(b.integration(ROOT)!.declarations))
  })

  it('recovery collapses no copies while no verdict proves a witness: a witnessed copy outlives a newer one whose witness never came (review of #1546, B1)', () => {
    const b = book()
    const witnessed = b.prepare(declared({ at: '2026-11-25T01:00:00.000Z' }))
    const unwitnessed = b.prepare(declared({ at: '2026-11-25T02:00:00.000Z' }))
    // The team history cannot be read, so every verdict is false, witnessed or not.
    b.recover(() => false, false)
    expect(b.pendingFor(ROOT).map(p => p.intentId)).toEqual([witnessed, unwitnessed])
    b.recover(p => p.intentId === unwitnessed ? null : false)
    expect(b.pendingFor(ROOT).map(p => p.intentId)).toEqual([witnessed])
  })

  it('the copy recovery keeps carries the rework events of the copies it drops (review of #1546, S2)', () => {
    const b = book()
    b.prepare(declared({ at: '2026-11-25T01:00:00.000Z', reworkEvents: ['return:e1', 'review:t1:h1'] }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z', reworkEvents: ['return:e1'] }))
    b.prepare(declared({ reportingTicket: OTHER, ticketIds: [ROOT, OTHER], at: '2026-11-25T02:30:00.000Z', reworkEvents: ['return:e2'] }))
    b.recover(() => false)
    expect(b.pendingFor(ROOT).map(p => [p.reportingTicket, p.at, p.reworkEvents])).toEqual([
      [PART, '2026-11-25T02:00:00.000Z', ['return:e1', 'review:t1:h1']],
      [OTHER, '2026-11-25T02:30:00.000Z', ['return:e2']],
    ])
  })

  it('the copy recovery keeps keeps its own rework events too, when it has more than the copies it drops (review of #1546, round two, N1)', () => {
    const b = book()
    b.prepare(declared({ at: '2026-11-25T01:00:00.000Z', reworkEvents: ['return:e1'] }))
    b.prepare(declared({ at: '2026-11-25T02:00:00.000Z', reworkEvents: ['return:e1', 'review:t1:h1'] }))
    b.recover(() => false)
    expect(b.pendingFor(ROOT).map(p => [p.at, [...p.reworkEvents].sort()])).toEqual([['2026-11-25T02:00:00.000Z', ['return:e1', 'review:t1:h1']]])
  })

  it('a full ledger refuses with its own error, and only then (review of #1546, N2)', () => {
    const b = book()
    expect(() => b.prepare(declared({ at: 'not a time' }))).toThrow('invalid delivery metadata')
    expect(() => b.prepare(declared({ at: 'not a time' }))).not.toThrow(DeliveryLedgerFull)
    for (let k = 0; k < PENDING_DELIVERY_LIMIT; k++) b.prepare(declared({ input: { result: `PR #41, version ${String(k)}`, to: 'owner' } }))
    expect(() => b.prepare(declared())).toThrow(DeliveryLedgerFull)
  })

  it('recovery completes the copy it kept, with that copy\'s time', () => {
    const b = book()
    b.prepare(declared({ deliverableId: PART, ticketIds: [PART], at: '2026-11-25T01:00:00.000Z' }))
    b.prepare(declared({ deliverableId: PART, ticketIds: [PART], at: '2026-11-25T02:00:00.000Z' }))
    // A single ticket's ready is completed at the next recovery, so its copies only build up while recovery waits.
    b.recover(() => true)
    expect(b.list()).toMatchObject([{ deliverableId: PART, window: { end: '2026-11-25T02:00:00.000Z' }, memberWindow: null }])
  })
})

type Declared = { result: string; to: string }

async function split(prefix: string, members: string[], others: string[] = []) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const home = mkdtempSync(join(tmpdir(), prefix))
  const local = ['router', ...new Set([...members, ...others]), 'observer']
  const deps = { home, canvasTeam: (name: string) => name === 'team' ? { local, remote: [] } : undefined,
    presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
    canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn() {} },
    deliverToSession: () => true, interval: () => () => {}, sessionLoaded: () => true,
    now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }) }
  const h = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  /** One more split on this host, one part per member, as the router's split tool makes it. */
  const open = async (who: string[]): Promise<{ parent: string; parts: string[] }> => {
    const asked = h.request('请分成几项：各写一部分') as { triggerId: string }
    h.pass()
    const made = splitRequest(h, { trigger_id: asked.triggerId, title: '分项工作', scope: '分项工作', reason: 'r', rules: ['deps'], asked: '请分成几项',
      parts: who.map((member, i) => ({ title: `part ${String(i + 1)}`, scope: `scope ${String(i + 1)}`, member })) }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(made.ok).toBe(true)
    for (const [i, member] of who.entries()) await vi.waitFor(() => { expect(h.executor.bindingFor(member, made.parts[i]!)).toBeDefined() })
    return { parent: made.ticket_id, parts: made.parts }
  }
  const out = await open(members)
  /** A second host on the same state, as after a restart. */
  const boot = (): SuperagentHost => {
    const again = new SuperagentHost(deps as never)
    cleanupBeforeTempDirs(() => again.stop())
    return again
  }
  /** The part follows a pull request, so a ready report leaves it open for the next one, as after a failed review. */
  const follow = (i: number): void => { h.engine.bindThread(out.parts[i]!, { source: 'github', id: `fixture/widgets/pull/${String(i + 1)}` } as never, true) }
  const ready = (i: number, deliverable: Declared): Record<string, unknown> => {
    const r = h.report(members[i]!, { state: 'ready', summary: `${members[i]!} ready`, deliverable }, out.parts[i]!) as Record<string, unknown>
    h.pass()
    return r
  }
  return { h, home, boot, open, parent: out.parent, parts: out.parts, follow, ready }
}

describe('a split part that reports the same declaration again (#1542)', () => {
  it('a full ledger whose team history cannot be read says the ledger is unavailable, not full (review of #1546, round two, N1)', async () => {
    const s = await split('repeats-full-unreadable-', ['member', 'member-two'])
    s.follow(0)
    for (let k = 0; k < PENDING_DELIVERY_LIMIT; k++) expect(s.ready(0, { result: `PR #41, version ${String(k)}`, to: 'owner' })).toMatchObject({ ok: true })
    s.h.stop()
    writeFileSync(join(s.home, 'superagent', 'state.json'), '{"version":')
    const unreadable = s.boot()
    expect(unreadable.store.loadError).toBeDefined()
    const refused = unreadable.report('member-two', { state: 'ready', summary: 'member-two ready', deliverable: { result: 'PR #42', to: 'owner' } }, s.parts[1]!) as Record<string, unknown>
    expect(refused).toMatchObject({ ok: false, code: 'deliverable-storage' })
    expect(String(refused.error)).toContain('delivery ledger unavailable')
    expect(String(refused.error)).not.toContain('full')
    unreadable.stop()
  })

  it('keeps every copy while the team history cannot be read, so the witnessed one outlives a copy whose witness never came (review of #1546, B1)', async () => {
    const s = await split('repeats-unreadable-', ['member', 'member-two'])
    s.follow(0)
    expect(s.ready(1, { result: 'PR #42', to: 'owner' })).toMatchObject({ ok: true })
    for (let k = 0; k < 2; k++) expect(s.ready(0, { result: 'PR #41', to: 'owner' })).toMatchObject({ ok: true })
    const witnessed = s.h.deliverables.pendingFor(s.parent).find(p => p.reportingTicket === s.parts[0])!
    // The host stops between writing a third ready's intent and committing its witness.
    const { intentId: _witnessed, ...again } = witnessed
    s.h.deliverables.prepare({ ...again, at: new Date(Date.parse(witnessed.at) + 60_000).toISOString() })
    s.h.stop()
    const state = join(s.home, 'superagent', 'state.json')
    const good = readFileSync(state, 'utf8')
    writeFileSync(state, '{"version":')
    const unreadable = s.boot()
    expect(unreadable.store.loadError).toBeDefined()
    expect(unreadable.deliverables.pendingFor(s.parent).map(p => p.reportingTicket)).toEqual([s.parts[1], s.parts[0], s.parts[0]])
    unreadable.stop()
    writeFileSync(state, good)
    const repaired = s.boot()
    expect(repaired.store.loadError).toBeUndefined()
    expect(repaired.deliverables.pendingFor(s.parent).map(p => [p.reportingTicket, p.input.result])).toEqual([[s.parts[1], 'PR #42'], [s.parts[0], 'PR #41']])
    expect(repaired.deliverables.pendingFor(s.parent)[1]!.intentId).toBe(witnessed.intentId)
  })

  it('holds one pending declaration however often it reports ready', async () => {
    const s = await split('repeats-host-', ['member', 'member-two'])
    s.follow(0)
    expect(s.ready(1, { result: 'PR #42', to: 'owner' })).toMatchObject({ ok: true })
    for (let k = 0; k < 3; k++) expect(s.ready(0, { result: 'PR #41', to: 'owner' })).toMatchObject({ ok: true })
    const pending = s.h.deliverables.pendingFor(s.parent)
    expect(pending.map(p => [p.reportingTicket, p.input.result])).toEqual([[s.parts[1], 'PR #42'], [s.parts[0], 'PR #41']])
    // The copy kept is the latest report's.
    expect(Date.parse(pending[1]!.at)).toBeGreaterThan(Date.parse(pending[0]!.at))
  })

  it('a full ledger refuses a ready report saying it is full and, by who settles them, what fills it, not that it is unavailable', async () => {
    const s = await split('repeats-full-', ['member', 'member-two'], ['member-three', 'member-four'])
    /** A split of member-three's and member-four's parts, each declaring its own result: completed and conflicting. */
    const conflicting = async (name: string): Promise<string> => {
      const t = await s.open(['member-three', 'member-four'])
      for (const [i, member] of ['member-three', 'member-four'].entries()) {
        expect(s.h.report(member, { state: 'ready', summary: `${member} ready`, deliverable: { result: `${name} part ${String(i + 1)}`, to: 'owner' } }, t.parts[i]!)).toMatchObject({ ok: true })
        s.h.pass()
      }
      expect(s.h.store.tickets.get(t.parent)?.ended?.outcome).toBe('completed')
      return t.parent
    }
    const waiting = await conflicting('waits for the router')
    const integrated = await conflicting('integrated')
    // Two members' parts: the router integrates it. Its result is out, so the record keeps the declarations for R5 and they hold
    // no slot (#1550).
    expect(s.h.integrateDeliveryResult('router', integrated, { result: 'combined', to: 'owner' }, 'Integrated both parts')).toMatchObject({ ok: true })
    s.h.pass()
    expect(s.h.deliverables.integration(integrated)).toBeDefined()
    // Review of #1546, round two, S1: a conflicting split whose formal result the router sent as a plain result reply has no
    // health row and nothing the router can integrate, so its declarations leave the ledger (#1550).
    const settled = await conflicting('settled')
    const reply = s.h.engine.reply({ purpose: 'result', ticketId: settled, text: 'Both parts are done' } as never) as { id: string }
    s.h.pass()
    expect(s.h.store.messages.get(reply.id)?.status).toBe('sent')
    // Round two, N1 (A9, A10): a split whose parent retention archived while its parts stay.
    const archived = await conflicting('archived')
    s.h.store.prune({ tickets: [archived], triggers: [], decisions: [], outbox: [] } as never)
    expect(s.h.store.tickets.get(archived)).toBeUndefined()
    // Review of #1546, round three, N1: a split whose ancestry cannot be read (made so below, once the ledger is full).
    const unreadable = await conflicting('unreadable')
    const rows = (): Array<string | undefined> => (s.h.health() as Array<{ code: string; ticketId?: string }>).filter(p => p.code === 'deliverable-conflict').map(p => p.ticketId)
    expect(rows()).toEqual([waiting, unreadable])
    s.follow(0)
    const open = PENDING_DELIVERY_LIMIT - 6
    for (let k = 0; k < open; k++) expect(s.ready(0, { result: `PR #41, version ${String(k)}`, to: 'owner' })).toMatchObject({ ok: true })
    expect(s.h.deliverables.pendingFor(s.parent)).toHaveLength(open)
    const host = s.h as unknown as { deliveryRoot: (id: string) => string }
    const original = host.deliveryRoot.bind(s.h)
    const ancestry = vi.spyOn(host, 'deliveryRoot').mockImplementation((id: string) => { const root = original(id); if (root === unreadable) throw new Error('split ancestry cycle'); return root })
    expect(rows()).toEqual([waiting])
    const refused = s.ready(1, { result: 'PR #42', to: 'owner' })
    ancestry.mockRestore()
    expect(refused).toMatchObject({ ok: false, code: 'deliverable-storage' })
    expect(refused.error).toBe(`the delivery ledger is full: ${String(PENDING_DELIVERY_LIMIT)} final-delivery declarations wait (`
      + `${String(open)} wait for their split's parent ticket to complete, as its members complete their parts; `
      + '2 wait for the router to integrate their completed split (team health lists each such split as deliverable-conflict); '
      + '4 belong to splits integrated already, whose parent is archived, or whose ancestry cannot be read: they leave once the integrated result is delivered or state retention archives the split); '
      + 'report not accepted. Report again once some of them are settled')
    expect(s.h.deliverables.pendingFor(integrated)).toEqual([])
    expect(s.h.deliverables.pendingFor(settled)).toEqual([])
    // The same report without a deliverable is not held up by the ledger.
    expect(s.h.report('member-two', { state: 'working', summary: 'still on it' }, s.parts[1]!)).toMatchObject({ ok: true })
  })

  it('makes the row of a split whose declarations agree, even with its result taken as settled (#1550)', async () => {
    const s = await split('repeats-agree-', ['member', 'member-two'], ['member-three', 'member-four'])
    const t = await s.open(['member-three', 'member-four'])
    // Only a split whose declarations differ leaves the ledger once its result is settled: this one has a row to make.
    const settled = vi.spyOn(s.h as unknown as { deliveryResultSettled: () => boolean }, 'deliveryResultSettled').mockReturnValue(true)
    expect(s.h.report('member-three', { state: 'ready', summary: 'member-three ready', deliverable: { result: 'agreed.md', to: 'owner' } }, t.parts[0]!)).toMatchObject({ ok: true })
    s.h.pass()
    expect(s.h.report('member-four', { state: 'ready', summary: 'member-four ready' }, t.parts[1]!)).toMatchObject({ ok: true })
    s.h.pass()
    settled.mockRestore()
    expect(s.h.store.tickets.get(t.parent)?.ended?.outcome).toBe('completed')
    expect(s.h.deliverables.forTicket(t.parent).map(r => r.result)).toEqual(['agreed.md'])
  })
})
