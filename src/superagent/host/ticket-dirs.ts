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
 *
 * It never follows a symbolic link. A root that is itself a link is refused; the root's parents are the host's own layout
 * and are resolved once. Everything below the root is read through its canonical path, and a directory is listed only
 * when that path has no link anywhere along it and is still the same directory after the read. A linked child does not
 * count as a directory.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ticket-dirs
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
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
  readonly createdAt?: string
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
  readonly createdAt?: string
  readonly endedAt?: string
  readonly outcome?: string
}

/** Why a root was not listed: it is itself a symbolic link (never followed), or it is gone, not a directory or not permitted. */
export type TicketDirRootRefusal = 'symbolic-link' | 'unreadable'

export interface TicketDirRoot {
  readonly path: string
  /** False when the root was not listed. It then counts nothing, and `reason` says why. */
  readonly readable: boolean
  readonly reason?: TicketDirRootRefusal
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
/** Lists a directory's children; throws when it cannot. */
export type ReadDir = (path: string) => readonly DirEntry[]

/** How the scan reaches the filesystem. Tests inject an in-memory tree. */
export interface TicketDirsFs {
  /** Where to list a root from: its canonical path, unless the root is itself a symbolic link or is not a readable directory. */
  readonly resolveRoot: (root: string) => { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: TicketDirRootRefusal }
  /** Lists a directory below a resolved root, by its canonical path. */
  readonly list: ReadDir
}

/** A root as the filesystem has it. The root's own last part must not be a link; the parents above it are resolved. */
export const resolveTicketDirRoot: TicketDirsFs['resolveRoot'] = (root) => {
  try {
    const stat = lstatSync(root)
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symbolic-link' }
    if (!stat.isDirectory()) return { ok: false, reason: 'unreadable' }
    return { ok: true, path: realpathSync(root) }
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
}

/**
 * The filesystem reader. It lists `path` only when the path is canonical (its real path is itself, so no symbolic link
 * lies anywhere along it), its last part is a directory and not a link, and it is the same directory (device and inode)
 * after the read as before it, so a swap during the read is refused. A linked child counts as not a directory.
 */
export const readDirEntries: ReadDir = (path) => {
  const before = lstatSync(path, { bigint: true })
  if (!before.isDirectory()) throw new Error('not a directory')
  if (realpathSync(path) !== path) throw new Error('a symbolic link lies along the path')
  const entries = readdirSync(path, { withFileTypes: true })
  const after = lstatSync(path, { bigint: true })
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) throw new Error('the directory changed while it was read')
  return entries.map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
}

/** The real filesystem. */
export const ticketDirsFs: TicketDirsFs = { resolveRoot: resolveTicketDirRoot, list: readDirEntries }

/** What a ticket's ledger row carries besides its id: when it was created, and when and how it ended. */
export interface ArchivedTicket { readonly createdAt?: string; readonly endedAt?: string; readonly outcome?: string }

/** A team as the ledger reads it: its registry id, a visit over its live tickets, and the ended ids its archive holds. */
export interface LedgerTeam {
  readonly id: string
  readonly forEachTicket: (visit: (ticket: { readonly id: string; readonly createdAt?: string; readonly ended?: { readonly at?: string; readonly outcome?: string } }) => void) => void
  readonly archived: () => ReadonlyMap<string, ArchivedTicket>
}

/** A team as the view and the retirer read it: its ledger, and the workspaces its executor captured for assignments. */
export interface TicketDirTeam extends LedgerTeam {
  readonly workspaces: () => Iterable<string>
}

/**
 * Where to look and what the tickets are: every live seat's cwd and every workspace a team's executor captured, and the
 * local teams' ledger.
 * @param teams - the registry's teams.
 * @param seatCwds - the live seats' working directories.
 * @returns the roots and the ledger, for ticketDirsView.
 */
export function ticketDirSources(teams: readonly TicketDirTeam[], seatCwds: Iterable<string>): { readonly roots: Set<string>; readonly ledger: Map<string, TicketLedgerEntry> } {
  const roots = new Set<string>(seatCwds)
  for (const team of teams) for (const workspace of team.workspaces()) roots.add(workspace)
  return { roots, ledger: ticketLedger(teams) }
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
      const created = typeof ticket.createdAt === 'string' ? { createdAt: ticket.createdAt } : {}
      ledger.set(ticket.id, ended === undefined
        ? { state: 'open', team: team.id, ...created }
        : { state: 'ended', team: team.id, ...created, ...(ended.at !== undefined ? { endedAt: ended.at } : {}), ...(ended.outcome !== undefined ? { outcome: ended.outcome } : {}) })
    })
  }
  for (const team of all) {
    for (const [id, row] of team.archived()) {
      if (ledger.has(id)) continue
      ledger.set(id, { state: 'ended', team: team.id, ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}), ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}), ...(row.outcome !== undefined ? { outcome: row.outcome } : {}) })
    }
  }
  return ledger
}

/** What the cache keeps of one parsed archive file: the file's identity and change stamps when it was parsed, and its tickets. */
export interface ArchiveCacheEntry {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly tickets: ReadonlyMap<string, ArchivedTicket>
}
/** The parsed files of ONE archive directory, by path. */
export type ArchiveCache = Map<string, ArchiveCacheEntry>

/** Keep at most the newest 30 daily archive files parsed in memory (#990 P3). */
export const ARCHIVE_CACHE_MAX_FILES = 30

/**
 * How old a file's last change must be before its parse is kept. A change inside the same timestamp tick (a jiffy on
 * Linux, about 16 ms on Windows) leaves every stamp as it was, so a younger file is parsed again on the next read, the way
 * git treats a racily clean index entry. Any later change then lands on a later tick and shows.
 */
export const ARCHIVE_SETTLED_MS = 2000

type ArchiveStamp = Omit<ArchiveCacheEntry, 'tickets'>
const stampOf = (stat: BigIntStats): ArchiveStamp => ({ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs })
const sameStamp = (a: ArchiveStamp, b: ArchiveStamp): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function parseArchiveTickets(text: string): Map<string, ArchivedTicket> {
  const parsed = new Map<string, ArchivedTicket>()
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"kind":"ticket"')) continue
    try {
      const row = (JSON.parse(line) as { row?: { id?: unknown; createdAt?: unknown; ended?: { at?: unknown; outcome?: unknown } } }).row
      if (typeof row?.id !== 'string') continue
      parsed.set(row.id, { ...(typeof row.createdAt === 'string' ? { createdAt: row.createdAt } : {}), ...(typeof row.ended?.at === 'string' ? { endedAt: row.ended.at } : {}), ...(typeof row.ended?.outcome === 'string' ? { outcome: row.ended.outcome } : {}) })
    } catch { /* a torn line: skip it */ }
  }
  return parsed
}

/**
 * The tickets a team's state-retention archive holds: `<stateDir>/archive/state-<day>.jsonl`, lines `{kind:'ticket', row}`
 * (state-retention-runner.ts). A line that does not parse is skipped. A missing archive is an empty map.
 *
 * With a cache, a file's parse is reused only while the file keeps its identity (device, inode) and its change stamps
 * (size, modification and change time, in nanoseconds). So a file rewritten in place, truncated and grown back to the
 * same size, or replaced under the same name (rotation) is parsed again. A parse is kept only when the file did not
 * change while it was read and its last change is at least `settledMs` old. Only the newest ARCHIVE_CACHE_MAX_FILES
 * listed daily files are eligible for caching. Older files are still read into the answer in ascending day order.
 * @param archiveDir - `<stateDir>/archive`.
 * @param cache - this archive directory's parsed files.
 * @param options - `settledMs` (tests only): see ARCHIVE_SETTLED_MS.
 * @returns ended ticket ids with their creation time, end time and outcome when the row has them.
 */
export function archivedTickets(archiveDir: string, cache?: ArchiveCache, options: { readonly settledMs?: number } = {}): Map<string, ArchivedTicket> {
  const out = new Map<string, ArchivedTicket>()
  let names: string[]
  try { names = readdirSync(archiveDir).filter(name => /^state-.+\.jsonl$/.test(name)).sort() } catch { names = [] }
  const settledNs = BigInt(Math.max(0, Math.floor(options.settledMs ?? ARCHIVE_SETTLED_MS))) * 1_000_000n
  const keep = new Set(names.slice(-ARCHIVE_CACHE_MAX_FILES).map(name => join(archiveDir, name)))
  if (cache !== undefined) for (const path of cache.keys()) if (!keep.has(path)) cache.delete(path)
  for (const name of names) {
    const path = join(archiveDir, name)
    let stamp: ArchiveStamp
    try { stamp = stampOf(statSync(path, { bigint: true })) } catch { continue }
    const hit = cache?.get(path)
    if (hit !== undefined && sameStamp(hit, stamp)) {
      for (const [id, row] of hit.tickets) out.set(id, row)
      continue
    }
    cache?.delete(path)
    let text: string
    try { text = readFileSync(path, 'utf8') } catch { continue }
    const tickets = parseArchiveTickets(text)
    for (const [id, row] of tickets) out.set(id, row)
    if (cache === undefined || !keep.has(path)) continue
    let after: ArchiveStamp
    try { after = stampOf(statSync(path, { bigint: true })) } catch { continue }
    const lastChangeNs = stamp.mtimeNs > stamp.ctimeNs ? stamp.mtimeNs : stamp.ctimeNs
    if (sameStamp(after, stamp) && BigInt(Date.now()) * 1_000_000n - lastChangeNs >= settledNs) cache.set(path, { ...stamp, tickets })
  }
  return out
}

/**
 * List the ticket directories under the given roots and classify each against the ledger. Read-only: names only.
 * @param input - the roots to look under, the ledger, the time to stamp, the row limit and (in tests) the filesystem.
 * @returns the view: every root with what it held, counts over all rows, and the rows sorted by path up to the limit.
 */
export function ticketDirsView(input: {
  readonly roots: Iterable<string>
  readonly ledger: ReadonlyMap<string, TicketLedgerEntry>
  readonly now: string
  readonly limit: number
  readonly fs?: TicketDirsFs
}): TicketDirsView {
  const fs = input.fs ?? ticketDirsFs
  const list = (path: string): readonly DirEntry[] | undefined => { try { return fs.list(path) } catch { return undefined } }
  /** By canonical path, so a directory reached from two roots is listed once. */
  const seen = new Set<string>()
  const rows: TicketDirRow[] = []
  // `parts` lie below the root: read under `base`, the root's canonical path, and shown under the root as given.
  const add = (root: string, base: string, parts: readonly string[], ticketId: string, layout: TicketDirLayout): void => {
    const real = join(base, ...parts)
    if (seen.has(real)) return
    seen.add(real)
    const known = input.ledger.get(ticketId)
    rows.push({
      ticketId, path: join(root, ...parts), root, layout, state: known?.state ?? 'unknown',
      ...(known !== undefined ? { team: known.team } : {}),
      ...(known?.createdAt !== undefined ? { createdAt: known.createdAt } : {}),
      ...(known?.endedAt !== undefined ? { endedAt: known.endedAt } : {}),
      ...(known?.outcome !== undefined ? { outcome: known.outcome } : {}),
    })
  }
  const worktrees = (root: string, base: string, checkout: readonly string[]): void => {
    for (const entry of list(join(base, ...checkout, '.worktrees')) ?? []) {
      if (entry.directory && TICKET_DIR_NAME.test(entry.name)) add(root, base, [...checkout, '.worktrees', entry.name], entry.name, 'worktree')
    }
  }
  const roots: TicketDirRoot[] = []
  const wanted = [...new Set([...input.roots].filter(root => root !== '' && isAbsolute(root)))]
  for (const root of wanted) {
    const resolved = fs.resolveRoot(root)
    const entries = resolved.ok ? list(resolved.path) : undefined
    if (!resolved.ok || entries === undefined) {
      roots.push({ path: root, readable: false, reason: resolved.ok ? 'unreadable' : resolved.reason, entries: 0, ticketDirs: 0 })
      continue
    }
    const base = resolved.path
    const before = rows.length
    let directories = 0
    for (const entry of entries) {
      if (!entry.directory) continue
      directories += 1
      if (TICKET_DIR_NAME.test(entry.name)) { add(root, base, [entry.name], entry.name, 'root'); continue }
      if (entry.name === '.worktrees') { worktrees(root, base, []); continue }
      if (entry.name === TICKET_DIRS_FOLDER) {
        for (const month of list(join(base, entry.name)) ?? []) {
          if (!month.directory || !MONTH_DIR.test(month.name)) continue
          for (const ticket of list(join(base, entry.name, month.name)) ?? []) {
            if (ticket.directory && TICKET_DIR_NAME.test(ticket.name)) add(root, base, [entry.name, month.name, ticket.name], ticket.name, 'ticket-dir')
          }
        }
        continue
      }
      if (entry.name.startsWith('.')) continue
      worktrees(root, base, [entry.name])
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
