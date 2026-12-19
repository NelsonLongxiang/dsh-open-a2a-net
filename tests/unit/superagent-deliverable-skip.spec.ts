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
    expect(res).toMatchObject({ ok: true, deliverable: { deliverableId: id, disposition: 'skip', ownerReason: '中间过程单', skippedBy: 'browser-owner' } })
    expect((res.deliverable as DeliverableRow).ownerScore).toBeUndefined()
    expect((res.deliverable as DeliverableRow).scoredAt).toBeUndefined()
    expect((res.deliverable as DeliverableRow).scoredBy).toBeUndefined()
    expect((res.deliverable as DeliverableRow).skippedAt).toMatch(/^2026-12-08T/)
    // Reload from disk succeeds and keeps exact disposition
    const reloaded = new DeliverableBook(f.ledgerPath)
    expect(reloaded.ready).toBe(true)
    expect(reloaded.list()[0]).toMatchObject({ deliverableId: id, disposition: 'skip', ownerReason: '中间过程单', skippedBy: 'browser-owner' })
    expect(reloaded.list()[0]!.ownerScore).toBeUndefined()
    expect(reloaded.list()[0]!.scoredAt).toBeUndefined()
    expect(reloaded.list()[0]!.scoredBy).toBeUndefined()
    // Audit line records skip-intent without leaking reason text
    const audit = readFileSync(f.auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(audit.at(-1)).toMatchObject({ action: 'deliverable.score', phase: 'skip-intent', team: 'primary', target: id, disposition: 'skip' })
    expect(JSON.stringify(audit.at(-1))).not.toContain('中间过程单')
  })

  it('persists skipped rows in a schema readable by the prior host validRow on rollback (#1246 review #4)', () => {
    const f = makeFixture()
    const id = 'roll1111back2222aaaa3333bbbb4444'
    f.addRow(id)
    const proof = f.mint({ team: 'primary', id, disposition: 'skip', reason: '中间过程单', feedback: '附注' })
    expect(f.book.skip(proof, 'primary', id, '中间过程单', '附注').ok).toBe(true)
    const persisted = JSON.parse(readFileSync(f.ledgerPath, 'utf8')) as { version: number; rows: Array<Record<string, unknown>> }
    const row = persisted.rows[0]!
    // Prior next/0.8 validRow required scoredAt & scoredBy to be undefined whenever ownerScore is undefined.
    const priorText = (x: unknown, limit: number): boolean => typeof x === 'string' && x.trim() !== '' && x.length <= limit
    const priorTime = (x: unknown): boolean => typeof x === 'string' && Number.isFinite(Date.parse(x))
    const passesPriorValidRow =
      (row.ownerScore === undefined || Number.isInteger(row.ownerScore) && (row.ownerScore as number) >= 1 && (row.ownerScore as number) <= 5)
      && (row.ownerReason === undefined || typeof row.ownerReason === 'string' && row.ownerReason.length <= 2000)
      && (row.feedback === undefined || typeof row.feedback === 'string' && row.feedback.length <= 2000)
      && (row.ownerScore === undefined ? row.scoredAt === undefined && row.scoredBy === undefined : priorTime(row.scoredAt) && priorText(row.scoredBy, 500))
    expect(passesPriorValidRow).toBe(true)
    expect(row.scoredAt).toBeUndefined()
    expect(row.scoredBy).toBeUndefined()
    expect(typeof row.skippedAt).toBe('string')
    expect(row.skippedBy).toBe('browser-owner')
  })

  it('is idempotent on identical skip and supports reversible scored <-> skip transitions', () => {
    const f = makeFixture()
    const id = 'bbbb1111cccc2222dddd3333eeee4444'
    f.addRow(id)
    // First score 4
    const p1 = f.mint({ team: 'primary', id, score: 4, reason: '初评', feedback: 'f1' })
    const r1 = f.book.score(p1, 'primary', id, 4, '初评', 'f1')
    expect(r1).toMatchObject({ ok: true, deliverable: { ownerScore: 4, scoredBy: 'browser-owner' } })
    expect((r1.deliverable as DeliverableRow).skippedAt).toBeUndefined()
    expect((r1.deliverable as DeliverableRow).skippedBy).toBeUndefined()
    // Transition scored -> skip clears ownerScore, scoredAt, scoredBy
    const p2 = f.mint({ team: 'primary', id, disposition: 'skip', reason: '误把过程单当交付', feedback: '' })
    const r2 = f.book.skip(p2, 'primary', id, '误把过程单当交付', '')
    expect(r2).toMatchObject({ ok: true, deliverable: { disposition: 'skip', ownerReason: '误把过程单当交付', skippedBy: 'browser-owner' } })
    const skippedAt = (r2.deliverable as DeliverableRow).skippedAt
    expect(skippedAt).toBeTruthy()
    expect((r2.deliverable as DeliverableRow).ownerScore).toBeUndefined()
    expect((r2.deliverable as DeliverableRow).scoredAt).toBeUndefined()
    expect((r2.deliverable as DeliverableRow).scoredBy).toBeUndefined()
    // Duplicate identical skip keeps skippedAt unchanged
    const p3 = f.mint({ team: 'primary', id, disposition: 'skip', reason: '误把过程单当交付', feedback: '' })
    const r3 = f.book.skip(p3, 'primary', id, '误把过程单当交付', '')
    expect(r3).toMatchObject({ ok: true, duplicate: true })
    expect((r3.deliverable as DeliverableRow).skippedAt).toBe(skippedAt)
    // Transition skip -> scored clears disposition, skippedAt, skippedBy
    const p4 = f.mint({ team: 'primary', id, score: 5, reason: '确认为最终交付', feedback: '' })
    const r4 = f.book.score(p4, 'primary', id, 5, '确认为最终交付', '')
    expect(r4).toMatchObject({ ok: true, deliverable: { ownerScore: 5, ownerReason: '确认为最终交付', scoredBy: 'browser-owner' } })
    expect((r4.deliverable as DeliverableRow).disposition).toBeUndefined()
    expect((r4.deliverable as DeliverableRow).skippedAt).toBeUndefined()
    expect((r4.deliverable as DeliverableRow).skippedBy).toBeUndefined()
  })

  it('clears skip disposition back to pending review when rework completes via complete() (#1246 review #1)', () => {
    const f = makeFixture()
    const draftId = 'draft1111aaaa2222bbbb3333cccc4444'
    const finalId = 'final1111aaaa2222bbbb3333cccc4444'
    f.book.complete(f.book.prepare({
      deliverableId: draftId, ticketIds: [draftId], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: AT, reportingTicket: draftId, assignmentId: 'asg-draft',
      input: { result: 'draft', to: 'owner' }, reworkEvents: [],
    }))
    const pSkip = f.mint({ team: 'primary', id: draftId, disposition: 'skip', reason: '草稿不评', feedback: '旧反馈' })
    expect(f.book.skip(pSkip, 'primary', draftId, '草稿不评', '旧反馈').ok).toBe(true)

    // Duplicate ready without a new rework event stays a no-op and preserves skip
    const dup = f.book.complete(f.book.prepare({
      deliverableId: draftId, ticketIds: [draftId], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: '2026-12-08T00:05:00.000Z', reportingTicket: draftId, assignmentId: 'asg-draft',
      input: { result: 'draft', to: 'owner' }, reworkEvents: [],
    }))
    expect(dup.disposition).toBe('skip')

    // Rework delivery with a new rework event clears skip and returns the final row to unrated/pending
    const reworked = f.book.complete(f.book.prepare({
      deliverableId: finalId, ticketIds: [draftId, finalId], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: '2026-12-08T00:10:00.000Z', reportingTicket: finalId, assignmentId: 'asg-final',
      input: { result: 'final result', to: 'owner' }, reworkEvents: ['rework-evt-1'],
    }))
    expect(reworked).toMatchObject({ deliverableId: finalId, result: 'final result', rework: 1 })
    expect(reworked.disposition).toBeUndefined()
    expect(reworked.ownerReason).toBeUndefined()
    expect(reworked.feedback).toBeUndefined()
    expect(reworked.skippedAt).toBeUndefined()
    expect(reworked.skippedBy).toBeUndefined()
    expect(reworked.scoredAt).toBeUndefined()
    expect(reworked.scoredBy).toBeUndefined()
    expect(reworked.ownerScore).toBeUndefined()
    const reloaded = new DeliverableBook(f.ledgerPath)
    expect(reloaded.ready).toBe(true)
    expect(reloaded.list()[0]!.disposition).toBeUndefined()

    // Contrast: a real ownerScore still survives rework (existing contract)
    const pScore = f.mint({ team: 'primary', id: finalId, score: 3, reason: '需小改', feedback: 'fb' })
    expect(f.book.score(pScore, 'primary', finalId, 3, '需小改', 'fb').ok).toBe(true)
    const reworkedScored = f.book.complete(f.book.prepare({
      deliverableId: 'final2222aaaa2222bbbb3333cccc4444', ticketIds: [draftId, finalId, 'final2222aaaa2222bbbb3333cccc4444'],
      team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: '2026-12-08T00:20:00.000Z', reportingTicket: 'final2222aaaa2222bbbb3333cccc4444', assignmentId: 'asg-final-2',
      input: { result: 'final result v2', to: 'owner' }, reworkEvents: ['rework-evt-1', 'rework-evt-2'],
    }))
    expect(reworkedScored.ownerScore).toBe(3)
    expect(reworkedScored.ownerReason).toBe('需小改')
  })

  it('clears skip disposition back to pending review when recoverIntegrations() replaces a skipped root row (#1246 review #1)', () => {
    const f = makeFixture()
    const rootId = 'root1111aaaa2222bbbb3333cccc4444'
    const childA = 'chld1111aaaa2222bbbb3333cccc4444'
    const childB = 'chld2222aaaa2222bbbb3333cccc4444'
    f.book.complete(f.book.prepare({
      deliverableId: rootId, ticketIds: [rootId], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: AT, reportingTicket: rootId, assignmentId: 'asg-root',
      input: { result: 'interim draft', to: 'owner' }, reworkEvents: [],
    }))
    const pSkip = f.mint({ team: 'primary', id: rootId, disposition: 'skip', reason: '拆分前中间态', feedback: '旧附注' })
    expect(f.book.skip(pSkip, 'primary', rootId, '拆分前中间态', '旧附注').ok).toBe(true)

    f.book.prepare({
      deliverableId: rootId, ticketIds: [rootId, childA], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: '2026-12-08T00:15:00.000Z', reportingTicket: childA, assignmentId: 'asg-a',
      input: { result: 'part-a', to: 'owner' }, reworkEvents: [],
    })
    f.book.prepare({
      deliverableId: rootId, ticketIds: [rootId, childB], team: 'primary', memberSession: 'session-m1', seatId: 'seat-1',
      start: AT, at: '2026-12-08T00:16:00.000Z', reportingTicket: childB, assignmentId: 'asg-b',
      input: { result: 'part-b', to: 'owner' }, reworkEvents: [],
    })
    const declarations = f.book.pendingFor(rootId)
    f.book.prepareIntegration({
      root: rootId, children: [childA, childB], declarations, by: 'router-1',
      at: '2026-12-08T00:20:00.000Z', input: { result: 'integrated final', to: 'owner' },
      text: 'final integrated delivery', splitVersion: 'a'.repeat(64),
    })
    f.book.recoverIntegrations(() => true, () => true)

    const integrated = f.book.list().find(r => r.deliverableId === rootId)!
    expect(integrated).toBeDefined()
    expect(integrated.result).toBe('integrated final')
    expect(integrated.disposition).toBeUndefined()
    expect(integrated.ownerReason).toBeUndefined()
    expect(integrated.feedback).toBeUndefined()
    expect(integrated.skippedAt).toBeUndefined()
    expect(integrated.skippedBy).toBeUndefined()
    expect(integrated.scoredAt).toBeUndefined()
    expect(integrated.scoredBy).toBeUndefined()
    expect(integrated.ownerScore).toBeUndefined()
    const reloaded = new DeliverableBook(f.ledgerPath)
    expect(reloaded.ready).toBe(true)
  })

  it('refuses blank reason, cross-mode proof reuse, reason/feedback substitution, and unwritable audit', () => {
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
    // Capability is bound to exact reason and feedback (#1246 review non-blocking)
    const reasonBoundCap = f.mint({ team: 'primary', id, disposition: 'skip', reason: '原理由', feedback: '原反馈' })
    expect(f.book.skip(reasonBoundCap, 'primary', id, '篡改后的理由', '原反馈')).toMatchObject({ ok: false, code: 'owner-proof' })
    const feedbackBoundCap = f.mint({ team: 'primary', id, disposition: 'skip', reason: '原理由', feedback: '原反馈' })
    expect(f.book.skip(feedbackBoundCap, 'primary', id, '原理由', '篡改后的反馈')).toMatchObject({ ok: false, code: 'owner-proof' })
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
      ['both ownerScore and disposition', row => { row.ownerScore = 4; row.scoredAt = AT; row.scoredBy = 'browser-owner' }],
      ['unknown disposition value', row => { row.disposition = 'dismissed' }],
      ['skip with blank ownerReason', row => { row.ownerReason = '   ' }],
      ['skip missing ownerReason', row => { delete row.ownerReason }],
      ['skip missing skippedAt', row => { delete row.skippedAt }],
      ['skip missing skippedBy', row => { delete row.skippedBy }],
      ['skip carrying scoredAt', row => { row.scoredAt = AT }],
      ['skip carrying scoredBy', row => { row.scoredBy = 'browser-owner' }],
      ['unrated carrying skippedAt', row => { delete row.disposition; delete row.skippedBy; delete row.ownerReason }],
      ['scored carrying skippedAt', row => { delete row.disposition; row.ownerScore = 4; row.scoredAt = AT; row.scoredBy = 'browser-owner' }],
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

  it('reads a score a rolled-back host wrote over a skipped row: the later score stands (#1244)', () => {
    const f = makeFixture()
    const id = 'eeee1111ffff2222aaaa3333bbbb4444'
    f.addRow(id)
    const p = f.mint({ team: 'primary', id, disposition: 'skip', reason: '过程单', feedback: '' })
    expect(f.book.skip(p, 'primary', id, '过程单', '').ok).toBe(true)
    const raw = JSON.parse(readFileSync(f.ledgerPath, 'utf8'))
    const skippedAt = raw.rows[0].skippedAt as string
    // The prior release's score() spreads the row it read and adds only its own fields.
    for (const scoredAt of [skippedAt, '2026-12-09T00:00:00.000Z']) {
      const clone = structuredClone(raw)
      Object.assign(clone.rows[0], { ownerScore: 4, ownerReason: '看过了', feedback: '', scoredAt, scoredBy: 'browser-owner' })
      writeFileSync(f.ledgerPath, JSON.stringify(clone))
      const loaded = new DeliverableBook(f.ledgerPath, () => '2026-12-10T00:00:00.000Z', 'primary')
      expect(loaded.ready).toBe(true)
      const row = loaded.list()[0]!
      expect(row).toMatchObject({ ownerScore: 4, ownerReason: '看过了', scoredAt, scoredBy: 'browser-owner' })
      expect(row).not.toHaveProperty('disposition')
      expect(row).not.toHaveProperty('skippedAt')
      expect(row).not.toHaveProperty('skippedBy')
      // The next write keeps only the settled shape.
      const again = f.mint({ team: 'primary', id, score: 5, reason: '改判', feedback: '' })
      expect(loaded.score(again, 'primary', id, 5, '改判', '').ok).toBe(true)
      const saved = JSON.parse(readFileSync(f.ledgerPath, 'utf8')).rows[0]
      expect(saved).not.toHaveProperty('disposition')
      expect(saved).not.toHaveProperty('skippedAt')
      expect(new DeliverableBook(f.ledgerPath).ready).toBe(true)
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
