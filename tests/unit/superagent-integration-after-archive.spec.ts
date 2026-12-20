// @vitest-environment node
/**
 * #1510 item 3, the half #1534 left: a split's deliverables the router integrated, and whose result went out, stay in the
 * delivery table once retention archives the parent and its parts. The witness of the integration is a note on the parent,
 * so the host cannot check it again after the parent has gone; it keeps what it checked while the parent was there.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { DeliverableBook } from '../../src/superagent/host/deliverables.ts'

type Part = { member: string; deliverable: { result: string; to: string } }

/** A split whose parts (in order) each report ready with their deliverable, as #1534's review probe P3b. */
async function split(prefix: string, parts: Part[], deliver: () => boolean = () => true, opts: { observerAsks?: boolean } = {}) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const home = mkdtempSync(join(tmpdir(), prefix))
  const members = [...new Set(parts.map(p => p.member))]
  const loaded = new Set(['router', ...members, 'observer'])
  const warns: string[] = []
  const make = (): SuperagentHost => {
    const h = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: ['router', ...members, 'observer'], remote: [] } : undefined,
      presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
      canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567',
      logger: { info() {}, warn(...args: unknown[]) { warns.push(args.map(String).join(' ')) } },
      deliverToSession: () => deliver(), interval: () => () => {}, sessionLoaded: (session: string) => loaded.has(session),
      now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }), stateKeepDays: 2 } as never)
    cleanupBeforeTempDirs(() => h.stop())
    return h
  }
  const h = make()
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = (opts.observerAsks ? h.request('请分成几项：各写一部分', undefined, { observer: 'observer' }) : h.request('请分成几项：各写一部分')) as { triggerId: string }
  h.pass()
  const out = splitRequest(h, { trigger_id: asked.triggerId, title: '分项工作', scope: '分项工作', reason: 'r', rules: ['deps'], asked: '请分成几项',
    parts: parts.map((p, i) => ({ title: `part ${String(i + 1)}`, scope: `scope ${String(i + 1)}`, member: p.member })) }) as { ok: boolean; ticket_id: string; parts: string[] }
  expect(out.ok).toBe(true)
  const parent = out.ticket_id, ids = out.parts
  for (const [i, p] of parts.entries()) {
    await vi.waitFor(() => { expect(h.executor.bindingFor(p.member, ids[i]!)).toBeDefined() })
    expect(h.report(p.member, { state: 'ready', summary: `${p.member} final ${String(i)}`, deliverable: p.deliverable }, ids[i]!)).toMatchObject({ ok: true })
    h.pass()
  }
  expect(h.store.tickets.get(parent)?.ended?.outcome).toBe('completed')
  const retain = (host: SuperagentHost): void => { (host as unknown as { stateRetentionTick: () => void }).stateRetentionTick() }
  const reply = (host: SuperagentHost) => host.store.messages.list().find(r => r.message.ticketId === parent && r.message.kind === 'reply' && r.message.text === 'Integrated manual and review')
  return { h, clock, parent, ids, retain, make, loaded, reply, warns }
}

const ONE_MEMBER: Part[] = [{ member: 'member', deliverable: { result: 'manual.md', to: 'requester' } }, { member: 'member', deliverable: { result: 'review.md', to: 'reviewer' } }]

describe('#1510 item 3: an integrated deliverable after its split is archived', () => {
  it('keeps the integrated row in the table, and resolve finds it, after the parent and then its parts are archived, and after a restart', async () => {
    const s = await split('int-archive-', ONE_MEMBER)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true })
    s.h.pass()
    const before = s.h.deliverableRows().map(r => r.deliverableId)
    expect(before).toEqual([s.parent])
    s.clock.at += 3 * 24 * 3_600_000
    s.retain(s.h)
    expect(s.h.store.tickets.get(s.parent)).toBeUndefined()
    s.h.pass()
    expect(s.h.deliverableRows().map(r => r.deliverableId)).toEqual(before)
    expect(s.h.deliverables.resolve(s.parent)?.result).toBe('combined.md')
    // Its reply left with the parent; the result was seen delivered, so the team state lists no problem for it.
    expect((s.h.state() as { deliverableConflicts: Array<{ deliverableId: string }> }).deliverableConflicts.map(c => c.deliverableId)).not.toContain(s.parent)
    s.clock.at += 3_600_000
    s.retain(s.h)
    expect(s.ids.every(id => s.h.store.tickets.get(id) === undefined)).toBe(true)
    s.h.pass()
    expect(s.h.deliverableRows().map(r => r.deliverableId)).toEqual(before)
    // A restart reads the ledger again: what the host checked while the parent was there is on disk.
    s.h.stop()
    const again = s.make()
    again.start()
    again.pass()
    expect(again.deliverableRows().map(r => r.deliverableId)).toEqual(before)
    expect(again.deliverables.resolve(s.parent)?.result).toBe('combined.md')
  })

  it('keeps the row of a result sent asynchronously just before a retention run, before any pass saw it sent (review of #1548, S1)', async () => {
    const s = await split('int-archive-race-', ONE_MEMBER, () => true, { observerAsks: true })
    s.loaded.delete('observer') // the requesting session is away: the integration reply waits in the outbox
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true, integrationPending: true })
    s.h.pass()
    expect(s.reply(s.h)?.status).toBe('pending')
    expect(s.h.deliverableRows()).toEqual([])
    s.clock.at += 3 * 24 * 3_600_000
    s.retain(s.h)
    expect(s.h.store.tickets.get(s.parent)).toBeDefined() // a pending reply keeps its ticket
    // What an asynchronous send's callback writes (an A2A result, a remote member's reply); no pass has run since.
    for (const row of s.h.store.messages.list().filter(r => r.status === 'pending')) s.h.store.messages.save({ ...row, status: 'sent', sentAt: new Date(s.clock.at).toISOString() })
    s.retain(s.h) // the hourly retention run comes first
    expect(s.h.store.tickets.get(s.parent)).toBeUndefined()
    s.h.pass()
    expect(s.h.deliverables.wasPublished(s.parent)).toBe(true)
    expect(s.h.deliverableRows().map(r => r.deliverableId)).toEqual([s.parent])
    expect((s.h.state() as { deliverableConflicts: Array<{ deliverableId: string }> }).deliverableConflicts.map(c => c.deliverableId)).not.toContain(s.parent)
  })

  it('archives as before when that check fails, and says so in the log (review of #1557, S1)', async () => {
    const s = await split('int-archive-check-fails-', ONE_MEMBER, () => true, { observerAsks: true })
    s.loaded.delete('observer')
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true, integrationPending: true })
    s.h.pass()
    s.clock.at += 3 * 24 * 3_600_000
    for (const row of s.h.store.messages.list().filter(r => r.status === 'pending')) s.h.store.messages.save({ ...row, status: 'sent', sentAt: new Date(s.clock.at).toISOString() })
    const recover = vi.spyOn(s.h.deliverables, 'recover').mockImplementationOnce(() => { throw Error('ledger write failed') })
    expect(() => { s.retain(s.h) }).not.toThrow() // a timer's run, and start(), never see it
    expect(recover).toHaveBeenCalled()
    expect(s.h.store.tickets.get(s.parent)).toBeUndefined() // archived as before
    expect(s.warns.filter(w => w.includes('delivery ledger not checked before state retention'))).toEqual([expect.stringContaining('ledger write failed')])
    recover.mockRestore()
  })

  it('keeps a projected integration row listed after a part gets one more input, also after a restart (#1549)', async () => {
    const { authoredNote } = await import('../../src/superagent/host/note-author.ts')
    const s = await split('int-later-input-', ONE_MEMBER)
    expect(s.h.integrateDeliveryResult('router', s.parent, { result: 'combined.md', to: 'owner' }, 'Integrated manual and review')).toMatchObject({ ok: true })
    s.h.pass()
    expect(s.h.deliverables.integration(s.parent)?.projected).toBe(true)
    expect(s.h.deliverableRows().map(r => r.deliverableId)).toEqual([s.parent])
    // One more input on a part after the integration: a review verdict's note, say.
    s.h.store.atomic(() => {
      const part = s.h.store.tickets.get(s.ids[0]!)!
      part.inputs.push(authoredNote({ id: 'late-note-1', kind: 'note', text: 'a later review note', at: new Date(s.clock.at + 60_000).toISOString() } as never, 'host') as never)
      s.h.store.tickets.save(part)
    })
    s.h.pass()
    expect(s.h.deliverableRows().map(r => r.deliverableId)).toEqual([s.parent])
    expect(s.h.deliverables.resolve(s.parent)?.result).toBe('combined.md')
    s.h.stop()
    const again = s.make()
    again.start()
    again.pass()
    expect(again.deliverableRows().map(r => r.deliverableId)).toEqual([s.parent])
  })
})

const AT = '2026-12-08T00:00:00.000Z'
const ROOT = 'root1111aaaa2222bbbb3333cccc4444', A = 'chld1111aaaa2222bbbb3333cccc4444', B = 'chld2222aaaa2222bbbb3333cccc4444'
/** A ledger with one integration of a split's two declarations, not projected yet: one member's, or each part's member's. */
function ledger(members: readonly [string, string] = ['session-m1', 'session-m1']) {
  const path = join(mkdtempSync(join(tmpdir(), 'int-archive-book-')), 'deliverables.json')
  const book = new DeliverableBook(path, () => AT, 'primary')
  for (const [child, at, member] of [[A, '2026-12-08T00:15:00.000Z', members[0]], [B, '2026-12-08T00:16:00.000Z', members[1]]] as const) {
    book.prepare({ deliverableId: ROOT, ticketIds: [ROOT, child], team: 'primary', memberSession: member, seatId: 'seat-1', start: AT, at,
      reportingTicket: child, assignmentId: `asg-${child}`, input: { result: `part-${child}`, to: 'owner' }, reworkEvents: [] })
  }
  book.prepareIntegration({ root: ROOT, children: [A, B], declarations: book.pendingFor(ROOT), by: 'router-1', at: '2026-12-08T00:20:00.000Z',
    input: { result: 'integrated final', to: 'owner' }, text: 'final integrated delivery', splitVersion: 'a'.repeat(64) })
  const ids = (b: DeliverableBook): string[] => b.list().map(r => r.deliverableId)
  return { path, book, ids }
}
const GONE = (): null => null

describe('#1510 item 3: the ledger keeps what it checked while the root was there', () => {
  it('keeps a row seen delivered once the root has gone, also after a reload', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    expect(f.ids(f.book)).toEqual([ROOT])
    expect(f.book.wasPublished(ROOT)).toBe(true)
    f.book.recoverIntegrations(GONE)
    expect(f.ids(f.book)).toEqual([ROOT])
    const reloaded = new DeliverableBook(f.path)
    expect(reloaded.wasPublished(ROOT)).toBe(true)
    reloaded.recoverIntegrations(GONE)
    expect(f.ids(reloaded)).toEqual([ROOT])
  })

  it('marks a row seen delivered after its projection, on a later check', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => false)
    expect(f.ids(f.book)).toEqual([])
    expect(f.book.wasPublished(ROOT)).toBe(false)
    f.book.recoverIntegrations(() => true, () => true)
    expect(f.book.wasPublished(ROOT)).toBe(true)
    f.book.recoverIntegrations(GONE)
    expect(f.ids(f.book)).toEqual([ROOT])
  })

  it('keeps a row never seen delivered out of the table once the root has gone, as before, also checked again once projected (review of #1548, S2)', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => false) // projects it; its result has not gone out
    f.book.recoverIntegrations(() => true, () => false) // a later check: still not delivered
    expect(f.book.wasPublished(ROOT)).toBe(false)
    f.book.recoverIntegrations(GONE)
    expect(f.ids(f.book)).toEqual([])
    expect(f.book.resolve(ROOT)).toBeUndefined()
    expect(f.book.wasPublished(ROOT)).toBe(false)
  })

  it('keeps a row seen delivered out of the table while the root is there and its witness no longer holds, and shows it once the root has gone (review of #1548, N1)', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    f.book.recoverIntegrations(() => false, () => true)
    expect(f.ids(f.book)).toEqual([])
    expect(f.book.hasPendingTicket(A)).toBe(true)
    // The failed check may be a read that failed, so the mark stays: a result seen delivered counts once the root has gone.
    expect(f.book.wasPublished(ROOT)).toBe(true)
    f.book.recoverIntegrations(GONE)
    expect(f.ids(f.book)).toEqual([ROOT])
    expect(f.book.hasPendingTicket(A)).toBe(false)
  })

  it('reads a ledger written before the list (none seen delivered), and drops a listed root that has no projected integration', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    const stored = JSON.parse(readFileSync(f.path, 'utf8')) as { published?: string[] }
    expect(stored.published).toEqual([ROOT])
    writeFileSync(f.path, JSON.stringify({ ...stored, published: undefined }))
    const older = new DeliverableBook(f.path)
    expect(older.ready).toBe(true)
    expect(older.wasPublished(ROOT)).toBe(false)
    writeFileSync(f.path, JSON.stringify({ ...stored, published: [ROOT, 'other1111aaaa2222bbbb3333cccc444', ROOT] }))
    const stray = new DeliverableBook(f.path)
    expect(stray.ready).toBe(true)
    expect(stray.wasPublished(ROOT)).toBe(true)
    expect(stray.wasPublished('other1111aaaa2222bbbb3333cccc444')).toBe(false)
    writeFileSync(f.path, JSON.stringify({ ...stored, published: 'not a list' }))
    expect(new DeliverableBook(f.path).ready).toBe(false)
  })

  it('reads a list entry that is not a nonblank string as an unreadable ledger, as the other fields (review of #1548, N3)', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    const stored = JSON.parse(readFileSync(f.path, 'utf8')) as Record<string, unknown>
    for (const bad of [[ROOT, 42], [ROOT, ''], [ROOT, ' '], null, {}]) {
      writeFileSync(f.path, JSON.stringify({ ...stored, published: bad }))
      expect(new DeliverableBook(f.path).ready).toBe(false)
    }
  })

  it('drops a listed root whose integration is not projected on load (review of #1548, N3)', () => {
    const f = ledger() // prepared, not projected
    const stored = JSON.parse(readFileSync(f.path, 'utf8')) as Record<string, unknown>
    writeFileSync(f.path, JSON.stringify({ ...stored, published: [ROOT] }))
    const book = new DeliverableBook(f.path)
    expect(book.ready).toBe(true)
    expect(book.wasPublished(ROOT)).toBe(false)
  })
})

describe('#1550: a declaration that comes for an integrated root once its result went out, from a part opened again', () => {
  const later = (book: DeliverableBook, member: string): string => book.prepare({ deliverableId: ROOT, ticketIds: [ROOT, B], team: 'primary', memberSession: member,
    seatId: 'seat-1', start: AT, at: '2026-12-08T00:30:00.000Z', reportingTicket: B, assignmentId: `asg-${B}-again`, input: { result: 'part-again', to: 'owner' }, reworkEvents: [] })

  it('stays and takes the row of one member\'s integration away (#1549)', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    expect(f.ids(f.book)).toEqual([ROOT])
    later(f.book, 'session-m1')
    f.book.recover(() => true)
    expect(f.book.pendingFor(ROOT)).toHaveLength(1)
    expect(f.ids(f.book)).toEqual([])
  })

  it('goes for the record of parts of several members, which makes no row before R5 (review of #1576, B1)', () => {
    const f = ledger(['session-m1', 'session-m2'])
    f.book.recoverIntegrations(() => true, () => true)
    expect(f.book.integration(ROOT)?.projected).toBe(true)
    expect(f.book.pendingFor(ROOT)).toEqual([])
    later(f.book, 'session-m2')
    f.book.recover(() => true)
    expect(f.book.pendingFor(ROOT)).toEqual([])
    expect(f.ids(f.book)).toEqual([])
    expect(f.book.resolve(ROOT)).toBeUndefined()
    expect(f.book.integration(ROOT)?.declarations.map(p => p.reportingTicket)).toEqual([A, B])
  })
})
