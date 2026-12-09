// @vitest-environment node
/**
 * #1308: the team state document has a size ceiling and stops growing with time. The planner (#990) and
 * `JsonRepositories.prune` were already on main with nothing calling them; this slice wires them. What ends and is older
 * than the keep window is moved — copied into a per-day archive first, then removed — and nothing is dropped when the
 * archive write fails. The switch off leaves the document exactly as it is.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { applyStateRetention } from '../../src/superagent/host/state-retention-runner.ts'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-09T12:00:00.000Z')
let dirs: string[] = []
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), 'sa-1308-')); dirs.push(d); return d }
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = [] })

type Row = Record<string, unknown>
/** A store whose document is written from given arrays, so a case can start from a fixed shape. */
function storeWith(tickets: Row[], decisions: Row[] = [], outbox: Row[] = []): { store: JsonRepositories; path: string; root: string } {
  const root = dir()
  const path = join(root, 'state.json')
  writeFileSync(path, JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets, decisions, outbox }))
  const store = new JsonRepositories(path)
  expect(store.loadError).toBeUndefined()
  return { store, path, root }
}
const ended = (id: string, endedAt: string, title: string): Row => ({ id, title, mandate: { scope: 'x'.repeat(200) }, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: endedAt, updatedAt: endedAt, ended: { at: endedAt, by: 'executor', outcome: 'completed' } })
const decisionOf = (id: string, ticketId: string, at: string): Row => ({ id, threadKey: 'k', triggerIds: [], ticketId, evalId: 'e', at, policyVersion: 1, mandate: 'm'.repeat(100), reason: 'r'.repeat(100) })

describe('#1308 the team state stops growing', () => {
  it('what ended before the keep window is archived per day and removed; the document shrinks', () => {
    const old = ended('t-old', new Date(NOW - 5 * DAY).toISOString(), 'old')
    const fresh = ended('t-new', new Date(NOW - 3 * 60 * 60 * 1000).toISOString(), 'new')
    const open: Row = { id: 't-open', title: 'open', mandate: {}, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: new Date(NOW - 9 * DAY).toISOString() }
    const { store, path, root } = storeWith([old, fresh, open], [decisionOf('d-old', 't-old', old.ended.at as string), decisionOf('d-new', 't-new', fresh.ended.at as string)])
    const before = readFileSync(path, 'utf8').length

    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })

    expect(out).toMatchObject({ pruned: true, tickets: 1, decisions: 1 })
    const doc = JSON.parse(readFileSync(path, 'utf8')) as { tickets: Row[]; decisions: Row[] }
    expect(doc.tickets.map(t => t.id).sort()).toEqual(['t-new', 't-open'])
    expect(doc.decisions.map(d => d.id)).toEqual(['d-new'])
    expect(readFileSync(path, 'utf8').length).toBeLessThan(before)
    // Read back from the per-day archive: every removed row is there, whole.
    const files = readdirSync(join(root, 'archive'))
    expect(files).toEqual(['state-2026-12-04.jsonl'])
    const lines = readFileSync(join(root, 'archive', files[0]!), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.kind + ':' + l.row.id).sort()).toEqual(['decision:d-old', 'ticket:t-old'])
    expect(lines.find(l => l.row.id === 't-old')!.row).toEqual(old)
  })

  it('nothing is removed when the archive cannot be written', () => {
    const old = ended('t-old', new Date(NOW - 5 * DAY).toISOString(), 'old')
    const { store, path, root } = storeWith([old])
    const before = readFileSync(path, 'utf8')
    // A directory where the archive file must go: the append fails.
    const { mkdirSync } = require('node:fs') as typeof import('node:fs')
    mkdirSync(join(root, 'archive'), { recursive: true })
    mkdirSync(join(root, 'archive', 'state-2026-12-04.jsonl'))

    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })

    expect(out).toMatchObject({ pruned: false, tickets: 0, reason: 'archive-write-failed' })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(JSON.parse(readFileSync(path, 'utf8')).tickets).toHaveLength(1)
  })

  it('the switch off (keepDays 0) leaves the document as it is', () => {
    const old = ended('t-old', new Date(NOW - 30 * DAY).toISOString(), 'old')
    const { store, path, root } = storeWith([old])
    const before = readFileSync(path, 'utf8')
    const out = applyStateRetention(store, { root, now: NOW, keepDays: 0 })
    expect(out).toMatchObject({ pruned: false, tickets: 0, reason: 'disabled' })
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('an empty plan rewrites nothing and writes no archive', () => {
    const fresh = ended('t-new', new Date(NOW - 1000).toISOString(), 'new')
    const { store, path, root } = storeWith([fresh])
    const before = readFileSync(path, 'utf8')
    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    expect(out).toMatchObject({ pruned: false, tickets: 0, reason: 'nothing-to-prune' })
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(root).some(n => n === 'archive')).toBe(false)
  })

  it('a later run on the same team appends to the same day file instead of making another', () => {
    // Both rows ended on 2026-12-04, but the second is still inside the window at the first run's clock.
    // `a` ended 12-04 12:00 and `b` 12-07 23:00 (still inside the 2-day window at NOW = 12-09 12:00).
    // At NOW + 1 day both are past it, and both ended on different days, so each lands in its own day file.
    const a = ended('t-a', new Date(NOW - 5 * DAY).toISOString(), 'a')
    const b = ended('t-b', new Date(Date.parse('2026-12-07T23:00:00.000Z')).toISOString(), 'b')
    const { store, root } = storeWith([a, b])
    const first = applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    expect(first.tickets).toBe(1)
    const file = join(root, 'archive', 'state-2026-12-04.jsonl')
    const read = (): number => readFileSync(file, 'utf8').trim().split('\n').length
    expect(read()).toBe(1)
    // A day later the second row is old enough too: it goes to its own day file, and the first file is untouched.
    const second = applyStateRetention(store, { root, now: NOW + DAY, keepDays: 2 })
    expect(second.tickets).toBe(1)
    expect(second.archives).toEqual(['state-2026-12-07.jsonl'])
    expect(read()).toBe(1)
    expect(readdirSync(join(root, 'archive')).sort()).toEqual(['state-2026-12-04.jsonl', 'state-2026-12-07.jsonl'])
    expect(readFileSync(join(root, 'archive', 'state-2026-12-07.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).tickets).toHaveLength(0)
  })

  it('rows that ended on one day all land in that one file, in one append', () => {
    // Three tickets ended on 2026-12-04 at different hours: one archive file, three lines.
    const at = (h: number): string => new Date(Date.parse(`2026-12-04T${String(h).padStart(2, '0')}:00:00.000Z`)).toISOString()
    const { store, root } = storeWith([ended('t-1', at(1), 'a'), ended('t-2', at(9), 'b'), ended('t-3', at(22), 'c')])
    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    expect(out.tickets).toBe(3)
    expect(out.archives).toEqual(['state-2026-12-04.jsonl'])
    const lines = readFileSync(join(root, 'archive', 'state-2026-12-04.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    expect(lines.map(l => l.row.id).sort()).toEqual(['t-1', 't-2', 't-3'])
    expect(lines.every(l => l.kind === 'ticket' && l.day === '2026-12-04' && l.archivedAt === new Date(NOW).toISOString())).toBe(true)
  })

  it('rolling keeps the document bounded across repeated runs', () => {
    const root = dir()
    const path = join(root, 'state.json')
    // Ten days of ended tickets, one per day, each with a decision.
    const tickets: Row[] = []
    const decisions: Row[] = []
    for (let i = 0; i < 10; i++) { const at = new Date(NOW - i * DAY).toISOString(); tickets.push(ended('t-' + i, at, 't' + i)); decisions.push(decisionOf('d-' + i, 't-' + i, at)) }
    writeFileSync(path, JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets, decisions, outbox: [] }))
    const store = new JsonRepositories(path)
    const before = readFileSync(path, 'utf8').length
    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    expect(out.tickets).toBe(7)
    expect(out.decisions).toBe(7)
    expect(readFileSync(path, 'utf8').length).toBeLessThan(before / 2)
    const doc = JSON.parse(readFileSync(path, 'utf8')) as { tickets: Row[] }
    expect(doc.tickets).toHaveLength(3)
    // A second run at the same moment finds nothing more to do.
    expect(applyStateRetention(store, { root, now: NOW, keepDays: 2 })).toMatchObject({ pruned: false, reason: 'nothing-to-prune' })
  })
})
