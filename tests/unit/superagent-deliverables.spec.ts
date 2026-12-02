// @vitest-environment node
import { describe, expect, it, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from '../temp-dirs.ts'
import { DeliverableBook, parseDeliverable, type ReadyDelivery } from '../../src/superagent/host/deliverables.ts'
import { browserOwnerProof, configureOwnerDelegates, deliverableScoreProof } from '../../src/superagent/host/owner-proof.ts'
import { OwnerDelegates, issueOwnerDelegate, revokeOwnerDelegate, OWNER_DELEGATE_HEADER } from '../../src/superagent/host/owner-delegate.ts'

const AT = '2026-11-25T00:00:00.000Z', ID = 'a1234567000000000000000000000000'
const input = (over: Partial<ReadyDelivery> = {}): ReadyDelivery => ({ deliverableId: ID, ticketIds: [ID], team: 'primary', memberSession: 'member', seatId: 'seat-one', start: AT, at: AT, assignmentId: 'assignment', reportingTicket: ID, input: { result: 'result.md', to: 'owner' }, reworkEvents: [], ...over })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sa-delivery-')), path = join(dir, 'deliverables.json')
  const book = new DeliverableBook(path, () => AT)
  const store = join(dir, 'delegates.json'), audit = join(dir, 'audit.jsonl')
  const io = { read: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined, write: (p: string, text: string) => writeFileSync(p, text), now: () => new Date(AT), random: () => ({ id: 'test-owner', token: 'dshod_fixture-owner-token-for-isolated-test-only' }) }
  configureOwnerDelegates(new OwnerDelegates(store, audit, () => new Date(AT)))
  const owner = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }
  const request = (token?: string) => ({ method: 'POST', url: '/__dsh_a2a/superagent/deliverables', headers: token ? { [OWNER_DELEGATE_HEADER]: token } : {} })
  const target = (over = {}) => ({ team: 'primary', id: ID, score: 4, reason: 'useful', feedback: '', ...over })
  const proof = (token?: string, over = {}) => deliverableScoreProof(owner, request(token), target(over))
  const capability = (token?: string, over = {}) => { const p = proof(token, over); expect(p.ok).toBe(true); if (!p.ok) throw Error(p.code); return p.capability }
  const record = (over: Partial<ReadyDelivery> = {}) => book.complete(book.prepare(input(over)))
  return { dir, path, book, store, audit, io, proof, capability, record, owner, request }
}
afterEach(() => { configureOwnerDelegates(undefined); vi.useRealTimers() })

describe('delivery ledger persistence and event identity', () => {
  it('validates the ready declaration and never turns arbitrary objects into deliveries', () => {
    for (const x of [null, [], 'result', {}, { result: ' ', to: 'owner' }, { result: 'x', to: '' }]) expect(parseDeliverable(x)).toBeUndefined()
    expect(parseDeliverable({ result: ' r ', to: ' owner ' })).toEqual({ result: 'r', to: 'owner' })
  })
  it('persists a prepared intent but projects only an accepted ready', () => {
    const f = fixture(), intent = f.book.prepare(input())
    expect(f.book.list()).toEqual([])
    const restored = new DeliverableBook(f.path)
    restored.recover(() => false); expect(restored.list()).toEqual([])
    restored.recover(p => p.assignmentId === 'assignment')
    expect(restored.list()).toMatchObject([{ deliverableId: ID, ticketIds: [ID], rework: 0 }])
    restored.recover(() => true); expect(restored.list()).toHaveLength(1)
    expect(() => restored.complete(intent)).toThrow()
  })
  it('leaves no delivery when an engine-refused intent is discarded', () => {
    const f = fixture(); f.book.discard(f.book.prepare(input()))
    expect(new DeliverableBook(f.path).list()).toEqual([])
  })
  it('does not move timestamps or count assignments/repeated ready as rework', () => {
    const f = fixture(), first = f.record(), bytes = readFileSync(f.path, 'utf8')
    expect(f.record({ assignmentId: 'another-assignment', at: '2026-11-26T00:00:00Z' })).toEqual(first)
    expect(readFileSync(f.path, 'utf8')).toBe(bytes)
  })
  it('counts each explicit return/review event once, changing the final full ticket id for a return', () => {
    const f = fixture(); f.record()
    const next = 'b1234567000000000000000000000000'
    const one = f.record({ deliverableId: next, ticketIds: [next, ID], reworkEvents: ['return:trigger-one'] })
    expect(one).toMatchObject({ deliverableId: next, rework: 1, ticketIds: [next, ID] })
    expect(f.record({ deliverableId: next, ticketIds: [next, ID], reworkEvents: ['return:trigger-one'] }).rework).toBe(1)
    expect(f.record({ deliverableId: next, ticketIds: [next, ID], reworkEvents: ['return:trigger-one', 'review:task:head'] }).rework).toBe(2)
    expect(f.book.list()).toHaveLength(1)
    f.record({ deliverableId: ID, ticketIds: [ID], reworkEvents: [] })
    expect(f.book.list()).toHaveLength(1)
    expect(f.book.list()[0]!.deliverableId).toBe(next)
    expect(new DeliverableBook(f.path).list()[0]!.rework).toBe(2)
  })
  it('does not treat a display label as authority, and refuses prefix collisions', () => {
    const f = fixture(); f.record()
    expect(f.book.resolve('Team-a1234567', 'Team')?.deliverableId).toBe(ID)
    f.record({ deliverableId: 'a1234567111111111111111111111111', ticketIds: ['a1234567111111111111111111111111'] })
    expect(f.book.resolve('Team-a1234567', 'Team')).toBeUndefined()
    expect(f.book.resolve(ID)?.deliverableId).toBe(ID)
    const copy = f.book.list(); copy[0]!.ticketIds.push('not-real'); expect(f.book.forTicket('not-real')).toEqual([])
  })
  it('holds different split declarations across restart instead of silently selecting the first', () => {
    const f = fixture(), root = ID
    f.book.prepare(input({ reportingTicket: 'child-a', ticketIds: [root, 'child-a', 'child-b'] }))
    f.book.prepare(input({ reportingTicket: 'child-b', ticketIds: [root, 'child-a', 'child-b'], memberSession: 'other-member', input: { result: 'other.md', to: 'other-recipient' } }))
    const b = new DeliverableBook(f.path)
    b.recover(() => false); expect(b.list()).toEqual([])
    b.recover(() => true); expect(b.list()).toEqual([])
    expect(b.conflicts()).toEqual([{ deliverableId: root, code: 'declaration-conflict' }])
    expect(b.hasPendingTicket(root)).toBe(true)
    // A root-shaped ordinary intent is not an authorized router integration.
    b.prepare(input({ input: { result: 'combined.md', to: 'owner' } }))
    b.recover(() => true)
    expect(b.list()).toEqual([])
    expect(b.hasPendingTicket(root)).toBe(true)
  })
  it('collapses provably identical split declarations and cancels failed parents without a delivery', () => {
    const f = fixture()
    for (const reportingTicket of ['child-a', 'child-b']) f.book.prepare(input({ reportingTicket }))
    f.book.recover(() => true); expect(f.book.list()).toHaveLength(1)
    const failed = fixture()
    for (const reportingTicket of ['child-a', 'child-b']) failed.book.prepare(input({ reportingTicket }))
    failed.book.recover(() => null)
    expect(failed.book.list()).toEqual([]); expect(failed.book.hasPendingTicket(ID)).toBe(false)
  })
  it('separates lifecycle from member contribution and never carries the prior member start to a new member', () => {
    const f = fixture(); f.record({ memberStart: AT })
    const next = 'c1234567000000000000000000000000', start = '2026-11-26T00:00:00Z'
    const revised = f.record({ deliverableId: next, ticketIds: [next, ID], reportingTicket: next,
      memberSession: 'new-member', memberStart: start, start, at: '2026-11-27T00:00:00Z',
      team: null, seatId: null, reworkEvents: ['return:one'] })
    expect(revised.window.start).toBe(AT)
    expect(revised.memberWindow).toEqual({ start, end: '2026-11-27T00:00:00Z' })
    expect(revised.metadata).toMatchObject({ team: 'unknown', seat: 'unknown', memberWindow: 'assignment' })
    expect(revised.team).toBeNull(); expect(revised.seatId).toBeNull()
  })
  it('does not silently project different declarations that arrive after an earlier sibling was projected', () => {
    const f = fixture()
    f.book.complete(f.book.prepare(input({ reportingTicket: 'child-a' })))
    f.book.prepare(input({ reportingTicket: 'child-b', memberSession: 'other', input: { result: 'other.md', to: 'owner' } }))
    f.book.recover(() => true)
    expect(f.book.list()).toEqual([])
    expect(f.book.resolve(ID)).toBeUndefined()
    expect(f.book.conflicts()).toHaveLength(1)
  })
  it('fails closed on malformed state rather than replacing it with an empty ledger', () => {
    const f = fixture(); writeFileSync(f.path, '{broken')
    const b = new DeliverableBook(f.path)
    expect(b.ready).toBe(false); expect(() => b.prepare(input())).toThrow()
    expect(b.score({}, 'primary', ID, 5)).toMatchObject({ ok: false, code: 'storage' })
    expect(readFileSync(f.path, 'utf8')).toBe('{broken')
  })
})

describe('request-bound owner scoring capability', () => {
  it('refuses forged proofs, invalid scores and another team, without changing the ledger', () => {
    const f = fixture(); f.record(); const before = readFileSync(f.path, 'utf8')
    expect(f.book.score({ ok: true }, 'primary', ID, 4, 'useful')).toMatchObject({ ok: false, code: 'owner-proof' })
    for (const score of [0, 6, 1.5, '5', NaN]) expect(f.book.score({}, 'primary', ID, score)).toMatchObject({ ok: false, code: 'score' })
    expect(f.book.score(f.capability(), 'other-team', ID, 4, 'useful')).toMatchObject({ ok: false })
    expect(readFileSync(f.path, 'utf8')).toBe(before)
  })
  it('records the owner score with an audit, consumes the proof once and keeps duplicate scores stable', () => {
    const f = fixture(); f.record(); const cap = f.capability()
    expect(f.book.score(cap, 'primary', ID, 4, 'useful')).toMatchObject({ ok: true, deliverable: { ownerScore: 4, scoredBy: 'browser-owner', scoredAt: AT } })
    expect(f.book.score(cap, 'primary', ID, 4, 'useful')).toMatchObject({ ok: false })
    const before = readFileSync(f.path, 'utf8')
    expect(f.book.score(f.capability(), 'primary', ID, 4, 'useful')).toMatchObject({ ok: true, duplicate: true })
    expect(readFileSync(f.path, 'utf8')).toBe(before)
    expect(readFileSync(f.audit, 'utf8').trim().split('\n')).toHaveLength(2)
    expect(new DeliverableBook(f.path).list()[0]!.ownerScore).toBe(4)
  })
  it('binds a proof to the exact score, reason and team and expires it', () => {
    const f = fixture(); f.record()
    expect(f.book.score(f.capability(), 'primary', ID, 5, 'useful')).toMatchObject({ ok: false })
    vi.useFakeTimers(); const cap = f.capability(); vi.advanceTimersByTime(30_001)
    expect(f.book.score(cap, 'primary', ID, 4, 'useful')).toMatchObject({ ok: false })
  })
  it('never lets a legacy unscoped token score, and requires the explicit action on a scoped one', () => {
    const f = fixture(); f.record()
    // An unscoped token keeps its old authority everywhere else, but the owner's score is not inherited: an agent that
    // holds such a token must not grade its own team's work.
    const legacy = issueOwnerDelegate(f.store, 'legacy', 30, f.io)
    expect(f.proof(legacy.token)).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect(browserOwnerProof(f.owner, { ...f.request(legacy.token), method: 'GET' })).toMatchObject({ ok: true })
    writeFileSync(f.store, '{"delegates":[]}')
    const reader = issueOwnerDelegate(f.store, 'reader', 30, f.io, ['team.read'])
    expect(f.proof(reader.token)).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
    expect(browserOwnerProof(f.owner, { ...f.request(reader.token), method: 'GET' })).toMatchObject({ ok: true })
    writeFileSync(f.store, '{"delegates":[]}')
    const writer = issueOwnerDelegate(f.store, 'writer', 30, f.io, ['deliverable.score'])
    expect(f.book.score(f.capability(writer.token), 'primary', ID, 4, 'useful')).toMatchObject({ ok: true })
    const cap = f.capability(writer.token)
    revokeOwnerDelegate(f.store, writer.record.id, f.io)
    expect(f.book.score(cap, 'primary', ID, 4, 'useful')).toMatchObject({ ok: false })
  })
  it('refuses an audit failure before changing the score', () => {
    const f = fixture(); f.record()
    configureOwnerDelegates(new OwnerDelegates(f.store, join(f.dir, 'missing', 'audit.jsonl')))
    expect(f.book.score(f.capability(), 'primary', ID, 4, 'useful')).toMatchObject({ ok: false })
    expect(f.book.list()[0]!.ownerScore).toBeUndefined()
  })
})
