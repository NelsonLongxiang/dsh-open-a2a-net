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
  it('real split: conflicting parts are not published; the current router integrates through the normal result tool; restart and score keep one root delivery', async () => {
    const f = await fixture()
    const { splitRequest, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const t = f.h.request('请分成两项：甲写文档；乙写审校说明') as { triggerId: string }
    f.h.pass()
    const split = splitRequest(f.h, { trigger_id: t.triggerId, title: '文档与审校', scope: '文档与审校', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '甲：文档' }, { title: '乙：审校', member: 'member-two' }] }) as { ok: boolean; ticket_id: string; parts: string[] }
    expect(split.ok).toBe(true)
    const parent = split.ticket_id, children = split.parts
    Object.assign((f.h as unknown as { settingsValue: { members: string[]; observers: string[] } }).settingsValue, { members: ['router', 'member', 'member-two'], observers: ['observer'] })
    const childA = f.h.store.tickets.get(children[0]!)!, childB = f.h.store.tickets.get(children[1]!)!
    await vi.waitFor(() => { expect(f.h.executor.list().map(b => b.member).sort()).toEqual(['member', 'member-two']) })
    const declared = (child: typeof childA, member: string, input: Record<string, string>) => {
      const out = f.h.report(member, { state: 'ready', summary: member + ' final', deliverable: input }, child.id)
      expect(out).toMatchObject({ ok: true, deliveryPending: true })
    }
    declared(childA, 'member', { result: 'manual.md', to: 'requester' }); declared(childB, 'member-two', { result: 'review.md', to: 'reviewer' })
    f.h.pass()
    f.h.store.atomic(() => { const ticket = f.h.store.tickets.get(parent)!; ticket.ended = { at: ticket.updatedAt, by: 'executor', outcome: 'completed' }; f.h.store.tickets.save(ticket) })
    f.h.pass()
    expect(f.h.deliverableRows()).toEqual([])
    expect(f.h.deliverables.conflicts()).toEqual([{ deliverableId: parent, code: 'declaration-conflict' }])
    expect(f.h.report('member', { state: 'ready', summary: 'cannot integrate', deliverable: delivery }, parent)).toMatchObject({ ok: false })

    const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (f.h.roleOf(id) !== undefined ? f.h : undefined))
    const reply = (session: string, args: Record<string, unknown>) => registered.get('superagent_reply')!.execute(args, { agent: { id: session } }) as Promise<Record<string, unknown>>
    const args = { purpose: 'result', ticket_id: parent, text: 'Integrated manual and review', deliverable: { result: 'combined.md', to: 'owner' } }
    for (const session of ['member', 'member-two', 'observer', 'stranger']) expect(await reply(session, args)).toMatchObject({ ok: false, code: 'not-router' })
    expect(await reply('router', { ...args, purpose: 'attention' })).toMatchObject({ ok: false, code: 'integration-arguments' })
    expect(await reply('router', { ...args, ticket_id: children[0] })).toMatchObject({ ok: false, code: 'split' })
    expect(await reply('router', { ...args, deliverable: { result: ' ', to: 'owner' } })).toMatchObject({ ok: false, code: 'deliverable' })
    expect(f.h.deliverableRows()).toEqual([])
    expect(f.h.store.messages.list().filter(r => r.message.ticketId === parent)).toHaveLength(0)
    // Different-member projection is exactly the attribution contract R5 has not approved; the witness stays pending.
    expect(await reply('router', args)).toMatchObject({ ok: true, integrationPending: true, code: 'member-attribution-pending' })
    expect(f.h.deliverableRows()).toEqual([])
    expect(f.h.deliverables.hasPendingTicket(parent)).toBe(true)
    expect(await reply('router', { ...args, deliverable: { result: 'different.md', to: 'owner' } })).toMatchObject({ ok: false, code: 'integration-locked' })
    expect(f.h.store.messages.list().filter(r => r.message.ticketId === parent)).toHaveLength(1)
    expect(await reply('router', args)).toMatchObject({ ok: true, duplicate: true, integrationPending: true })
    expect(f.h.store.messages.list().filter(r => r.message.ticketId === parent)).toHaveLength(1)
    await f.h.stop()
    const restored = new SuperagentHost(f.deps as never)
    cleanupBeforeTempDirs(() => restored.stop())
    expect(restored.deliverableRows()).toEqual([])
    expect(restored.deliverables.integration(parent)?.projected).toBeUndefined()
    expect(restored.store.messages.list().filter(r => r.message.ticketId === parent)).toHaveLength(1)
  })
  it('settled roots and failed splits refuse integration without queuing a result or locking an intent', async () => {
    const f = await fixture()
    const { splitRequest, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const asked = f.h.request('请分成两项：甲；乙') as { triggerId: string }
    f.h.pass()
    const split = splitRequest(f.h, { trigger_id: asked.triggerId, title: '甲乙', scope: 's', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '甲', scope: 'a' }, { title: '乙', scope: 'b', member: 'member' }] }) as { ticket_id: string; parts: string[] }
    await vi.waitFor(() => expect(f.h.executor.list()).toHaveLength(2))
    for (const child of split.parts) f.h.report(f.h.executor.list().find(b => b.ticketId === child)!.member, { state: 'ready', summary: child }, child)
    f.h.pass()
    expect(f.h.store.tickets.get(split.ticket_id)?.ended?.outcome).toBe('completed')
    const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (f.h.roleOf(id) !== undefined ? f.h : undefined))
    const reply = (root: string, deliverable?: unknown) => registered.get('superagent_reply')!.execute({ purpose: 'result', ticket_id: root, text: 'result', ...(deliverable !== undefined ? { deliverable } : {}) }, { agent: { id: 'router' } }) as Promise<Record<string, unknown>>
    expect(await reply(split.ticket_id, { result: 'not-a-conflict.md', to: 'owner' })).toMatchObject({ ok: false, code: 'delivery-conflict' })
    expect(await reply(split.ticket_id)).toMatchObject({ ok: true })
    expect(await reply(split.ticket_id, { result: 'late.md', to: 'owner' })).toMatchObject({ ok: false, code: 'settled' })
    expect(f.h.deliverables.integration(split.ticket_id)).toBeUndefined()
    expect(f.h.store.messages.list().filter(r => r.message.ticketId === split.ticket_id && r.message.kind === 'reply')).toHaveLength(1)

    const secondAsk = f.h.request('请分成两项：丙；丁') as { triggerId: string }
    f.h.pass()
    const second = splitRequest(f.h, { trigger_id: secondAsk.triggerId, title: '丙丁', scope: 's', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '丙', scope: 'c' }, { title: '丁', scope: 'd' }] }) as { ticket_id: string; parts: string[] }
    f.h.engine.stopTicket(second.parts[0]!, 'failure for test')
    f.h.engine.stopTicket(second.parts[1]!, 'failure for test')
    f.h.pass()
    expect(f.h.store.tickets.get(second.ticket_id)?.ended).toBeDefined()
    expect(await reply(second.ticket_id, { result: 'failed.md', to: 'owner' })).toMatchObject({ ok: false, code: 'split' })
  })
  it('single-member conflict stays private and unscoreable until the router result reply is recorded sent; a failed send or gone never publishes it', async () => {
    const f = await fixture()
    const { splitRequest, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const asked = f.h.request('请分成两项：甲；乙') as { triggerId: string }
    f.h.pass()
    const split = splitRequest(f.h, { trigger_id: asked.triggerId, title: '甲乙', scope: 's', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '甲', scope: 'a', member: 'member' }, { title: '乙', scope: 'b', member: 'member' }] }) as { ticket_id: string; parts: string[] }
    await vi.waitFor(() => expect(f.h.executor.list().map(b => b.member)).toEqual(['member', 'member']))
    for (const [index, child] of split.parts.entries()) {
      expect(f.h.report('member', { state: 'ready', summary: child, deliverable: { result: 'part-' + index + '.md', to: 'owner' } }, child)).toMatchObject({ ok: true, deliveryPending: true })
    }
    f.h.pass()
    expect(f.h.store.tickets.get(split.ticket_id)?.ended?.outcome).toBe('completed')
    const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (f.h.roleOf(id) !== undefined ? f.h : undefined))
    const text = 'Integrated single member result'
    const out = await registered.get('superagent_reply')!.execute({ purpose: 'result', ticket_id: split.ticket_id, text, deliverable: { result: 'integrated.md', to: 'owner' } }, { agent: { id: 'router' } }) as Record<string, unknown>
    expect(out).toMatchObject({ ok: true, integrationPending: true, integrationReply: 'pending', code: 'integration-result-pending' })
    const replies = () => f.h.store.messages.list().filter(r => r.message.ticketId === split.ticket_id && r.message.kind === 'reply' && r.message.text === text)
    expect(replies()).toHaveLength(1)
    expect(f.h.deliverableRows()).toEqual([])
    expect(f.h.deliverables.resolve(split.ticket_id)).toBeUndefined()
    expect(f.h.deliverables.score({ ok: true }, 'primary', split.ticket_id, 5)).toMatchObject({ ok: false })
    expect(f.h.deliverableConflicts()).toEqual([{ deliverableId: split.ticket_id, code: 'declaration-conflict', detail: expect.stringContaining('awaits its formal result delivery') }])
    // The exact queued row is marked sent by the ordinary outbox path; only then may the same commit project the delivery.
    f.h.store.atomic(() => {
      const row = replies()[0]!
      f.h.store.messages.save({ ...row, status: 'sent', sentAt: f.h.now() })
      f.h.recoverDeliveriesAfterSend()
    })
    expect(f.h.deliverableRows()).toMatchObject([{ deliverableId: split.ticket_id, result: 'integrated.md', to: 'owner', memberSession: 'member' }])
    expect(replies()).toHaveLength(1)
    expect(f.h.deliverables.integration(split.ticket_id)?.projected).toBe(true)
    await f.h.stop()
    const restored = new SuperagentHost(f.deps as never)
    cleanupBeforeTempDirs(() => restored.stop())
    expect(restored.deliverableRows()).toMatchObject([{ deliverableId: split.ticket_id, memberSession: 'member' }])
  })
  it('a gone integration reply leaves the delivery private and names the dropped reason', async () => {
    const f = await fixture()
    const { splitRequest, registerSuperagentTools } = await import('../../src/superagent/host/tools.ts')
    const asked = f.h.request('请分成两项：甲；乙') as { triggerId: string }
    f.h.pass()
    const split = splitRequest(f.h, { trigger_id: asked.triggerId, title: '甲乙', scope: 's', reason: 'r', rules: ['deps'], asked: '请分成两项',
      parts: [{ title: '甲', scope: 'a', member: 'member' }, { title: '乙', scope: 'b', member: 'member' }] }) as { ticket_id: string; parts: string[] }
    await vi.waitFor(() => expect(f.h.executor.list().map(b => b.member)).toEqual(['member', 'member']))
    for (const [index, child] of split.parts.entries()) f.h.report('member', { state: 'ready', summary: child, deliverable: { result: 'part-' + index + '.md', to: 'owner' } }, child)
    f.h.pass()
    const registered = new Map<string, { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }>()
    registerSuperagentTools({ tools: { register: (tool: { name: string }) => { registered.set(tool.name, tool as never) } } } as never, id => (f.h.roleOf(id) !== undefined ? f.h : undefined))
    expect(await registered.get('superagent_reply')!.execute({ purpose: 'result', ticket_id: split.ticket_id, text: 'gone after retries', deliverable: { result: 'never-public.md', to: 'owner' } }, { agent: { id: 'router' } })).toMatchObject({ ok: true, integrationPending: true })
    f.h.store.atomic(() => {
      const row = f.h.store.messages.list().find(r => r.message.ticketId === split.ticket_id && r.message.text === 'gone after retries')!
      f.h.store.messages.save({ ...row, status: 'dropped', droppedAt: f.h.now(), reason: 'gone' })
    })
    f.h.pass()
    expect(f.h.deliverableRows()).toEqual([])
    expect(f.h.deliverableConflicts()).toEqual([{ deliverableId: split.ticket_id, code: 'declaration-conflict', detail: expect.stringContaining('was not delivered') }])
  })
})
