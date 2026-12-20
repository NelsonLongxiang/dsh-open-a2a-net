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
async function split(prefix: string, parts: Part[], deliver: () => boolean = () => true) {
  const { splitRequest } = await import('../../src/superagent/host/tools.ts')
  const clock = { at: Date.parse('2026-11-25T00:00:00.000Z') }
  let tick = 0
  const home = mkdtempSync(join(tmpdir(), prefix))
  const members = [...new Set(parts.map(p => p.member))]
  const make = (): SuperagentHost => {
    const h = new SuperagentHost({ home, canvasTeam: (name: string) => name === 'team' ? { local: ['router', ...members, 'observer'], remote: [] } : undefined,
      presetOf: (id: string) => id === 'observer' ? 'superagent-observer' : id === 'router' ? 'superagent-router' : 'superagent-member',
      canvasLabel: () => 'Team Label', peerTeamAddress: () => 'fixture/canvas/team@01234567', logger: { info() {}, warn() {} },
      deliverToSession: () => deliver(), interval: () => () => {}, sessionLoaded: () => true,
      now: () => new Date(clock.at + tick++).toISOString(), memberTurn: () => ({ quiet: true, text: '' }), stateKeepDays: 2 } as never)
    cleanupBeforeTempDirs(() => h.stop())
    return h
  }
  const h = make()
  expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
  h.start()
  const asked = h.request('请分成几项：各写一部分') as { triggerId: string }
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
  return { h, clock, parent, ids, retain, make }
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
})

const AT = '2026-12-08T00:00:00.000Z'
const ROOT = 'root1111aaaa2222bbbb3333cccc4444', A = 'chld1111aaaa2222bbbb3333cccc4444', B = 'chld2222aaaa2222bbbb3333cccc4444'
/** A ledger with one integration of a split's two declarations, not projected yet. */
function ledger() {
  const path = join(mkdtempSync(join(tmpdir(), 'int-archive-book-')), 'deliverables.json')
  const book = new DeliverableBook(path, () => AT, 'primary')
  for (const [child, at] of [[A, '2026-12-08T00:15:00.000Z'], [B, '2026-12-08T00:16:00.000Z']] as const) {
    book.prepare({ deliverableId: ROOT, ticketIds: [ROOT, child], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1', start: AT, at,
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

  it('keeps a row never seen delivered out of the table once the root has gone, as before', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => false)
    f.book.recoverIntegrations(GONE)
    expect(f.ids(f.book)).toEqual([])
    expect(f.book.resolve(ROOT)).toBeUndefined()
    expect(f.book.wasPublished(ROOT)).toBe(false)
  })

  it('keeps a row seen delivered out of the table while the root is there and its witness no longer holds', () => {
    const f = ledger()
    f.book.recoverIntegrations(() => true, () => true)
    f.book.recoverIntegrations(() => false, () => true)
    expect(f.ids(f.book)).toEqual([])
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
})
