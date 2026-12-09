// @vitest-environment node
/**
 * #1308: the team state document has a size ceiling and stops growing with time. The planner (#990) and
 * `JsonRepositories.prune` were already on main with nothing calling them; this slice wires them. What ends and is older
 * than the keep window is moved — copied into a per-day archive first, then removed — and nothing is dropped when the
 * archive write fails. The switch off leaves the document exactly as it is.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config } from '../../src/config.ts'
import { JsonRepositories } from '../../src/superagent/host/store.ts'
import { applyStateRetention, RUNNER_ARCHIVE_MODES } from '../../src/superagent/host/state-retention-runner.ts'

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

  it('appending onto a truncated last line keeps every new row readable', () => {
    // A full disk or a crash mid-append leaves a line with no trailing newline, and that row's ticket is already gone
    // from the document. Without closing the fragment off, the first row of the next run would be glued to it.
    const old = ended('t-old', new Date(NOW - 5 * DAY).toISOString(), 'old')
    const { store, root } = storeWith([old])
    const dir = join(root, 'archive')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'state-2026-12-04.jsonl')
    writeFileSync(file, '{"kind":"ticket","row":{"id":"t-earlier"')
    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    expect(out.tickets).toBe(1)
    const raw = readFileSync(file, 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    const rows = raw.split('\n').filter(l => l !== '')
    // The fragment stays its own line and is skipped; the row this run archived parses.
    expect(rows).toHaveLength(2)
    expect(() => JSON.parse(rows[0]!)).toThrow()
    expect(JSON.parse(rows[1]!)).toMatchObject({ kind: 'ticket', row: { id: 't-old' } })
    // The complete rows of the whole file are exactly what was archived.
    const parsed = rows.flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
    expect(parsed.map(l => l.row.id)).toEqual(['t-old'])
  })

  it('a run after a clean append does not add a blank line', () => {
    const a = ended('t-a', new Date(NOW - 5 * DAY).toISOString(), 'a')
    const { store, root } = storeWith([a])
    applyStateRetention(store, { root, now: NOW, keepDays: 2 })
    const file = join(root, 'archive', 'state-2026-12-04.jsonl')
    const once = readFileSync(file, 'utf8')
    expect(once.endsWith('\n')).toBe(true)
    expect(once).not.toMatch(/\n\n/)
    // A freshly created archive must not open with a newline: treating "file absent" as "truncated tail" would
    // prepend one, which a reader that skips blank lines hides.
    expect(once.startsWith('\n')).toBe(false)
    // A later run appending to that same (already newline-terminated) file adds no blank line in between.
    const b = ended('t-b', new Date(Date.parse('2026-12-04T23:00:00.000Z')).toISOString(), 'b')
    writeFileSync(join(root, 'state.json'), JSON.stringify({ v: 1, triggers: [], dispositions: [], threads: [], tickets: [b], decisions: [], outbox: [] }))
    const again = applyStateRetention(new JsonRepositories(join(root, 'state.json')), { root, now: NOW, keepDays: 2 })
    expect(again.tickets).toBe(1)
    const twice = readFileSync(file, 'utf8')
    expect(twice).not.toMatch(/\n\n/)
    expect(twice.trim().split('\n').map(l => JSON.parse(l).row.id)).toEqual(['t-a', 't-b'])
  })

  it('all four row kinds are archived together, and the archive is owner-only', () => {
    // One scenario that carries a ticket, a decision, a trigger and an outbox row, so a mutation that quietly stops
    // archiving any one kind turns this red (the review found four of them surviving).
    const root = dir()
    const path = join(root, 'state.json')
    const at = new Date(NOW - 5 * DAY).toISOString()
    const ticket = ended('t-old', at, 'old')
    const decision = decisionOf('d-old', 't-old', at)
    const trigger = { id: 'g-old', text: 'a trigger', at, status: 'done' }
    const disposition = ['g-old', { decisionId: 'd-old', fanout: ['t-old'], acked: [], handbacks: [], context: [] }]
    const outboxRow = { message: { id: 'o-old', ticketId: 't-old', text: 'sent long ago' }, status: 'sent', queuedAt: at, sentAt: at }
    writeFileSync(path, JSON.stringify({ v: 1, triggers: [trigger], dispositions: [disposition], threads: [], tickets: [ticket], decisions: [decision], outbox: [outboxRow] }))
    const store = new JsonRepositories(path)
    expect(store.loadError).toBeUndefined()

    const out = applyStateRetention(store, { root, now: NOW, keepDays: 2 })

    expect(out).toMatchObject({ pruned: true, tickets: 1, decisions: 1, triggers: 1, outbox: 1 })
    const archived = readdirSync(join(root, 'archive')).flatMap(f => readFileSync(join(root, 'archive', f), 'utf8').trim().split('\n').map(l => JSON.parse(l)))
    expect(archived.map(l => l.kind).sort()).toEqual(['decision', 'outbox', 'ticket', 'trigger'])
    expect(archived.find(l => l.kind === 'outbox')!.row.message.text).toBe('sent long ago')
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown[]>
    expect(doc.tickets).toHaveLength(0)
    expect(doc.decisions).toHaveLength(0)
    expect(doc.triggers).toHaveLength(0)
    expect(doc.outbox).toHaveLength(0)
    // Nothing readable by another account on the host: the directory and each archive file are owner-only. Windows ignores
    // the mode node passes (a real archive there reports 0o666), so the bits are only assertable where they are honoured —
    // measured, not assumed: on win32 the same write yields 0666 whatever the caller asks for.
    if (process.platform !== 'win32') {
      expect(statSync(join(root, 'archive')).mode & 0o777).toBe(0o700)
      for (const f of readdirSync(join(root, 'archive'))) expect(statSync(join(root, 'archive', f)).mode & 0o777).toBe(0o600)
    } else {
      // On Windows the mode is not honoured; pin what the call asks for instead, so widening it cannot pass silently.
      expect(RUNNER_ARCHIVE_MODES).toEqual({ dir: 0o700, file: 0o600 })
    }
  })

  it('a window under one day is refused at config time, not hourly at runtime', () => {
    // The planner floors at one day, so 0.5 used to configure cleanly and then warn every hour while doing nothing.
    const resolve = (v: unknown): unknown => (Config as unknown as (i: unknown) => { superagentStateKeepDays: number })({ superagentStateKeepDays: v }).superagentStateKeepDays
    expect(resolve(undefined)).toBe(2)
    expect(resolve(0)).toBe(0)
    expect(resolve(1)).toBe(1)
    expect(() => resolve(0.5)).toThrow(/superagentStateKeepDays/)
    expect(() => resolve(-1)).toThrow(/superagentStateKeepDays/)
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
