import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  archivedTickets, ticketDirsView, ticketLedger, TICKET_DIRS_FOLDER,
  type ArchiveCache, type DirEntry, type LedgerTeam, type ReadDir, type TicketLedgerEntry,
} from '../../src/superagent/host/ticket-dirs.ts'

const hex = (c: string): string => c.repeat(32)
const A = hex('a'), B = hex('b'), C = hex('c'), D = hex('d'), E = hex('e'), F = hex('f'), G = hex('1')

/** An in-memory tree: a path maps to its children; a path that is absent throws as an unreadable directory does. */
function tree(dirs: Record<string, readonly (string | DirEntry)[]>): { readDir: ReadDir; reads: string[] } {
  const reads: string[] = []
  const readDir: ReadDir = (path) => {
    reads.push(path)
    const children = dirs[path]
    if (children === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return children.map(child => typeof child === 'string' ? { name: child, directory: true } : child)
  }
  return { readDir, reads }
}

describe('#1420 ticketDirsView', () => {
  const ledger = new Map<string, TicketLedgerEntry>([
    [A, { state: 'open', team: '' }],
    [B, { state: 'ended', team: 'ops', endedAt: '2026-12-01T00:00:00.000Z', outcome: 'completed' }],
    [D, { state: 'ended', team: '' }],
    [F, { state: 'open', team: '' }],
  ])
  const layout = {
    '/ws': [A, B, C, 'repo', '.hidden', '.worktrees', TICKET_DIRS_FOLDER, { name: E, directory: false }],
    '/ws/repo/.worktrees': [D, 'feature-x'],
    '/ws/.worktrees': [G],
    [`/ws/${TICKET_DIRS_FOLDER}`]: ['2026-12', 'not-a-month'],
    [`/ws/${TICKET_DIRS_FOLDER}/2026-12`]: [F, 'scratch'],
    [`/ws/${TICKET_DIRS_FOLDER}/not-a-month`]: [hex('9')],
    '/ws/.hidden/.worktrees': [hex('8')],
    '/ws/repo': ['.worktrees', 'src'],
  }

  it('finds every layout by name, classifies it against the ledger and counts all rows', () => {
    const { readDir } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws'], ledger, now: '2026-12-15T10:00:00.000Z', limit: 100, readDir })
    // Sorted by path: '/ws/.worktrees/…' < '/ws/a2a-tickets/…' < '/ws/aaa…' < … < '/ws/repo/…'.
    expect(view.rows.map(row => [row.ticketId, row.layout, row.state])).toEqual([
      [G, 'worktree', 'unknown'],
      [F, 'ticket-dir', 'open'],
      [A, 'root', 'open'],
      [B, 'root', 'ended'],
      [C, 'root', 'unknown'],
      [D, 'worktree', 'ended'],
    ])
    expect(view.rows.find(row => row.ticketId === B)).toEqual({
      ticketId: B, path: join('/ws', B), root: '/ws', layout: 'root', state: 'ended', team: 'ops', endedAt: '2026-12-01T00:00:00.000Z', outcome: 'completed',
    })
    expect(view.rows.find(row => row.ticketId === C)).toEqual({ ticketId: C, path: join('/ws', C), root: '/ws', layout: 'root', state: 'unknown' })
    expect(view.counts).toEqual({ total: 6, open: 2, ended: 2, unknown: 2, root: 3, worktree: 2, ticketDir: 1 })
    // The hex-named file, the hidden checkout's worktrees, a month folder with the wrong name and non-hex names are left out.
    expect(view.rows.map(row => row.ticketId)).not.toContain(E)
    expect(view.rows.map(row => row.ticketId)).not.toContain(hex('8'))
    expect(view.rows.map(row => row.ticketId)).not.toContain(hex('9'))
    expect(view.roots).toEqual([{ path: '/ws', readable: true, entries: 7, ticketDirs: 6 }])
    expect(view).toMatchObject({ at: '2026-12-15T10:00:00.000Z', truncated: false })
  })

  it('reports an unreadable root, skips relative and repeated roots, and lists a nested root once per directory', () => {
    const { readDir, reads } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws', '/ws/repo', '/gone', 'relative/ws', '', '/ws'], ledger, now: 'now', limit: 100, readDir })
    expect(view.roots).toEqual([
      { path: '/ws', readable: true, entries: 7, ticketDirs: 6 },
      { path: '/ws/repo', readable: true, entries: 2, ticketDirs: 0 },
      { path: '/gone', readable: false, entries: 0, ticketDirs: 0 },
    ])
    expect(view.counts.total).toBe(6)
    expect(reads).not.toContain('relative/ws')
  })

  it('cuts the rows at the limit and says so, while the counts keep covering every row', () => {
    const { readDir } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws'], ledger, now: 'now', limit: 2, readDir })
    expect(view.rows).toHaveLength(2)
    expect(view.truncated).toBe(true)
    expect(view.counts.total).toBe(6)
  })
})

describe('#1420 ticketLedger', () => {
  const team = (id: string, live: readonly { id: string; ended?: { at?: string; outcome?: string } }[], archived: Record<string, { endedAt?: string; outcome?: string }> = {}): LedgerTeam => ({
    id, forEachTicket: (visit) => { for (const ticket of live) visit(ticket) }, archived: () => new Map(Object.entries(archived)),
  })

  it('takes live tickets first, then archived ones as ended, and keeps the first team that names an id', () => {
    const ledger = ticketLedger([
      team('', [{ id: A }, { id: B, ended: { at: '2026-12-02T00:00:00.000Z', outcome: 'dropped' } }], { [B]: { endedAt: 'archived-copy' }, [C]: { endedAt: '2026-11-20T00:00:00.000Z', outcome: 'completed' } }),
      team('ops', [{ id: A, ended: { at: 'other-team' } }, { id: D }]),
    ])
    expect(Object.fromEntries(ledger)).toEqual({
      [A]: { state: 'open', team: '' },
      [B]: { state: 'ended', team: '', endedAt: '2026-12-02T00:00:00.000Z', outcome: 'dropped' },
      [C]: { state: 'ended', team: '', endedAt: '2026-11-20T00:00:00.000Z', outcome: 'completed' },
      [D]: { state: 'open', team: 'ops' },
    })
  })

  it('reads a one-shot iterable of teams in both passes', () => {
    function* teams(): Generator<LedgerTeam> { yield team('', [], { [C]: {} }) }
    expect(ticketLedger(teams()).get(C)).toEqual({ state: 'ended', team: '' })
  })
})

describe('#1420 archivedTickets', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  const archive = (): string => { const root = mkdtempSync(join(tmpdir(), 'a2a-ticket-dirs-')); dirs.push(root); const dir = join(root, 'archive'); mkdirSync(dir); return dir }
  const line = (kind: string, row: unknown): string => JSON.stringify({ kind, day: '2026-12-01', archivedAt: '2026-12-03T00:00:00.000Z', row }) + '\n'

  it('reads the ticket lines of every day file and skips other kinds, torn lines and other files', () => {
    const dir = archive()
    writeFileSync(join(dir, 'state-2026-12-01.jsonl'), line('ticket', { id: A, ended: { at: '2026-12-01T01:00:00.000Z', outcome: 'completed' } }) + line('decision', { id: B }) + '{"kind":"ticket","row":{"id":\n')
    writeFileSync(join(dir, 'state-2026-12-02.jsonl'), line('ticket', { id: C }))
    writeFileSync(join(dir, 'notes.txt'), line('ticket', { id: D }))
    expect(Object.fromEntries(archivedTickets(dir))).toEqual({ [A]: { endedAt: '2026-12-01T01:00:00.000Z', outcome: 'completed' }, [C]: {} })
  })

  it('answers an empty map when the team has no archive', () => {
    expect(archivedTickets(join(archive(), 'missing')).size).toBe(0)
  })

  it('parses a file again only after it grows', () => {
    const dir = archive()
    const file = join(dir, 'state-2026-12-01.jsonl')
    writeFileSync(file, line('ticket', { id: A }))
    const cache: ArchiveCache = new Map()
    expect([...archivedTickets(dir, cache).keys()]).toEqual([A])
    // Same size, different id: the cached parse stands (the runner only appends, so an unchanged size means unchanged lines).
    writeFileSync(file, line('ticket', { id: B }))
    expect([...archivedTickets(dir, cache).keys()]).toEqual([A])
    appendFileSync(file, line('ticket', { id: C }))
    expect([...archivedTickets(dir, cache).keys()]).toEqual([B, C])
  })
})
