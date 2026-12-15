/**
 * #1420 slice 1: a read-only view of the per-ticket work directories that members leave in their workspaces.
 *
 * The assignment card asks a member to work "in a directory or worktree named <ticket id>" (executor.ts), and a seat's cwd is
 * usually a container root. Plain directories therefore pile up beside the projects, and worktrees pile up under each
 * checkout's `.worktrees/`. Nothing retires them. The only check is #965 T08 Rule A, which looks at `<cwd>/.worktrees/<id>`
 * for a delivered PR slot only. This module lists those directories by NAME. It opens no file, reads no content and changes
 * nothing. Each one is classified against the tickets this host's teams know:
 *
 *  - `open`: a local team's ticket that has not ended;
 *  - `ended`: a local team's ended ticket, or an id that a team's state-retention archive holds (#1308 archives only
 *    ended rows);
 *  - `unknown`: a 32-hex name that no local team knows: a remote team's ticket, a state that was replaced, or not a ticket.
 *
 * Where it looks, for each root (a live seat's cwd, or a workspace the executor captured for an assignment), one level
 * deep:
 *
 *  - `<root>/<id>` is layout `root`;
 *  - `<root>/.worktrees/<id>` and `<root>/<child>/.worktrees/<id>` are layout `worktree`;
 *  - `<root>/a2a-tickets/<yyyy-mm>/<id>` is layout `ticket-dir`, the folder that slice 2 gives new tickets.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ticket-dirs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** A ticket id as the engine mints it: 32 lowercase hex digits. */
export const TICKET_DIR_NAME = /^[0-9a-f]{32}$/
/** The folder that slice 2 gives new ticket directories, by month: `<cwd>/a2a-tickets/<yyyy-mm>/<ticket id>/`. */
export const TICKET_DIRS_FOLDER = 'a2a-tickets'
const MONTH_DIR = /^\d{4}-\d{2}$/
/** Rows a view returns when the caller names no limit. Every count still covers all rows. */
export const TICKET_DIRS_LIMIT_DEFAULT = 500
/** The most rows a caller may ask for. */
export const TICKET_DIRS_LIMIT_MAX = 5000

export type TicketDirLayout = 'root' | 'worktree' | 'ticket-dir'
export type TicketDirState = 'open' | 'ended' | 'unknown'

/** What a local team knows about one ticket. `team` is the registry id ('' for the primary team). */
export interface TicketLedgerEntry {
  readonly state: 'open' | 'ended'
  readonly team: string
  readonly endedAt?: string
  readonly outcome?: string
}

export interface TicketDirRow {
  readonly ticketId: string
  readonly path: string
  /** The root it was found under (the first one, when roots nest). */
  readonly root: string
  readonly layout: TicketDirLayout
  readonly state: TicketDirState
  readonly team?: string
  readonly endedAt?: string
  readonly outcome?: string
}

export interface TicketDirRoot {
  readonly path: string
  /** False when the root could not be listed (gone, or no permission). It then counts nothing. */
  readonly readable: boolean
  /** Child directories directly under the root. */
  readonly entries: number
  /** Ticket directories this root contributed, in every layout. */
  readonly ticketDirs: number
}

export interface TicketDirsView {
  readonly at: string
  readonly roots: readonly TicketDirRoot[]
  readonly counts: {
    readonly total: number
    readonly open: number
    readonly ended: number
    readonly unknown: number
    readonly root: number
    readonly worktree: number
    readonly ticketDir: number
  }
  /** Sorted by path, cut at the limit. */
  readonly rows: readonly TicketDirRow[]
  readonly truncated: boolean
}

/** One child of a listed directory. */
export interface DirEntry { readonly name: string; readonly directory: boolean }
/** Lists a directory's children; throws when it cannot. Tests inject an in-memory tree. */
export type ReadDir = (path: string) => readonly DirEntry[]

/** The filesystem reader. A symlink counts as not a directory, so the scan never follows one. */
export const readDirEntries: ReadDir = path => readdirSync(path, { withFileTypes: true }).map(entry => ({ name: entry.name, directory: entry.isDirectory() }))

/** A team as the ledger reads it: its registry id, a visit over its live tickets, and the ended ids its archive holds. */
export interface LedgerTeam {
  readonly id: string
  readonly forEachTicket: (visit: (ticket: { readonly id: string; readonly ended?: { readonly at?: string; readonly outcome?: string } }) => void) => void
  readonly archived: () => ReadonlyMap<string, { readonly endedAt?: string; readonly outcome?: string }>
}

/**
 * Every ticket the local teams know, by id. A live row wins over an archived one, and the first team to name an id keeps it.
 * @param teams - the registry's teams.
 * @returns the ledger.
 */
export function ticketLedger(teams: Iterable<LedgerTeam>): Map<string, TicketLedgerEntry> {
  const ledger = new Map<string, TicketLedgerEntry>()
  const all = [...teams]
  for (const team of all) {
    team.forEachTicket((ticket) => {
      if (ledger.has(ticket.id)) return
      const ended = ticket.ended
      ledger.set(ticket.id, ended === undefined
        ? { state: 'open', team: team.id }
        : { state: 'ended', team: team.id, ...(ended.at !== undefined ? { endedAt: ended.at } : {}), ...(ended.outcome !== undefined ? { outcome: ended.outcome } : {}) })
    })
  }
  for (const team of all) {
    for (const [id, row] of team.archived()) {
      if (ledger.has(id)) continue
      ledger.set(id, { state: 'ended', team: team.id, ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}), ...(row.outcome !== undefined ? { outcome: row.outcome } : {}) })
    }
  }
  return ledger
}

/** A parsed archive file, kept while its size is unchanged (the runner only appends). */
export type ArchiveCache = Map<string, { readonly size: number; readonly tickets: ReadonlyMap<string, { readonly endedAt?: string; readonly outcome?: string }> }>

/**
 * The tickets a team's state-retention archive holds: `<stateDir>/archive/state-<day>.jsonl`, lines `{kind:'ticket', row}`
 * (state-retention-runner.ts). A line that does not parse is skipped. A missing archive is an empty map.
 * @param archiveDir - `<stateDir>/archive`.
 * @param cache - parsed files by path, reused while a file's size is unchanged.
 * @returns ended ticket ids with their end time and outcome when the row has them.
 */
export function archivedTickets(archiveDir: string, cache?: ArchiveCache): Map<string, { endedAt?: string; outcome?: string }> {
  const out = new Map<string, { endedAt?: string; outcome?: string }>()
  let names: string[]
  try { names = readdirSync(archiveDir).filter(name => /^state-.+\.jsonl$/.test(name)).sort() } catch { return out }
  for (const name of names) {
    const path = join(archiveDir, name)
    let size: number
    try { size = statSync(path).size } catch { continue }
    const hit = cache?.get(path)
    let tickets = hit !== undefined && hit.size === size ? hit.tickets : undefined
    if (tickets === undefined) {
      const parsed = new Map<string, { endedAt?: string; outcome?: string }>()
      let text: string
      try { text = readFileSync(path, 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!line.startsWith('{"kind":"ticket"')) continue
        try {
          const row = (JSON.parse(line) as { row?: { id?: unknown; ended?: { at?: unknown; outcome?: unknown } } }).row
          if (typeof row?.id !== 'string') continue
          parsed.set(row.id, { ...(typeof row.ended?.at === 'string' ? { endedAt: row.ended.at } : {}), ...(typeof row.ended?.outcome === 'string' ? { outcome: row.ended.outcome } : {}) })
        } catch { /* a torn line: skip it */ }
      }
      tickets = parsed
      cache?.set(path, { size, tickets })
    }
    for (const [id, row] of tickets) out.set(id, row)
  }
  return out
}

/**
 * List the ticket directories under the given roots and classify each against the ledger. Read-only: names only.
 * @param input - the roots to look under, the ledger, the time to stamp, the row limit and (in tests) the reader.
 * @returns the view: every root with what it held, counts over all rows, and the rows sorted by path up to the limit.
 */
export function ticketDirsView(input: {
  readonly roots: Iterable<string>
  readonly ledger: ReadonlyMap<string, TicketLedgerEntry>
  readonly now: string
  readonly limit: number
  readonly readDir?: ReadDir
}): TicketDirsView {
  const readDir = input.readDir ?? readDirEntries
  const list = (path: string): readonly DirEntry[] | undefined => { try { return readDir(path) } catch { return undefined } }
  const seen = new Set<string>()
  const rows: TicketDirRow[] = []
  const add = (root: string, path: string, ticketId: string, layout: TicketDirLayout): void => {
    if (seen.has(path)) return
    seen.add(path)
    const known = input.ledger.get(ticketId)
    rows.push({
      ticketId, path, root, layout, state: known?.state ?? 'unknown',
      ...(known !== undefined ? { team: known.team } : {}),
      ...(known?.endedAt !== undefined ? { endedAt: known.endedAt } : {}),
      ...(known?.outcome !== undefined ? { outcome: known.outcome } : {}),
    })
  }
  const worktrees = (root: string, checkout: string): void => {
    for (const entry of list(join(checkout, '.worktrees')) ?? []) {
      if (entry.directory && TICKET_DIR_NAME.test(entry.name)) add(root, join(checkout, '.worktrees', entry.name), entry.name, 'worktree')
    }
  }
  const roots: TicketDirRoot[] = []
  const wanted = [...new Set([...input.roots].filter(root => root !== '' && isAbsolute(root)))]
  for (const root of wanted) {
    const entries = list(root)
    if (entries === undefined) { roots.push({ path: root, readable: false, entries: 0, ticketDirs: 0 }); continue }
    const before = rows.length
    let directories = 0
    for (const entry of entries) {
      if (!entry.directory) continue
      directories += 1
      if (TICKET_DIR_NAME.test(entry.name)) { add(root, join(root, entry.name), entry.name, 'root'); continue }
      if (entry.name === '.worktrees') { worktrees(root, root); continue }
      if (entry.name === TICKET_DIRS_FOLDER) {
        for (const month of list(join(root, entry.name)) ?? []) {
          if (!month.directory || !MONTH_DIR.test(month.name)) continue
          for (const ticket of list(join(root, entry.name, month.name)) ?? []) {
            if (ticket.directory && TICKET_DIR_NAME.test(ticket.name)) add(root, join(root, entry.name, month.name, ticket.name), ticket.name, 'ticket-dir')
          }
        }
        continue
      }
      if (entry.name.startsWith('.')) continue
      worktrees(root, join(root, entry.name))
    }
    roots.push({ path: root, readable: true, entries: directories, ticketDirs: rows.length - before })
  }
  const count = (keep: (row: TicketDirRow) => boolean): number => rows.reduce((n, row) => n + (keep(row) ? 1 : 0), 0)
  const counts = {
    total: rows.length,
    open: count(row => row.state === 'open'),
    ended: count(row => row.state === 'ended'),
    unknown: count(row => row.state === 'unknown'),
    root: count(row => row.layout === 'root'),
    worktree: count(row => row.layout === 'worktree'),
    ticketDir: count(row => row.layout === 'ticket-dir'),
  }
  const sorted = [...rows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const limit = Math.max(0, Math.floor(input.limit))
  return { at: input.now, roots, counts, rows: sorted.slice(0, limit), truncated: sorted.length > limit }
}
