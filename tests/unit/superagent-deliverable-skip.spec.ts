// @vitest-environment node
/** #1244 (dsh-prompt-templates#140): deliverable 'skip' ("不评") disposition contract, proof binding, reload validation, and recent-score exclusion. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { DeliverableBook, type DeliverableRow } from '../../src/superagent/host/deliverables.ts'
import { OwnerDelegates } from '../../src/superagent/host/owner-delegate.ts'
import { configureOwnerDelegates, deliverableScoreProof, type ScoreTarget } from '../../src/superagent/host/owner-proof.ts'
import { recentScoreNotes } from '../../src/superagent/host/recent-scores.ts'

const AT = '2026-12-08T00:00:00.000Z'
const ownerConn = { browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'owner' } }) }
const postReq = (headers: Record<string, string> = {}) => ({ method: 'POST', url: '/__dsh_a2a/superagent/deliverables', headers })

afterEach(() => { configureOwnerDelegates(undefined) })

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'deliverable-skip-'))
  const auditPath = join(dir, 'audit.jsonl')
  const ledgerPath = join(dir, 'deliverables.json')
  const delegates = new OwnerDelegates(join(dir, 'delegates.json'), auditPath)
  configureOwnerDelegates(delegates)
  let tick = 0
  const now = () => `2026-12-08T01:00:${String(++tick).padStart(2, '0')}.000Z`
  const book = new DeliverableBook(ledgerPath, now, 'primary')
  const addRow = (id: string, memberSession = 'session-m1') => book.complete(book.prepare({
    deliverableId: id, ticketIds: [id], team: 'primary', memberSession, seatId: 'seat-1',
    start: AT, at: AT, reportingTicket: id, assignmentId: `asg-${id}`,
    input: { result: `result-${id}`, to: 'owner' }, reworkEvents: [],
  }))
  const mint = (target: ScoreTarget, headers: Record<string, string> = {}) => {
    const out = deliverableScoreProof(ownerConn, postReq(headers), target)
    if (!out.ok) throw Error(`unexpected proof refusal: ${out.code}`)
    return out.capability
  }
  return { dir, auditPath, ledgerPath, delegates, book, addRow, mint }
}

describe('deliverable skip ("不评") disposition (#1244 / dsh-prompt-templates#140)', () => {
  it('marks a delivery as skip with mandatory trimmed reason, writes skip-intent audit, and survives reload', () => {
    const f = makeFixture()
    const id = 'aaaa1111bbbb2222cccc3333dddd4444'
    f.addRow(id)
    const proof = f.mint({ team: 'primary', id, disposition: 'skip', reason: '中间过程单', feedback: '' })
    const res = f.book.skip(proof, 'primary', id, '  中间过程单  ', '')
    expect(res).toMatchObject({ ok: true, deliverable: { deliverableId: id, disposition: 'skip', ownerReason: '中间过程单', scoredBy: 'browser-owner' } })
    expect((res.deliverable as DeliverableRow).ownerScore).toBeUndefined()
    // Reload from disk succeeds and keeps exact disposition
    const reloaded = new DeliverableBook(f.ledgerPath)
    expect(reloaded.ready).toBe(true)
    expect(reloaded.list()[0]).toMatchObject({ deliverableId: id, disposition: 'skip', ownerReason: '中间过程单', scoredBy: 'browser-owner' })
    expect(reloaded.list()[0]!.ownerScore).toBeUndefined()
    // Audit line records skip-intent without leaking reason text
    const audit = readFileSync(f.auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(audit.at(-1)).toMatchObject({ action: 'deliverable.score', phase: 'skip-intent', team: 'primary', target: id, disposition: 'skip' })
    expect(JSON.stringify(audit.at(-1))).not.toContain('中间过程单')
  })

  it('is idempotent on identical skip and supports reversible scored <-> skip transitions', () => {
    const f = makeFixture()
    const id = 'bbbb1111cccc2222dddd3333eeee4444'
    f.addRow(id)
    // First score 4
    const p1 = f.mint({ team: 'primary', id, score: 4, reason: '初评', feedback: 'f1' })
    const r1 = f.book.score(p1, 'primary', id, 4, '初评', 'f1')
    expect(r1).toMatchObject({ ok: true, deliverable: { ownerScore: 4 } })
    // Transition scored -> skip clears ownerScore
    const p2 = f.mint({ team: 'primary', id, disposition: 'skip', reason: '误把过程单当交付', feedback: '' })
    const r2 = f.book.skip(p2, 'primary', id, '误把过程单当交付', '')
    expect(r2).toMatchObject({ ok: true, deliverable: { disposition: 'skip', ownerReason: '误把过程单当交付' } })
    const skippedAt = (r2.deliverable as DeliverableRow).scoredAt
    expect((r2.deliverable as DeliverableRow).ownerScore).toBeUndefined()
    // Duplicate identical skip keeps scoredAt unchanged
    const p3 = f.mint({ team: 'primary', id, disposition: 'skip', reason: '误把过程单当交付', feedback: '' })
    const r3 = f.book.skip(p3, 'primary', id, '误把过程单当交付', '')
    expect(r3).toMatchObject({ ok: true, duplicate: true })
    expect((r3.deliverable as DeliverableRow).scoredAt).toBe(skippedAt)
    // Transition skip -> scored clears disposition
    const p4 = f.mint({ team: 'primary', id, score: 5, reason: '确认为最终交付', feedback: '' })
    const r4 = f.book.score(p4, 'primary', id, 5, '确认为最终交付', '')
    expect(r4).toMatchObject({ ok: true, deliverable: { ownerScore: 5, ownerReason: '确认为最终交付' } })
    expect((r4.deliverable as DeliverableRow).disposition).toBeUndefined()
  })

  it('refuses blank reason, cross-mode proof reuse (score proof -> skip / skip proof -> score), and unwritable audit', () => {
    const f = makeFixture()
    const id = 'cccc1111dddd2222eeee3333ffff4444'
    f.addRow(id)
    // Blank / whitespace / missing reason refused before consuming proof
    const pBlank = f.mint({ team: 'primary', id, disposition: 'skip', reason: 'valid', feedback: '' })
    expect(f.book.skip(pBlank, 'primary', id, '   ', '')).toMatchObject({ ok: false, code: 'reason' })
    expect(f.book.skip(pBlank, 'primary', id, undefined, '')).toMatchObject({ ok: false, code: 'reason' })
    // A score capability cannot be consumed by skip(), and a skip capability cannot be consumed by score()
    const scoreCap = f.mint({ team: 'primary', id, score: 4, reason: 'ok', feedback: '' })
    expect(f.book.skip(scoreCap, 'primary', id, 'ok', '')).toMatchObject({ ok: false, code: 'owner-proof' })
    const skipCap = f.mint({ team: 'primary', id, disposition: 'skip', reason: 'ok', feedback: '' })
    expect(f.book.score(skipCap, 'primary', id, 4, 'ok', '')).toMatchObject({ ok: false, code: 'owner-proof' })
    expect(f.book.list()[0]!.disposition).toBeUndefined()
    expect(f.book.list()[0]!.ownerScore).toBeUndefined()
    // Unwritable audit fails closed
    configureOwnerDelegates({ check: () => ({ ok: false, reason: 'unknown' }), audit: () => false })
    const pAudit = f.mint({ team: 'primary', id, disposition: 'skip', reason: 'audit-fail', feedback: '' })
    expect(f.book.skip(pAudit, 'primary', id, 'audit-fail', '')).toMatchObject({ ok: false, code: 'owner-proof' })
    expect(f.book.list()[0]!.disposition).toBeUndefined()
  })

  it('fails closed on reload when persisted ledger violates skip invariants', () => {
    const base = makeFixture()
    const id = 'dddd1111eeee2222ffff3333aaaa4444'
    base.addRow(id)
    const p = base.mint({ team: 'primary', id, disposition: 'skip', reason: '过程单', feedback: '' })
    expect(base.book.skip(p, 'primary', id, '过程单', '').ok).toBe(true)
    const validRaw = JSON.parse(readFileSync(base.ledgerPath, 'utf8'))

    const corruptCases: Array<[string, (row: Record<string, unknown>) => void]> = [
      ['both ownerScore and disposition', row => { row.ownerScore = 4 }],
      ['unknown disposition value', row => { row.disposition = 'dismissed' }],
      ['skip with blank ownerReason', row => { row.ownerReason = '   ' }],
      ['skip missing ownerReason', row => { delete row.ownerReason }],
      ['skip missing scoredAt', row => { delete row.scoredAt }],
      ['skip missing scoredBy', row => { delete row.scoredBy }],
    ]
    for (const [label, mutate] of corruptCases) {
      const clone = structuredClone(validRaw)
      mutate(clone.rows[0])
      const path = join(base.dir, `corrupt-${label.replace(/\W+/g, '_')}.json`)
      writeFileSync(path, JSON.stringify(clone))
      const loaded = new DeliverableBook(path)
      expect(loaded.ready, `expected corrupt case "${label}" to fail closed`).toBe(false)
    }
  })

  it('excludes skipped rows from recentScoreNotes without consuming any of the 3 feedback slots', () => {
    const f = makeFixture()
    // 3 real scored rows + 2 newer skipped rows for the same member
    const ids = ['s1111111', 's2222222', 's3333333', 'k4444444', 'k5555555']
    for (const id of ids) f.addRow(id, 'session-m1')
    for (const [idx, id] of ids.slice(0, 3).entries()) {
      const score = idx + 3
      const p = f.mint({ team: 'primary', id, score, reason: `reason-${id}`, feedback: '' })
      expect(f.book.score(p, 'primary', id, score, `reason-${id}`, '').ok).toBe(true)
    }
    for (const id of ids.slice(3)) {
      const p = f.mint({ team: 'primary', id, disposition: 'skip', reason: '中间过程单', feedback: '' })
      expect(f.book.skip(p, 'primary', id, '中间过程单', '').ok).toBe(true)
    }
    const lines = recentScoreNotes(f.book.list(), 'session-m1')
    const items = lines.filter(l => l.startsWith('- '))
    expect(items).toHaveLength(3)
    expect(items.map(l => l.slice(2, 10))).toEqual(['s3333333', 's2222222', 's1111111'])
    expect(lines.join('\n')).not.toContain('k4444444')
    expect(lines.join('\n')).not.toContain('k5555555')

    // A member with ONLY skipped rows produces [] (assignment card byte-for-byte unchanged)
    f.addRow('onlyskip1', 'session-m2')
    const pOnly = f.mint({ team: 'primary', id: 'onlyskip1', disposition: 'skip', reason: '纯过程单', feedback: '' })
    expect(f.book.skip(pOnly, 'primary', 'onlyskip1', '纯过程单', '').ok).toBe(true)
    expect(recentScoreNotes(f.book.list(), 'session-m2')).toEqual([])

    // Changing a scored row to skip removes it from recentScoreNotes
    const pChange = f.mint({ team: 'primary', id: 's3333333', disposition: 'skip', reason: '改判为不评', feedback: '' })
    expect(f.book.skip(pChange, 'primary', 's3333333', '改判为不评', '').ok).toBe(true)
    const afterChange = recentScoreNotes(f.book.list(), 'session-m1')
    expect(afterChange.filter(l => l.startsWith('- ')).map(l => l.slice(2, 10))).toEqual(['s2222222', 's1111111'])

    // Defensive check: even a synthetic row carrying both disposition:'skip' and ownerScore is excluded
    const syntheticCorrupt: DeliverableRow = { ...f.book.list().find(r => r.deliverableId === 's1111111')!, disposition: 'skip' }
    expect(recentScoreNotes([syntheticCorrupt], 'session-m1')).toEqual([])
  })
})
