// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from '../temp-dirs.ts'
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, renameSync: vi.fn(actual.renameSync), rmSync: vi.fn(actual.rmSync) }
})
import * as fs from 'node:fs'
import { DeliverableBook, type ReadyDelivery } from '../../src/superagent/host/deliverables.ts'
import { configureOwnerDelegates, deliverableScoreProof } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates } from '../../src/superagent/host/owner-delegate.ts'
const delivery: ReadyDelivery = { deliverableId: 'full-id', ticketIds: ['full-id'], team: 'fixture/canvas/team', memberSession: 'member', seatId: null, start: '2026-11-25T00:00:00Z', at: '2026-11-25T00:00:00Z', assignmentId: 'a', reportingTicket: 'full-id', input: { result: 'r.md', to: 'owner' }, reworkEvents: [] }
afterEach(() => { vi.mocked(fs.renameSync).mockReset().mockImplementation(fsActual.renameSync); vi.mocked(fs.rmSync).mockReset().mockImplementation(fsActual.rmSync); configureOwnerDelegates(undefined) })
const fsActual = await vi.importActual<typeof import('node:fs')>('node:fs')
describe('delivery file commit boundaries', () => {
  it('uses the committed row even if cleanup after rename throws', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'delivery-cleanup-')), 'deliverables.json'), book = new DeliverableBook(path)
    vi.mocked(fs.rmSync).mockImplementation(() => { throw Error('cleanup failed') })
    const intent = book.prepare(delivery)
    expect(book.complete(intent).deliverableId).toBe('full-id')
    expect(book.list()).toEqual(new DeliverableBook(path).list())
  })
  it('retains a recoverable accepted intent when completion rename fails', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'delivery-rename-')), 'deliverables.json'), book = new DeliverableBook(path)
    const intent = book.prepare(delivery)
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Error('rename failed') })
    expect(() => book.complete(intent)).toThrow('rename failed')
    expect(book.list()).toEqual([])
    const restored = new DeliverableBook(path); restored.recover(() => true)
    expect(restored.list()).toHaveLength(1)
  })
  it('keeps score-intent audit distinct from failed score persistence and re-reads the old score on restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delivery-score-rename-')), path = join(dir, 'deliverables.json'), book = new DeliverableBook(path)
    book.complete(book.prepare(delivery))
    const audit = join(dir, 'audit.jsonl')
    configureOwnerDelegates(new OwnerDelegates(join(dir, 'delegates.json'), audit))
    const proof = deliverableScoreProof({ browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }, { method: 'POST', url: '/__dsh_a2a/superagent/deliverables', headers: {} }, { team: 'primary', id: 'full-id', score: 5, reason: '', feedback: '' })
    if (!proof.ok) throw Error(proof.code)
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Error('score rename failed') })
    expect(book.score(proof.capability, 'primary', 'full-id', 5)).toMatchObject({ ok: false, code: 'storage' })
    expect(fs.readFileSync(audit, 'utf8')).toContain('score-intent')
    expect(book.list()[0]!.ownerScore).toBeUndefined()
    expect(new DeliverableBook(path).list()[0]!.ownerScore).toBeUndefined()
  })
  it('shows an integrated row whose published mark failed to write, and marks it on the next check (#1510)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'delivery-published-')), 'deliverables.json'), book = new DeliverableBook(path)
    const root = 'root-id', parts = ['part-one', 'part-two']
    for (const part of parts) book.prepare({ ...delivery, deliverableId: root, ticketIds: [root, part], reportingTicket: part, assignmentId: `a-${part}` })
    book.prepareIntegration({ root, children: parts, declarations: book.pendingFor(root), by: 'router', at: '2026-11-25T00:20:00Z',
      input: { result: 'integrated.md', to: 'owner' }, text: 'integrated delivery', splitVersion: 'a'.repeat(64) })
    book.recoverIntegrations(() => true, () => false)
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw Error('mark rename failed') })
    expect(() => { book.recoverIntegrations(() => true, () => true) }).not.toThrow()
    expect(book.list().map(r => r.deliverableId)).toEqual([root])
    expect(book.wasPublished(root)).toBe(false)
    book.recoverIntegrations(() => true, () => true)
    expect(book.wasPublished(root)).toBe(true)
  })
})
