import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  archivedTickets, readDirEntries, ticketDirsView, ticketLedger, TICKET_DIRS_FOLDER, ARCHIVE_CACHE_MAX_FILES,
  type ArchiveCache, type DirEntry, type LedgerTeam, type TicketDirsFs, type TicketLedgerEntry,
} from '../../src/superagent/host/ticket-dirs.ts'

const hex = (c: string): string => c.repeat(32)
const A = hex('a'), B = hex('b'), C = hex('c'), D = hex('d'), E = hex('e'), F = hex('f'), G = hex('1')

/** An in-memory tree: a path maps to its children; a path that is absent throws as an unreadable directory does. */
function tree(dirs: Record<string, readonly (string | DirEntry)[]>): { fs: TicketDirsFs; reads: string[] } {
  const reads: string[] = []
  const fs: TicketDirsFs = {
    resolveRoot: root => ({ ok: true, path: root }),
    list: (path) => {
      reads.push(path)
      const children = dirs[path]
      if (children === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return children.map(child => typeof child === 'string' ? { name: child, directory: true } : child)
    },
  }
  return { fs, reads }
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
    const { fs } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws'], ledger, now: '2026-12-15T10:00:00.000Z', limit: 100, fs })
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
    const { fs, reads } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws', '/ws/repo', '/gone', 'relative/ws', '', '/ws'], ledger, now: 'now', limit: 100, fs })
    expect(view.roots).toEqual([
      { path: '/ws', readable: true, entries: 7, ticketDirs: 6 },
      { path: '/ws/repo', readable: true, entries: 2, ticketDirs: 0 },
      { path: '/gone', readable: false, reason: 'unreadable', entries: 0, ticketDirs: 0 },
    ])
    expect(view.counts.total).toBe(6)
    expect(reads).not.toContain('relative/ws')
  })

  it('cuts the rows at the limit and says so, while the counts keep covering every row', () => {
    const { fs } = tree(layout)
    const view = ticketDirsView({ roots: ['/ws'], ledger, now: 'now', limit: 2, fs })
    expect(view.rows).toHaveLength(2)
    expect(view.truncated).toBe(true)
    expect(view.counts.total).toBe(6)
  })
})

describe('#1420 ticketDirsView on a real tree never follows a symbolic link', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  function linkedTree(): { base: string; ws: string } {
    // Canonical, so the expected paths are plain (macOS keeps tmpdir under the /var → /private/var link).
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-ticket-dirs-links-')))
    dirs.push(base)
    const ws = join(base, 'ws'), outside = join(base, 'outside')
    mkdirSync(join(ws, A), { recursive: true })
    mkdirSync(join(ws, 'repo', '.worktrees', B), { recursive: true })
    mkdirSync(join(ws, TICKET_DIRS_FOLDER, '2026-12', C), { recursive: true })
    mkdirSync(join(ws, 'project'))
    // Every ticket directory under `outside` would show up if a single link were followed.
    for (const parts of [[D], ['wt', E], ['wt-root', F], ['checkout', '.worktrees', G], ['month', hex('2')]]) mkdirSync(join(outside, ...parts), { recursive: true })
    symlinkSync(join(outside, D), join(ws, D), 'dir') // a ticket-named link at the root
    symlinkSync(join(outside, 'wt-root'), join(ws, '.worktrees'), 'dir') // the root's .worktrees
    symlinkSync(join(outside, 'wt'), join(ws, 'project', '.worktrees'), 'dir') // a real checkout's .worktrees
    symlinkSync(join(outside, 'checkout'), join(ws, 'linked-checkout'), 'dir') // a whole checkout
    symlinkSync(join(outside, 'month'), join(ws, TICKET_DIRS_FOLDER, '2026-11'), 'dir') // a month folder
    symlinkSync(ws, join(base, 'ws-link'), 'dir') // a root that is itself a link
    symlinkSync(base, join(base, 'alias'), 'dir') // a link above a root
    return { base, ws }
  }

  it('lists only what it reaches without a link and refuses a root that is itself a link', () => {
    const { base, ws } = linkedTree()
    const view = ticketDirsView({ roots: [ws, join(base, 'ws-link')], ledger: new Map(), now: 'now', limit: 100 })
    expect(view.rows.map(row => [row.ticketId, row.layout, row.path])).toEqual([
      [C, 'ticket-dir', join(ws, TICKET_DIRS_FOLDER, '2026-12', C)],
      [A, 'root', join(ws, A)],
      [B, 'worktree', join(ws, 'repo', '.worktrees', B)],
    ])
    expect(view.roots).toEqual([
      { path: ws, readable: true, entries: 4, ticketDirs: 3 },
      { path: join(base, 'ws-link'), readable: false, reason: 'symbolic-link', entries: 0, ticketDirs: 0 },
    ])
  })

  it('accepts a root below a linked parent and shows its rows under the root as given', () => {
    const { base } = linkedTree()
    const given = join(base, 'alias', 'ws')
    const view = ticketDirsView({ roots: [given], ledger: new Map(), now: 'now', limit: 100 })
    expect(view.roots).toEqual([{ path: given, readable: true, entries: 4, ticketDirs: 3 }])
    expect(view.rows.map(row => row.path)).toEqual([join(given, TICKET_DIRS_FOLDER, '2026-12', C), join(given, A), join(given, 'repo', '.worktrees', B)])
  })

  it('reads a directory only by a canonical path whose last part is not a link', () => {
    const { base, ws } = linkedTree()
    expect(readDirEntries(join(ws, 'repo', '.worktrees'))).toEqual([{ name: B, directory: true }])
    expect(() => readDirEntries(join(ws, 'project', '.worktrees'))).toThrow('not a directory')
    expect(() => readDirEntries(join(ws, 'linked-checkout', '.worktrees'))).toThrow('a symbolic link lies along the path')
    expect(() => readDirEntries(join(base, 'alias', 'ws'))).toThrow('a symbolic link lies along the path')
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

  /** Waits past the test's settle time, so the next parse is kept. */
  const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))
  /** Short enough for a test, longer than a timestamp tick (a jiffy on Linux, about 16 ms on Windows). */
  const SETTLED = { settledMs: 40 }
  const ids = (dir: string, cache: ArchiveCache): string[] => [...archivedTickets(dir, cache, SETTLED).keys()]

  it('reuses a parse while the file keeps its identity and stamps, and parses again when it grows', async () => {
    const dir = archive()
    const file = join(dir, 'state-2026-12-01.jsonl')
    writeFileSync(file, line('ticket', { id: A }))
    await settle()
    const cache: ArchiveCache = new Map()
    expect(ids(dir, cache)).toEqual([A])
    const entry = cache.get(file)
    expect(entry).toBeDefined()
    expect(ids(dir, cache)).toEqual([A])
    expect(cache.get(file)).toBe(entry)
    appendFileSync(file, line('ticket', { id: B }))
    expect(ids(dir, cache)).toEqual([A, B])
  })

  it('parses again after a same-size rewrite in place, and after a truncation grown back to the same size', async () => {
    const dir = archive()
    const file = join(dir, 'state-2026-12-01.jsonl')
    writeFileSync(file, line('ticket', { id: A }))
    await settle()
    const cache: ArchiveCache = new Map()
    expect(ids(dir, cache)).toEqual([A])
    writeFileSync(file, line('ticket', { id: B }))
    expect(ids(dir, cache)).toEqual([B])
    await settle()
    expect(ids(dir, cache)).toEqual([B])
    expect(cache.has(file)).toBe(true)
    // Truncated, then grown back to the size the cache holds, with no read in between.
    truncateSync(file, 0)
    appendFileSync(file, line('ticket', { id: C }))
    expect(statSync(file).size).toBe(Number(cache.get(file)!.size))
    expect(ids(dir, cache)).toEqual([C])
  })

  it('parses a file replaced under the same name and size (rotation), even with the old modification time', async () => {
    const dir = archive()
    const file = join(dir, 'state-2026-12-01.jsonl')
    writeFileSync(file, line('ticket', { id: A }))
    await settle()
    const cache: ArchiveCache = new Map()
    expect(ids(dir, cache)).toEqual([A])
    const old = statSync(file)
    const next = join(dir, 'next.tmp')
    writeFileSync(next, line('ticket', { id: B }))
    utimesSync(next, old.atime, old.mtime)
    renameSync(next, file)
    expect(ids(dir, cache)).toEqual([B])
  })

  it('drops a file that is gone, and a whole archive that is gone, from the answer and the cache', async () => {
    const dir = archive()
    const day1 = join(dir, 'state-2026-12-01.jsonl'), day2 = join(dir, 'state-2026-12-02.jsonl')
    writeFileSync(day1, line('ticket', { id: A }))
    writeFileSync(day2, line('ticket', { id: C }))
    await settle()
    const cache: ArchiveCache = new Map()
    expect(ids(dir, cache)).toEqual([A, C])
    expect([...cache.keys()]).toEqual([day1, day2])
    rmSync(day1)
    expect(ids(dir, cache)).toEqual([C])
    expect([...cache.keys()]).toEqual([day2])
    rmSync(dir, { recursive: true })
    expect(ids(dir, cache)).toEqual([])
    expect(cache.size).toBe(0)
  })

  it('keeps no parse of a file whose last change is younger than the settle time', () => {
    const dir = archive()
    writeFileSync(join(dir, 'state-2026-12-01.jsonl'), line('ticket', { id: A }))
    const cache: ArchiveCache = new Map()
    expect([...archivedTickets(dir, cache).keys()]).toEqual([A])
    expect(cache.size).toBe(0)
  })

  it('#990 bounds the cache by newest archive day and still reads every ticket after eviction', async () => {
    const dir = archive()
    const cache: ArchiveCache = new Map()
    const files = Array.from({ length: ARCHIVE_CACHE_MAX_FILES + 2 }, (_, i) =>
      join(dir, `state-${new Date(Date.UTC(2026, 10, i + 1)).toISOString().slice(0, 10)}.jsonl`))
    const ticket = (i: number) => ({ id: `ticket-${i}`, ended: { at: '2026-12-01T01:00:00.000Z', outcome: 'completed' } })
    // Populate a full cache in reverse creation order so insertion/mtime order cannot determine retention.
    for (let i = ARCHIVE_CACHE_MAX_FILES; i >= 1; i--) writeFileSync(files[i]!, line('ticket', ticket(i)))
    await settle()
    expect(ids(dir, cache)).toEqual(files.slice(1, -1).map((_, i) => ticket(i + 1).id))
    expect(cache.size).toBe(ARCHIVE_CACHE_MAX_FILES)
    const retained = cache.get(files[2]!)
    expect(retained).toBeDefined()

    // A backfilled old day is read, and a new day evicts the oldest cached day.
    writeFileSync(files[0]!, line('ticket', ticket(0)))
    writeFileSync(files.at(-1)!, line('ticket', ticket(files.length - 1)))
    await settle()
    const all = archivedTickets(dir, cache, SETTLED)
    expect(all).toEqual(archivedTickets(dir))
    expect([...all.keys()]).toEqual(files.map((_, i) => ticket(i).id))
    expect(cache.size).toBe(ARCHIVE_CACHE_MAX_FILES)
    expect([...cache.keys()].sort()).toEqual(files.slice(2))
    expect(cache.get(files[2]!)).toBe(retained)

    // An evicted file can change on disk. The next scan reads it and preserves the newer cached entries.
    appendFileSync(files[1]!, line('ticket', { id: A, ended: { at: '2026-12-02T00:00:00.000Z', outcome: 'completed' } }))
    expect(archivedTickets(dir, cache, SETTLED)).toEqual(archivedTickets(dir))
    expect(cache.get(files[2]!)).toBe(retained)
    expect(cache.has(files[1]!)).toBe(false)

    // If the newest day disappears, the previously evicted day is eligible again.
    await settle()
    rmSync(files.at(-1)!)
    const backfilled = archivedTickets(dir, cache, SETTLED)
    expect(backfilled).toEqual(archivedTickets(dir))
    expect(backfilled.get(A)).toEqual({ endedAt: '2026-12-02T00:00:00.000Z', outcome: 'completed' })
    expect(cache.size).toBe(ARCHIVE_CACHE_MAX_FILES)
    expect([...cache.keys()].sort()).toEqual(files.slice(1, -1))
    expect(cache.get(files[2]!)).toBe(retained)
  })
})
