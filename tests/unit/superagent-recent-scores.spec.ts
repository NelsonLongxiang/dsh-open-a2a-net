// @vitest-environment node
/** dsh-prompt-templates#140: a member's recent scores ride on its next assignment card (triage comment 7476617012 §3). */
import { describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import type { DeliverableRow } from '../../src/superagent/host/deliverables.ts'
import { RECENT_SCORE_POLICY, RECENT_SCORE_SECTION_CAP, clipReason, recentScoreNotes, scorerKind } from '../../src/superagent/host/recent-scores.ts'

let seq = 0
function row(over: Partial<DeliverableRow> & { memberSession: string }): DeliverableRow {
  const id = over.deliverableId ?? `d${String(++seq).padStart(7, '0')}`
  return {
    deliverableId: id, ticketIds: [id], team: null, seatId: null,
    window: { start: '2026-12-01T00:00:00.000Z', end: '2026-12-01T01:00:00.000Z' }, at: '2026-12-01T01:00:00.000Z',
    result: 'PR #1', to: 'owner', rework: 0, ...over,
  }
}
const scored = (session: string, score: number, scoredAt: string, extra: Partial<DeliverableRow> = {}) =>
  row({ memberSession: session, ownerScore: score, scoredAt, scoredBy: 'browser-owner', ownerReason: 'fine', ...extra })
const len = (lines: readonly string[]) => [...lines.join('\n')].length

describe('recentScoreNotes (#140)', () => {
  it('only the member\'s own deliveries', () => {
    const lines = recentScoreNotes([scored('me', 4, '2026-12-02T00:00:00Z', { deliverableId: 'mine0001' }), scored('other', 2, '2026-12-03T00:00:00Z', { deliverableId: 'theirs01' })], 'me')
    expect(lines.join('\n')).toContain('mine0001')
    expect(lines.join('\n')).not.toContain('theirs01')
  })
  it('only scored deliveries; none scored means no lines at all', () => {
    expect(recentScoreNotes([row({ memberSession: 'me' }), row({ memberSession: 'me' })], 'me')).toEqual([])
    const lines = recentScoreNotes([row({ memberSession: 'me', deliverableId: 'unscored' }), scored('me', 5, '2026-12-02T00:00:00Z', { deliverableId: 'scored01' })], 'me')
    expect(lines.join('\n')).toContain('scored01')
    expect(lines.join('\n')).not.toContain('unscored')
  })
  it('at most 3, the most recently scored first; each with id, score, scorer kind and rework', () => {
    const rows = [1, 2, 3, 4, 5].map(n => scored('me', n, `2026-12-0${String(n)}T00:00:00Z`, { deliverableId: `item000${String(n)}`, rework: n - 1 }))
    const lines = recentScoreNotes(rows, 'me')
    const items = lines.filter(l => l.startsWith('- '))
    expect(items).toHaveLength(3)
    expect(items.map(l => l.slice(2, 10))).toEqual(['item0005', 'item0004', 'item0003'])
    expect(items[0]).toContain('5/5')
    expect(items[0]).toContain('rework 4')
    expect(lines.at(-1)).toBe(RECENT_SCORE_POLICY)
    expect(lines.join('\n')).not.toMatch(/weight|team score:|\d+\s*\/\s*100/i)
  })
  it('a reason is cut to 120 characters and keeps its opening, so a 总调度代评 prefix stays visible', () => {
    const reason = '总调度代评，非属主亲评：' + '这件交付的接单回报没有写预计完成时点'.repeat(10)
    const lines = recentScoreNotes([scored('me', 2, '2026-12-02T00:00:00Z', { ownerReason: reason })], 'me')
    const item = lines.find(l => l.startsWith('- '))!
    const shown = item.slice(item.indexOf('reason: ') + 'reason: '.length)
    expect(shown.startsWith('总调度代评，非属主亲评：')).toBe(true)
    expect([...shown].length).toBe(121) // 120 characters and the ellipsis
    expect(clipReason('a\n b')).toBe('a b')
  })
  it('the whole section stays within 600 characters', () => {
    const long = (n: number) => scored('me', 3, `2026-12-0${String(n)}T00:00:00Z`, { deliverableId: 'x'.repeat(150) + String(n), ownerReason: '理'.repeat(500) })
    const lines = recentScoreNotes([long(1), long(2), long(3)], 'me')
    expect(lines.length).toBeGreaterThan(0)
    expect(len(lines)).toBeLessThanOrEqual(RECENT_SCORE_SECTION_CAP)
    expect(lines.at(-1)).toBe(RECENT_SCORE_POLICY)
  })
  it('a browser score is never labelled as the owner in person; a delegate token score is labelled as one', () => {
    expect(scorerKind('browser-owner')).toBe('browser')
    expect(scorerKind('delegate:abc')).toBe('delegate')
    const text = recentScoreNotes([scored('me', 4, '2026-12-02T00:00:00Z'), scored('me', 4, '2026-12-03T00:00:00Z', { scoredBy: 'delegate:d1' })], 'me').join('\n')
    expect(text).toContain('scored with a delegate token')
    expect(text).toContain('not proof the owner scored it in person')
    expect(text).not.toMatch(/本人|by the owner in person|scored by the owner/)
  })
})

describe('memberNotes wiring (#140)', () => {
  function host(rows: DeliverableRow[] | 'none') {
    const home = mkdtempSync(join(tmpdir(), 'recent-scores-'))
    if (rows !== 'none') {
      mkdirSync(join(home, 'superagent'), { recursive: true })
      writeFileSync(join(home, 'superagent', 'deliverables.json'), JSON.stringify({ version: 1, rows, events: Object.fromEntries(rows.map(r => [r.deliverableId, []])), pending: [] }))
    }
    const h = new SuperagentHost({ home, canvasTeam: (n: string) => n === 'team' ? { local: ['router', 'member'], remote: [] } : undefined, logger: { info() {}, warn() {} }, deliverToSession: () => true, interval: () => () => {} } as never)
    cleanupBeforeTempDirs(() => h.stop())
    expect(h.saveSettings({ canvas: 'team', router: 'router' }, () => true)).toMatchObject({ ok: true })
    const ticket = { mandate: { basis: {} } }
    return { h, notes: (member = 'member') => (h as unknown as { memberNotes: (m: string, t: unknown) => string[] }).memberNotes(member, ticket) }
  }
  it('no scored delivery: the member notes are byte for byte those of a host without a ledger', () => {
    const baseline = host('none').notes()
    expect(host([row({ memberSession: 'member' })]).notes()).toEqual(baseline)
    expect(host([scored('router', 4, '2026-12-02T00:00:00Z')]).notes()).toEqual(baseline)
  })
  it('scored deliveries of this member add the section after the existing notes', () => {
    const baseline = host('none').notes()
    const notes = host([scored('member', 2, '2026-12-02T00:00:00Z', { ownerReason: 'missed the ETA' })]).notes()
    expect(notes.slice(0, baseline.length)).toEqual(baseline)
    expect(notes.join('\n')).toContain('2/5')
    expect(notes.at(-1)).toBe(RECENT_SCORE_POLICY)
  })
  it('a ledger that cannot be read drops only this section; the rest of the card is unchanged', () => {
    const baseline = host('none').notes()
    const f = host([scored('member', 2, '2026-12-02T00:00:00Z')])
    ;(f.h as unknown as { deliverables: { forSession: () => never } }).deliverables.forSession = () => { throw Error('ledger unavailable') }
    expect(f.notes()).toEqual(baseline)
  })
})
