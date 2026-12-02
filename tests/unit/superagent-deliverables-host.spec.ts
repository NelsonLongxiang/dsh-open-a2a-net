// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
vi.mock('node:fs', async importOriginal => { const actual = await importOriginal<typeof import('node:fs')>(); return { ...actual, renameSync: vi.fn(actual.renameSync) } })
import { readFileSync, renameSync } from 'node:fs'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { routeItem } from '../../src/superagent/host/tools.ts'
import type { Ticket } from '../../src/superagent/upstream/dsh-superagent/src/core/index.ts'

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'delivery-host-'))
  let tick = 0
  const deps = { home, canvasTeam: (name: string) => name === 'team' ? { local: ['router', 'member'], remote: [] } : undefined,
    canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn() {} }, deliverToSession: () => true, interval: () => () => {},
    now: () => new Date(Date.parse('2026-11-25T00:00:00Z') + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }) }
  const h = new SuperagentHost(deps as never)
  cleanupBeforeTempDirs(() => h.stop())
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const open = async () => {
    const asked = h.request('Produce a usable result') as { triggerId: string }
    h.pass()
    const routed = routeItem(h, { trigger_id: asked.triggerId, kind: 'accept', title: 'result', scope: 'single result', reason: 'owner asked' } as never) as { ticket_id: string }
    await vi.waitFor(() => { expect(h.executor.bindingFor('member', routed.ticket_id)).toBeDefined() })
    return routed.ticket_id
  }
  return { h, home, open, deps }
}
const delivery = { result: 'final.md', to: 'owner' }
describe('delivery integration uses actual accepted engine reports', () => {
  it('does not change the ticket on a non-ready declaration, and creates one row on accepted ready', async () => {
    const f = await fixture(), id = await f.open()
    const before = f.h.store.tickets.get(id)
    expect(f.h.report('member', { state: 'progress', summary: 'not delivered', deliverable: delivery }, id)).toMatchObject({ ok: false, code: 'deliverable' })
    expect(f.h.store.tickets.get(id)).toEqual(before)
    expect(f.h.report('stranger', { state: 'ready', summary: 'not mine', deliverable: delivery }, id)).toMatchObject({ ok: false })
    expect(f.h.report('member', { state: 'ready', summary: 'usable final result', deliverable: delivery }, id)).toMatchObject({ ok: true, deliverable: { deliverableId: id, rework: 0 } })
    expect(f.h.deliverableRows()).toMatchObject([{ deliverableId: id, displayId: 'TeamLabel-' + id.slice(0, 8), memberSession: 'member', team: 'fixture/canvas/team', windowScope: 'delivery-lifecycle' }])
    expect(JSON.parse(readFileSync(join(f.home, 'superagent', 'deliverables.json'), 'utf8')).rows).toHaveLength(1)
    expect(f.h.report('member', { state: 'ready', summary: 'replayed result', deliverable: delivery }, id)).toMatchObject({ ok: false })
    expect(f.h.deliverableRows()).toHaveLength(1)
  })
  it('does not register a ready report that omits the final-delivery declaration', async () => {
    const f = await fixture(), id = await f.open()
    expect(f.h.report('member', { state: 'ready', summary: 'review/pickup intermediate only' }, id)).toMatchObject({ ok: true })
    expect(f.h.deliverableRows()).toEqual([])
  })
  it('does not count a repeated accepted ready on a PR-following ticket as rework', async () => {
    const f = await fixture(), id = await f.open()
    f.h.store.atomic(() => { const t = f.h.store.tickets.get(id)!; t.follows = [{ thread: 'github:fixture/pr/1', own: true }]; f.h.store.tickets.save(t) })
    expect(f.h.report('member', { state: 'ready', summary: 'final, awaiting PR', deliverable: delivery }, id)).toMatchObject({ ok: true })
    const first = f.h.deliverableRows()
    expect(f.h.report('member', { state: 'ready', summary: 'same result again', deliverable: delivery }, id)).toMatchObject({ ok: true })
    expect(f.h.deliverableRows()).toEqual(first)
  })
  it('counts only verified FAIL after a previous delivery and consumes each review event once', async () => {
    const f = await fixture(), id = await f.open()
    f.h.store.atomic(() => { const t = f.h.store.tickets.get(id)!; t.follows = [{ thread: 'github:fixture/pr/1', own: true }]; f.h.store.tickets.save(t) })
    f.h.report('member', { state: 'ready', summary: 'first', deliverable: delivery }, id)
    const at = new Date(Date.parse(f.h.deliverableRows()[0]!.window.end) + 1).toISOString()
    const reviews = (f.h as unknown as { reviews: { list: () => unknown[] } }).reviews
    const mocked = vi.spyOn(reviews, 'list').mockReturnValue([{ thread: 'review', ticketId: id, task: 'review-one', head: 'head-one', verdict: { checked: 'unverified', pass: false, at } }])
    f.h.report('member', { state: 'ready', summary: 'not a checked fail', deliverable: delivery }, id)
    expect(f.h.deliverableRows()[0]!.rework).toBe(0)
    mocked.mockReturnValue([{ thread: 'review', ticketId: id, task: 'review-one', head: 'head-one', verdict: { checked: 'verified', pass: false, at } }])
    f.h.report('member', { state: 'ready', summary: 'actual revised result', deliverable: delivery }, id)
    expect(f.h.deliverableRows()[0]!.rework).toBe(1)
    f.h.report('member', { state: 'ready', summary: 'same revision again', deliverable: delivery }, id)
    expect(f.h.deliverableRows()[0]!.rework).toBe(1)
  })
  it('keeps a pending row recoverable across host restart after the ticket report persisted', async () => {
    const f = await fixture(), id = await f.open(), binding = f.h.executor.bindingFor('member', id)!
    const t = f.h.store.tickets.get(id)!, assignment = t.assignments.find(a => a.id === binding.assignmentId)!
    const intent = f.h.deliverables.prepare({ deliverableId: id, ticketIds: [id], team: 'primary', memberSession: 'member', seatId: 'seat', start: assignment.createdAt, at: t.updatedAt, assignmentId: binding.assignmentId, reportingTicket: id, input: delivery, reworkEvents: [] })
    f.h.store.atomic(() => { const accepted = f.h.engine.report(id, { state: 'ready', summary: 'accepted before crash' }); accepted.inputs.push({ id: 'deliverable-intent:' + intent, kind: 'note', text: 'Accepted final-delivery declaration', at: accepted.updatedAt }); f.h.store.tickets.save(accepted) })
    await f.h.stop()
    const restored = new SuperagentHost(f.deps as never)
    cleanupBeforeTempDirs(() => restored.stop())
    expect(restored.deliverableRows()).toMatchObject([{ deliverableId: id, result: 'final.md' }])
  })
  it('recovers Host.report after its actual ledger-completion rename failed, without replaying the engine report', async () => {
    const f = await fixture(), id = await f.open()
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    let ledgerSaves = 0
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (String(to).endsWith('deliverables.json') && ++ledgerSaves === 2) throw Error('completion rename failed')
      return actual.renameSync(from, to)
    })
    try {
      expect(f.h.report('member', { state: 'ready', summary: 'accepted final', deliverable: delivery }, id)).toMatchObject({ ok: true, deliveryUnconfirmed: true })
    } finally { vi.mocked(renameSync).mockImplementation(actual.renameSync) }
    expect(f.h.store.tickets.get(id)?.ended?.outcome).toBe('completed')
    expect(f.h.deliverableRows()).toMatchObject([{ deliverableId: id }])
    expect(f.h.store.tickets.get(id)?.inputs.filter(i => i.id.startsWith('deliverable-intent:'))).toHaveLength(1)
  })
  it('forwards a declaration intact to the serving host and creates no local delivery', async () => {
    const signedPost = vi.fn(async (..._args: unknown[]) => ({ ok: true }))
    const h = new SuperagentHost({ home: mkdtempSync(join(tmpdir(), 'delivery-forward-')), logger: { info() {}, warn() {} }, deliverToSession: () => true, interval: () => () => {}, handleOf: (id: string) => 'fixture/' + id, signedPost } as never)
    cleanupBeforeTempDirs(() => h.stop())
    // Isolated host fixture: assign the already validated serving settings, no network or credential file.
    Object.assign((h as unknown as { settingsValue: object }).settingsValue, { serves: { url: 'https://team.example.invalid', key: 'fixture', team: 'fixture/canvas/team', members: ['remote-member'] } })
    expect(await h.forwardReport('remote-member', { state: 'ready', summary: 'usable', deliverable: delivery, ticket_id: 'remote-ticket' })).toMatchObject({ ok: true })
    expect(signedPost).toHaveBeenCalledWith('https://team.example.invalid', '/a2a/superagent-team', { op: 'report', member: 'fixture/remote-member', report: { state: 'ready', summary: 'usable', deliverable: delivery, ticket_id: 'remote-ticket' } })
    expect(h.deliverableRows()).toEqual([])
  })
  it('uses the split root earliest assignment as lifecycle start but current member assignment as contribution start', async () => {
    const f = await fixture(), child = await f.open(), parent = 'root-window-ticket', original = f.h.store.tickets.get(child)!
    const earliest = '2026-11-20T00:00:00Z'
    const t: Ticket = { ...original, id: parent, assignments: [{ id: 'early', state: 'ended', createdAt: earliest }, ...original.assignments], inputs: [], undelivered: [] }
    f.h.store.atomic(() => f.h.store.tickets.save(t))
    vi.spyOn(f.h.splits, 'parentOf').mockImplementation(id => id === child ? parent : undefined)
    vi.spyOn(f.h.splits, 'children').mockImplementation(id => id === parent ? [child] : [])
    f.h.report('member', { state: 'ready', summary: 'child final', deliverable: delivery }, child)
    f.h.store.atomic(() => { const t = f.h.store.tickets.get(parent)!; t.ended = { at: t.updatedAt, by: 'executor', outcome: 'completed' }; f.h.store.tickets.save(t) })
    const row = f.h.deliverableRows()[0]!
    expect(row.window.start).toBe(earliest)
    expect(row.memberWindow?.start).toBe(original.assignments.at(-1)!.startedAt ?? original.assignments.at(-1)!.createdAt)
    expect(row.team).toBe('fixture/canvas/team')
  })
  it('retains only successful split-parent delivery rows and never publishes an unfinished parent', async () => {
    const f = await fixture(), child = await f.open(), parent = 'parent-ticket'
    const original = f.h.store.tickets.get(child)!
    const parentTicket: Ticket = { ...original, id: parent, assignments: [], inputs: [], undelivered: [], origin: { triggerId: 'parent-trigger', triggerIds: ['parent-trigger'] } }
    f.h.store.atomic(() => f.h.store.tickets.save(parentTicket))
    vi.spyOn(f.h.splits, 'parentOf').mockImplementation(id => id === child ? parent : undefined)
    vi.spyOn(f.h.splits, 'children').mockImplementation(id => id === parent ? [child] : [])
    const out = f.h.report('member', { state: 'ready', summary: 'final child result', deliverable: delivery }, child)
    expect(out).toMatchObject({ ok: true, deliveryPending: true })
    expect(f.h.deliverableRows()).toEqual([])
    f.h.store.atomic(() => { const t = f.h.store.tickets.get(parent)!; t.ended = { at: t.updatedAt, by: 'executor', outcome: 'completed' }; f.h.store.tickets.save(t) })
    expect(f.h.deliverableRows()).toMatchObject([{ deliverableId: parent, ticketIds: [parent, child] }])
  })
})
