/**
 * #1420 slice 2b: retire each ticket's work directory once its ticket has ended (docs/design/superagent-ticket-dirs.md).
 *
 * A pass judges every directory the slice-1 view lists (ticket-dirs.ts). Only a local team's ended ticket is retired, and
 * only 24 hours after its end, so late pick-ups and look-backs still find it. Each directory gets one of:
 *
 *  - remove-worktree: a git worktree with nothing changed, every commit on a remote and nothing ignored beyond
 *    rebuildable output; a detached HEAD must also be in the remote's default branch, since no branch keeps its commits.
 *    `git worktree remove`; a local branch whose head that default branch holds is deleted with it. The commits and any
 *    remote branch stay.
 *  - delete-empty: an empty plain directory.
 *  - move: a plain directory with content outside `a2a-tickets` goes to `<root>/a2a-tickets/<created month>/<id>/`, with a
 *    ticket.json naming the ticket and its end.
 *  - note-end: a directory in `a2a-tickets` with content stays where it is; its ticket.json gets the end time and outcome.
 *  - keep, with the reason, for everything else.
 *
 * Directories are deleted in those two classes only; from those that stay, slice 2c (ticket-dir-purge.ts) removes what is
 * rebuilt on demand and the ticket's tmp/ scratch, in the same pass and before the retirement acts. Still in use, any of: a DSH schedule or a system timer names the
 * ticket (crontab, systemd units), a live seat works in the directory, something under it changed within 24 hours
 * (rebuildable output and .git left out), or a process names the ticket (its cwd, an open file or its command line: Linux
 * /proc). A host that cannot see its processes, or could not read its schedules, removes and moves nothing: there only
 * note-end acts.
 *
 * In mode `report` a pass changes nothing and says what it would do. In mode `act` it does it, and every action first
 * checks its conditions again, against a fresh look at processes and schedules. Symbolic links are never followed: a
 * directory is judged and acted on only through its canonical path under its root. What is read: names, times, link
 * targets, the gitdir line of .git files, git status, and a ticket directory's ticket.json. Nothing is read from a ticket's
 * work, and nothing of it is logged.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/ticket-dir-retire
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { lstatSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TICKET_DIR_WRITER } from './executor.ts'
import { emptyHeldDir, HeldDir, heldDirs } from './held-dir.ts'
// Types only: ticket-dir-purge.ts builds on this module, and its step comes in through TicketDirRetirerDeps.purge.
import type { TicketDirPurgeMode, TicketDirPurger, TicketDirPurgeReport, TicketDirPurgeRow } from './ticket-dir-purge.ts'
import { TICKET_DIRS_FOLDER, type TicketDirLayout, type TicketDirRow } from './ticket-dirs.ts'

/** off: no pass. report: a pass lists what it would do. act: a pass does it. */
export type TicketDirRetireMode = 'off' | 'report' | 'act'
export type TicketDirAction = 'keep' | 'remove-worktree' | 'delete-empty' | 'move' | 'note-end'
/** kept: judged keep. planned: an action a `report` pass would take. done, skipped (a check failed when it came to it), failed. */
export type TicketDirStatus = 'kept' | 'planned' | 'done' | 'skipped' | 'failed'

const HOUR_MS = 3_600_000
/** How long a directory stays as it is after its ticket ended. */
export const TICKET_DIR_GRACE_MS = 24 * HOUR_MS
/** A directory with a change younger than this is still in use. */
export const TICKET_DIR_QUIET_MS = 24 * HOUR_MS
/** A walk past this many entries stops, and the directory is kept. */
export const TICKET_DIR_WALK_CAP = 20_000
/** The first pass after the host starts, once its seats are back. */
export const TICKET_DIR_RETIRE_FIRST_MS = 10 * 60_000
/** Then one pass an hour. */
export const TICKET_DIR_RETIRE_EVERY_MS = HOUR_MS
const MANIFEST = 'ticket.json'
const MANIFEST_MAX_BYTES = 64 * 1024
const MONTH = /^\d{4}-\d{2}$/
/** Ignored output a worktree may lose on removal: it is rebuilt from the tracked tree. Anything else ignored is kept. */
const REBUILDABLE = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '.pnpm-store', '.venv', 'venv', '__pycache__', 'target', '.pytest_cache', '.mypy_cache', '.DS_Store'])
/** What a walk leaves out, with everything under it: rebuildable output and git's own store. */
const UNWALKED = new Set([...REBUILDABLE, '.git'])
/** Reasons that need nobody: the ticket is open or not this host's, its window has not passed, or the directory is where it ends. */
const SETTLED = new Set(['open', 'unknown', 'grace', 'recent-write', 'noted'])

/** Runs git in `cwd`; resolves its output without the trailing newline, rejects with the exit status in `code`. */
export type TicketDirGit = (args: readonly string[], cwd: string) => Promise<string>

/** The host's environment without GIT_* settings, which would point git at another repository. */
const childEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0' })

function run(command: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    execFile(command, [...args], { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: childEnv() }, (error, stdout) => {
      if (error !== null) fail(error)
      else done(String(stdout).trimEnd())
    })
  })
}

/** git, as a pass runs it. */
export const runGit: TicketDirGit = (args, cwd) => run('git', args, cwd)

/**
 * Ticket ids named in a text: each run of 32 hex digits that is not part of a longer one, lowercased.
 * @param text - any text: a command line, a path, a timer's unit file.
 * @returns the ids.
 */
export function ticketIdsIn(text: string): Set<string> {
  return new Set((text.match(/(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])/g) ?? []).map(id => id.toLowerCase()))
}

/**
 * The ticket ids this host's processes name: in their cwd, the files they hold open and their command line (Linux /proc;
 * another user's process shows what it lets this user read).
 * @param procRoot - where /proc is (tests).
 * @returns the ids, or undefined where there is no process table to read (macOS, Windows).
 */
export async function procTicketIds(procRoot = '/proc'): Promise<Set<string> | undefined> {
  let pids: string[]
  try { pids = (await readdir(procRoot)).filter(name => /^\d+$/.test(name)) } catch { return undefined }
  if (pids.length === 0) return undefined
  const ids = new Set<string>()
  const take = (text: string): void => { for (const id of ticketIdsIn(text)) ids.add(id) }
  for (const pid of pids) {
    const dir = join(procRoot, pid)
    try { take(await readlink(join(dir, 'cwd'))) } catch { /* gone, or another user's */ }
    try { take((await readFile(join(dir, 'cmdline'), 'latin1')).replaceAll('\0', ' ')) } catch { /* gone */ }
    let fds: string[] = []
    try { fds = await readdir(join(dir, 'fd')) } catch { /* gone, or another user's */ }
    for (const fd of fds) { try { take(await readlink(join(dir, 'fd', fd))) } catch { /* closed */ } }
  }
  return ids
}

/**
 * The ticket ids the system's timers name: /etc/crontab, /etc/cron.d, the systemd units in /etc/systemd and this user's,
 * and this user's crontab. A source that is absent or unreadable names nothing.
 * @param home - this user's home (tests).
 * @returns the ids.
 */
export async function timerTicketIds(home = homedir()): Promise<Set<string>> {
  const files = ['/etc/crontab']
  for (const dir of ['/etc/cron.d', '/etc/systemd/system', '/etc/systemd/user', join(home, '.config', 'systemd', 'user')]) {
    try { for (const name of await readdir(dir)) files.push(join(dir, name)) } catch { /* absent */ }
  }
  const ids = new Set<string>()
  for (const file of files) {
    try {
      const st = await lstat(file)
      if (!st.isFile() || st.size > 1_000_000) continue
      for (const id of ticketIdsIn(await readFile(file, 'latin1'))) ids.add(id)
    } catch { /* gone, or not readable */ }
  }
  try { for (const id of ticketIdsIn(await run('crontab', ['-l'], home))) ids.add(id) } catch { /* no crontab, or no cron here */ }
  return ids
}

/** A path as one comparable string: Windows' \\?\ prefix dropped, separators resolved, and on Windows its case folded. */
const canon = (path: string): string => { const r = resolve(path.startsWith('\\\\?\\') ? path.slice(4) : path); return process.platform === 'win32' ? r.toLowerCase() : r }
/** Whether `path` is `dir` or lies under it. */
const within = (path: string, dir: string): boolean => { const p = canon(path), d = canon(dir); return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep) }
const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false)

/** Whether a .git ties its directory to another place by an absolute path, which a move breaks: a gitfile naming an
 *  absolute gitdir (a linked worktree; a submodule's relative one is fine), or a repository that lists linked worktrees. */
async function absoluteGitTie(path: string, isDirectory: boolean): Promise<boolean> {
  try {
    if (isDirectory) return (await readdir(join(path, 'worktrees'))).length > 0
    const line = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec((await readFile(path, 'utf8')).slice(0, 4096))?.[1]
    return line !== undefined && isAbsolute(line)
  } catch { return false }
}

export interface Walk {
  /** The newest mtime in the directory, itself included. */
  readonly newest: number
  /** The walk stopped at the cap. */
  readonly cut: boolean
  /** Absolute symbolic links into the directory itself, which a move leaves pointing at nothing. */
  readonly selfLinks: number
  /** .git ties to another place (absoluteGitTie), which a move breaks. */
  readonly nested: number
}

/** Walks a directory by lstat, never following a link, leaving out UNWALKED entries and what lies under them. */
export async function walk(dir: string): Promise<Walk> {
  let newest = (await lstat(dir)).mtimeMs, seen = 0, selfLinks = 0, nested = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let entries: Dirent[]
    try { entries = await readdir(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.name === '.git') { if (await absoluteGitTie(path, entry.isDirectory())) nested += 1; continue }
      if (UNWALKED.has(entry.name)) continue
      seen += 1
      if (seen > TICKET_DIR_WALK_CAP) return { newest, cut: true, selfLinks, nested }
      try { newest = Math.max(newest, (await lstat(path)).mtimeMs) } catch { /* vanished */ }
      if (entry.isSymbolicLink()) {
        try { const to = await readlink(path); if (isAbsolute(to) && within(to, dir)) selfLinks += 1 } catch { /* vanished */ }
      } else if (entry.isDirectory()) stack.push(path)
    }
  }
  return { newest, cut: false, selfLinks, nested }
}

/** What a move would break, from a walk: '' when nothing. */
const breaks = (change: Walk): string => change.selfLinks > 0 ? 'self-links' : change.nested > 0 ? 'nested-worktree' : ''

type DirKind = 'worktree' | 'clone' | 'plain'
/** 'worktree' when .git is a file, 'clone' when it is a directory, 'plain' when there is none. */
async function kindOf(path: string): Promise<DirKind> {
  try { return (await lstat(join(path, '.git'))).isDirectory() ? 'clone' : 'worktree' } catch { return 'plain' }
}

/** The remote default branch a head must be in: origin's (or the only remote's) HEAD, else its main or master; '' when none. */
async function defaultBranch(cwd: string, git: TicketDirGit): Promise<string> {
  const remotes = (await git(['remote'], cwd)).split('\n').filter(remote => remote !== '')
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined
  if (remote === undefined) return ''
  try { const ref = await git(['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`], cwd); if (ref !== '') return ref } catch { /* not set */ }
  for (const name of ['main', 'master']) {
    try { await git(['rev-parse', '-q', '--verify', `refs/remotes/${remote}/${name}`], cwd); return `refs/remotes/${remote}/${name}` } catch { /* absent */ }
  }
  return ''
}

/** Whether `head` is in `ref`; a git failure other than "no" is thrown, so the caller keeps the worktree. */
async function isAncestor(head: string, ref: string, cwd: string, git: TicketDirGit): Promise<boolean> {
  try { await git(['merge-base', '--is-ancestor', head, ref], cwd); return true } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false
    throw error
  }
}

interface WorktreeCheck {
  readonly ok: boolean
  readonly reason: string
  readonly head: string
  readonly branch: string
  readonly gitDir: string
  /** Its head is in the remote's default branch. */
  readonly merged: boolean
}

/** Whether a worktree may be removed: nothing changed, every commit on a remote, nothing ignored beyond rebuildable output,
 *  and a detached head in the remote's default branch. */
async function worktreeCheck(wt: string, git: TicketDirGit): Promise<WorktreeCheck> {
  const failed: WorktreeCheck = { ok: false, reason: 'git-error', head: '', branch: '', gitDir: '', merged: false }
  try {
    if (canon(await realpath(await git(['rev-parse', '--show-toplevel'], wt))) !== canon(await realpath(wt))) return failed
    const gitDir = resolve(wt, await git(['rev-parse', '--git-common-dir'], wt))
    const head = await git(['rev-parse', 'HEAD'], wt)
    let branch = ''
    try { branch = await git(['symbolic-ref', '--short', '-q', 'HEAD'], wt) } catch { /* detached */ }
    const at = { head, branch, gitDir }
    const status = (await git(['status', '--porcelain', '-z', '--ignored'], wt)).split('\0').filter(entry => entry !== '')
    if (status.some(entry => !entry.startsWith('!! '))) return { ...at, ok: false, reason: 'dirty', merged: false }
    if (Number(await git(['rev-list', '--count', 'HEAD', '--not', '--remotes'], wt)) > 0) return { ...at, ok: false, reason: 'unpushed', merged: false }
    const into = await defaultBranch(wt, git)
    const merged = into !== '' && await isAncestor(head, into, wt, git)
    if (branch === '' && !merged) return { ...at, ok: false, reason: 'detached-unmerged', merged }
    const ignored = status.map(entry => entry.slice(3)).filter(path => !path.replace(/\/$/, '').split('/').some(part => REBUILDABLE.has(part)) && !path.endsWith('.tsbuildinfo'))
    if (ignored.length > 0) return { ...at, ok: false, reason: 'ignored-content', merged }
    return { ...at, ok: true, reason: '', merged }
  } catch { return failed }
}

/** The gitdir line of a worktree's .git file. */
const gitLine = (text: string): string | undefined => /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(text.slice(0, 4096))?.[1]

/**
 * A worktree's entry in its repository, from the gitdir line of its .git file: absolute, or relative to the worktree as
 * git writes it under worktree.useRelativePaths. Only `<repository>/worktrees/<name>` of the repository git names, within
 * `root` and reached with no link on the way; undefined otherwise.
 */
function entryPath(line: string | undefined, wt: string, root: string, gitDir: string): string | undefined {
  if (line === undefined) return undefined
  const admin = resolve(wt, line), folder = dirname(admin)
  try {
    if (basename(folder) !== 'worktrees' || canon(realpathSync(folder)) !== canon(folder) || canon(dirname(folder)) !== canon(realpathSync(gitDir))) return undefined
  } catch { return undefined }
  const rel = relative(root, admin)
  return rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : admin
}

/** Whether an entry's gitdir file names this worktree back: absolute, or relative to the entry. */
const namesBack = (text: string | undefined, admin: string, wt: string): boolean => text !== undefined && canon(resolve(admin, text.trim())) === canon(join(wt, '.git'))

/**
 * Whether a worktree's entry in its repository can go with it: 'ok' when the .git file names an entry under
 * `<repository>/worktrees/` within the same root that names this worktree back and is not locked.
 */
async function entryOf(wt: string, root: string, gitDir: string): Promise<'ok' | 'repository-elsewhere' | 'locked'> {
  try {
    const admin = entryPath(gitLine(await readFile(join(wt, '.git'), 'utf8')), wt, root, gitDir)
    if (admin === undefined || !namesBack(await readFile(join(admin, 'gitdir'), 'utf8'), admin, wt)) return 'repository-elsewhere'
    return await exists(join(admin, 'locked')) ? 'locked' : 'ok'
  } catch { return 'repository-elsewhere' }
}

/**
 * The ticket ids a DSH schedule names in what defines it: its title, prompt and target, whatever its status. What it
 * delivered already (lastDelivery, deliveryHistory) is history, not a use.
 * @param items - the schedule catalog's items.
 * @param workspaces - the folders of each workspace: from DSH 0.4.0 on a schedule may name a workspace instead of a folder.
 * @returns the ids.
 */
export function scheduleTicketIds(items: readonly unknown[], workspaces: ReadonlyMap<string, readonly string[]> = new Map()): Set<string> {
  const ids = new Set<string>()
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const { title, prompt, target, pendingDelivery } = item as Record<string, unknown>
    const text = JSON.stringify([title, prompt, target, pendingDelivery]), folders = [...workspaces].flatMap(([id, at]) => text.includes(id) ? at : [])
    for (const id of ticketIdsIn([text, ...folders].join('\n'))) ids.add(id)
  }
  return ids
}

/** The row's directory by its canonical path, when that is where the row says it is: no link anywhere under its root. */
export async function placed(row: TicketDirRow): Promise<{ readonly path: string; readonly root: string } | undefined> {
  const rel = relative(row.root, row.path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  try {
    if ((await lstat(row.root)).isSymbolicLink()) return undefined
    const root = await realpath(row.root)
    const path = join(root, rel)
    const st = await lstat(path)
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined
    if (canon(await realpath(path)) !== canon(path)) return undefined
    return { path, root }
  } catch { return undefined }
}

export type ManifestState = { readonly state: 'missing' } | { readonly state: 'foreign' } | { readonly state: 'open' | 'noted'; readonly manifest: Readonly<Record<string, unknown>> }
/** What a ticket.json's text says; undefined text (a link, not a file, too large) is not one the host can read. */
function parseManifest(text: string | undefined, ticketId: string): ManifestState {
  if (text === undefined) return { state: 'foreign' }
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { state: 'foreign' }
    const manifest = parsed as Record<string, unknown>
    if (manifest.ticketId !== ticketId) return { state: 'foreign' }
    return { state: typeof manifest.endedAt === 'string' ? 'noted' : 'open', manifest }
  } catch { return { state: 'foreign' } }
}
/** What a ticket directory's ticket.json says: none, not this ticket's (or not one the host can read), or this ticket's with or without its end. */
export async function manifestOf(dir: string, ticketId: string): Promise<ManifestState> {
  const file = join(dir, MANIFEST)
  let st
  try { st = await lstat(file) } catch { return { state: 'missing' } }
  if (!st.isFile() || st.size > MANIFEST_MAX_BYTES) return { state: 'foreign' }
  try { return parseManifest(await readFile(file, 'utf8'), ticketId) } catch { return { state: 'foreign' } }
}
/** The same, read through the directory held. */
export const manifestIn = (dir: HeldDir, ticketId: string): ManifestState =>
  dir.list().some(item => item.name === MANIFEST) ? parseManifest(dir.read(MANIFEST, MANIFEST_MAX_BYTES)?.toString('utf8'), ticketId) : { state: 'missing' }
/** kindOf, through the directory held. */
function kindIn(dir: HeldDir): DirKind {
  const git = dir.list().find(item => item.name === '.git')
  return git === undefined ? 'plain' : git.isDirectory() ? 'clone' : 'worktree'
}

/** What one pass knows besides the directory: when it looks, and what holds tickets now. */
export interface TicketDirLook {
  readonly now: number
  /** Ids processes name; undefined where the host cannot see its processes. */
  readonly processIds: ReadonlySet<string> | undefined
  /** Ids the DSH schedules and the system's timers name; undefined when the schedules could not be read. */
  readonly scheduledIds: ReadonlySet<string> | undefined
  /** Live seats' working directories. */
  readonly seatCwds: readonly string[]
  readonly git: TicketDirGit
}

/** Why something still holds a ticket's directory, '' when nothing does. `removing`: also what a removal or a move needs. */
export function holder(ticketId: string, path: string, look: TicketDirLook, removing: boolean): string {
  if (look.scheduledIds?.has(ticketId) === true) return 'referenced'
  if (look.seatCwds.some(cwd => within(cwd, path))) return 'seat-cwd'
  if (!removing) return ''
  if (look.scheduledIds === undefined) return 'schedules-unreadable'
  if (look.processIds === undefined) return 'process-scan-unavailable'
  if (look.processIds.has(ticketId)) return 'in-use'
  return ''
}

export interface TicketDirDecision {
  readonly ticketId: string
  readonly path: string
  readonly layout: TicketDirLayout
  readonly action: TicketDirAction
  /** Why it is kept; '' when it acts. */
  readonly reason: string
  /** move: where it goes. */
  readonly target?: string
  /** remove-worktree: what the judge saw, so that acting can tell a change. */
  readonly head?: string
  readonly branch?: string
  readonly gitDir?: string
}

/**
 * Judge one directory. Reads only; changes nothing.
 * @param row - a row of the view.
 * @param look - what the pass knows.
 * @param taken - move targets this pass already gave out: a second directory of the same ticket is kept.
 * @returns the decision.
 */
export async function judgeTicketDir(row: TicketDirRow, look: TicketDirLook, taken: Set<string> = new Set()): Promise<TicketDirDecision> {
  const base = { ticketId: row.ticketId, path: row.path, layout: row.layout }
  const keep = (reason: string): TicketDirDecision => ({ ...base, action: 'keep', reason })
  if (row.state !== 'ended') return keep(row.state)
  const endedAt = row.endedAt === undefined ? Number.NaN : Date.parse(row.endedAt)
  if (!Number.isFinite(endedAt)) return keep('end-unknown')
  if (look.now - endedAt < TICKET_DIR_GRACE_MS) return keep('grace')
  const where = await placed(row)
  if (where === undefined) return keep('not-canonical')
  const { path } = where
  const held = holder(row.ticketId, path, look, false)
  if (held !== '') return keep(held)
  const kind = await kindOf(path)
  if (kind === 'clone') return keep('clone')
  const noting = kind === 'plain' && row.layout === 'ticket-dir'
  if (noting) {
    const manifest = await manifestOf(path, row.ticketId)
    if (manifest.state === 'noted') return keep('noted')
    if (manifest.state === 'foreign') return keep('ticket-json-foreign')
  }
  // walk throws only when the directory itself is gone from its path since it was listed.
  const change = await walk(path).catch(() => undefined)
  const entries = change === undefined ? undefined : await readdir(path).catch(() => undefined)
  if (change === undefined || entries === undefined) return keep('not-canonical')
  if (change.cut) return keep('walk-cut')
  if (look.now - change.newest < TICKET_DIR_QUIET_MS) return keep('recent-write')
  const empty = entries.length === 0
  if (noting && !empty) return { ...base, action: 'note-end', reason: '' }
  const busy = holder(row.ticketId, path, look, true)
  if (busy !== '') return keep(busy)
  if (kind === 'worktree') {
    const check = await worktreeCheck(path, look.git)
    if (!check.ok) return keep(check.reason)
    const entry = await entryOf(path, where.root, check.gitDir)
    if (entry !== 'ok') return keep(entry)
    return { ...base, action: 'remove-worktree', reason: '', head: check.head, branch: check.branch, gitDir: check.gitDir }
  }
  if (empty) return { ...base, action: 'delete-empty', reason: '' }
  const broken = breaks(change)
  if (broken !== '') return keep(broken)
  const month = row.createdAt !== undefined && /^\d{4}-\d{2}/.test(row.createdAt) ? row.createdAt.slice(0, 7) : new Date(change.newest).toISOString().slice(0, 7)
  const target = join(where.root, TICKET_DIRS_FOLDER, month, row.ticketId)
  if (taken.has(canon(target)) || await exists(target)) return keep('target-exists')
  taken.add(canon(target))
  return { ...base, action: 'move', reason: '', target }
}

export interface TicketDirOutcome extends TicketDirDecision {
  readonly status: TicketDirStatus
  /** Why a planned action was skipped when it came to it; '' otherwise. */
  readonly detail: string
}

/** The end of the ticket, as ticket.json carries it. */
const endOf = (row: TicketDirRow): Record<string, string> => ({ endedAt: row.endedAt ?? '', outcome: row.outcome ?? '' })
const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n'

/** Holds `root` and each of `parts` below it, never following a link (made first when `make`); undefined, with all closed, when one cannot be held. */
export function holdChain(root: string, parts: readonly string[], make = false): HeldDir[] | undefined {
  const first = HeldDir.open(root)
  if (first === undefined) return undefined
  const held = [first]
  for (const part of parts) {
    const next = held.at(-1)!.child(part, make)
    if (next === undefined) { for (const dir of held) dir.close(); return undefined }
    held.push(next)
  }
  return held
}
/** Whether the canonical path still leads, level by level, to the directories held. */
export const stillAt = (root: string, parts: readonly string[], held: readonly HeldDir[]): boolean => held.every((dir, i) => dir.isAt(join(root, ...parts.slice(0, i))))

/** A worktree's entry in its repository (entryPath), from the .git file read through the worktree held. */
function adminEntry(dir: HeldDir, wt: string, root: string, gitDir: string): { readonly path: string; readonly parts: readonly string[]; readonly name: string } | undefined {
  const admin = entryPath(gitLine(dir.read('.git', 4096)?.toString('utf8') ?? ''), wt, root, gitDir)
  return admin === undefined ? undefined : { path: admin, parts: relative(root, dirname(admin)).split(sep), name: basename(admin) }
}

/**
 * Do what was decided, after checking each condition again. A check that fails skips the directory; nothing is forced.
 * Every change goes through directories held open from the root down (held-dir.ts), so a name swapped meanwhile can take
 * a change only somewhere else in the same workspace, never out of it; where the host cannot hold a directory open
 * (Windows) nothing is changed.
 * @param decision - the judge's decision for `row`.
 * @param row - the row it was made for.
 * @param look - a fresh look at what holds tickets now.
 * @returns the outcome.
 */
export async function actOnTicketDir(decision: TicketDirDecision, row: TicketDirRow, look: TicketDirLook): Promise<TicketDirOutcome> {
  const done = (detail = ''): TicketDirOutcome => ({ ...decision, status: 'done', detail })
  const skip = (detail: string): TicketDirOutcome => ({ ...decision, status: 'skipped', detail })
  if (decision.action === 'keep') return { ...decision, status: 'kept', detail: '' }
  if (!heldDirs()) return skip('no-held-dirs')
  const opened: HeldDir[][] = []
  const hold = (root: string, parts: readonly string[], make = false): HeldDir[] | undefined => { const chain = holdChain(root, parts, make); if (chain !== undefined) opened.push(chain); return chain }
  try {
    const where = await placed(row)
    if (where === undefined) return skip('not-canonical')
    const { path, root } = where
    const parts = relative(root, path).split(sep)
    const chain = hold(root, parts)
    if (chain === undefined) return skip('not-canonical')
    const dir = chain.at(-1)!, parent = chain.at(-2)!, leaf = parts.at(-1)!
    const held = holder(row.ticketId, path, look, decision.action !== 'note-end')
    if (held !== '') return skip(held)
    const kind = kindIn(dir)
    if (decision.action === 'note-end') {
      if (kind !== 'plain') return skip(`now a ${kind}`)
      const current = manifestIn(dir, row.ticketId)
      if (current.state === 'noted') return skip('noted')
      if (current.state === 'foreign') return skip('ticket-json-foreign')
      const manifest = current.state === 'open' ? current.manifest : { ticketId: row.ticketId, team: row.team ?? '', ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}), writtenBy: TICKET_DIR_WRITER }
      if (!stillAt(root, parts, chain)) return skip('not-canonical')
      // Written beside it and renamed over it, in the directory held: a link put there is replaced, not followed.
      const temporary = `.${MANIFEST}.${randomUUID()}.tmp`
      if (!dir.create(temporary, json({ ...manifest, ...endOf(row) }))) return skip('ticket.json not writable')
      try { renameSync(dir.at(temporary), dir.at(MANIFEST)) } catch (error) { try { unlinkSync(dir.at(temporary)) } catch { /* gone */ } throw error }
      return done()
    }
    const change = await walk(path).catch(() => undefined)
    if (change === undefined) return skip('not-canonical')
    if (change.cut) return skip('walk-cut')
    if (look.now - change.newest < TICKET_DIR_QUIET_MS) return skip('recent-write')
    if (decision.action === 'remove-worktree') {
      if (kind !== 'worktree') return skip(`now a ${kind}`)
      const check = await worktreeCheck(path, look.git)
      if (!check.ok) return skip(check.reason)
      if (check.head !== decision.head || check.branch !== decision.branch || check.gitDir !== decision.gitDir) return skip('changed since judged')
      const entry = adminEntry(dir, path, root, check.gitDir)
      const entryChain = entry === undefined ? undefined : hold(root, [...entry.parts, entry.name])
      if (entry === undefined || entryChain === undefined) return skip('repository-elsewhere')
      const admin = entryChain.at(-1)!, folder = entryChain.at(-2)!
      if (admin.list().some(item => item.name === 'locked')) return skip('locked')
      if (!namesBack(admin.read('gitdir', 4096)?.toString('utf8'), entry.path, path)) return skip('repository-elsewhere')
      if (!stillAt(root, parts, chain) || !stillAt(root, [...entry.parts, entry.name], entryChain)) return skip('not-canonical')
      await emptyHeldDir(dir)
      rmdirSync(parent.at(leaf))
      // Then its entry in the repository, as `git worktree prune` drops it; the branch and its commits stay.
      try { await emptyHeldDir(admin); rmdirSync(folder.at(entry.name)) } catch { return done('its entry in the repository left') }
      return done()
    }
    if (kind !== 'plain') return skip(`now a ${kind}`)
    if (decision.action === 'delete-empty') {
      if (dir.list().length !== 0) return skip('no longer empty')
      if (!stillAt(root, parts, chain)) return skip('not-canonical')
      rmdirSync(parent.at(leaf))
      return done()
    }
    const broken = breaks(change)
    if (broken !== '') return skip(broken)
    const to = decision.target === undefined ? [] : relative(root, decision.target).split(sep)
    if (decision.target === undefined || to.length !== 3 || to[0] !== TICKET_DIRS_FOLDER || !MONTH.test(to[1] ?? '') || to[2] !== row.ticketId) return skip('target is not <root>/a2a-tickets/<month>/<id>')
    const folderChain = hold(root, to.slice(0, 2), true)
    const folder = folderChain?.at(-1)
    if (folderChain === undefined || folder === undefined) return skip('target folder is a link or a file')
    if (lstatSync(folder.at(row.ticketId), { throwIfNoEntry: false }) !== undefined) return skip('target-exists')
    if (!stillAt(root, parts, chain) || !stillAt(root, to.slice(0, 2), folderChain)) return skip('not-canonical')
    renameSync(parent.at(leaf), folder.at(row.ticketId))
    const moved = folder.child(row.ticketId)
    if (moved !== undefined) opened.push([moved])
    // Swapped meanwhile: what stood in its place was moved instead (a link as itself), and nothing is written.
    if (moved === undefined || !moved.same(dir)) return { ...decision, status: 'failed', detail: 'swapped meanwhile' }
    const manifest = { ticketId: row.ticketId, team: row.team ?? '', ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}), ...endOf(row), movedFrom: path, movedAt: new Date(look.now).toISOString(), writtenBy: TICKET_DIR_WRITER }
    return moved.create(MANIFEST, json(manifest)) ? done() : done('moved; its own ticket.json kept')
  } catch {
    return { ...decision, status: 'failed', detail: 'error' }
  } finally { for (const chain of opened) for (const dir of chain) dir.close() }
}

export interface TicketDirRetireCounts {
  readonly total: number
  /** Planned (report) or done (act), by action. */
  readonly byAction: Readonly<Record<string, number>>
  /** Kept, by reason. */
  readonly kept: Readonly<Record<string, number>>
  readonly planned: number
  readonly done: number
  readonly skipped: number
  readonly failed: number
  /** Directories someone has to look at: kept or skipped for a reason that does not pass by itself, or failed. */
  readonly blocked: number
}

export interface TicketDirRetireReport {
  readonly mode: 'report' | 'act'
  readonly at: string
  readonly finishedAt: string
  /** Whether the host could see what its processes hold. Without it nothing is removed or moved. */
  readonly processScan: boolean
  readonly counts: TicketDirRetireCounts
  readonly rows: readonly TicketDirOutcome[]
  /** #1420 slice 2c: what the purge listed or removed (ticket-dir-purge.ts); absent when it is off. */
  readonly purge?: TicketDirPurgeReport
}

/** What admin state shows: the three numbers of the design's end state, from the last pass. */
export interface TicketDirRetireState {
  readonly mode: TicketDirRetireMode
  /** From the last pass; absent before the first. */
  readonly lastPassAt?: string
  readonly directories?: number
  readonly blocked?: number
  /** Directories retired since 00:00 UTC (removed, deleted, moved or noted), counted since the host started. */
  readonly retiredToday: number
  /** #1420 slice 2c; absent when the purge is off. */
  readonly purge?: TicketDirPurgeState
}

/** The purge's part of admin state. */
export interface TicketDirPurgeState {
  readonly mode: TicketDirPurgeMode
  /** From the last pass: targets a `report` pass would remove. */
  readonly planned?: number
  /** Targets removed since 00:00 UTC, counted since the host started. */
  readonly purgedToday: number
  /** What those removals freed on disk, in bytes. */
  readonly freedBytesToday: number
}

function tally(outcomes: readonly TicketDirOutcome[]): TicketDirRetireCounts {
  const byAction: Record<string, number> = {}, kept: Record<string, number> = {}
  let planned = 0, done = 0, skipped = 0, failed = 0, blocked = 0
  const bump = (into: Record<string, number>, key: string): void => { into[key] = (into[key] ?? 0) + 1 }
  for (const outcome of outcomes) {
    if (outcome.status === 'kept') { bump(kept, outcome.reason); if (!SETTLED.has(outcome.reason)) blocked += 1 }
    else if (outcome.status === 'planned') { planned += 1; bump(byAction, outcome.action) }
    else if (outcome.status === 'done') { done += 1; bump(byAction, outcome.action) }
    else if (outcome.status === 'skipped') { skipped += 1; if (!SETTLED.has(outcome.detail)) blocked += 1 }
    else { failed += 1; blocked += 1 }
  }
  const sorted = (from: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(from).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return { total: outcomes.length, byAction: sorted(byAction), kept: sorted(kept), planned, done, skipped, failed, blocked }
}

export interface TicketDirRetirerDeps {
  readonly mode: () => TicketDirRetireMode
  /** Every row the view lists now (ticket-dirs.ts), with no limit. */
  readonly rows: () => readonly TicketDirRow[]
  /** Live seats' working directories. */
  readonly seatCwds: () => Iterable<string>
  readonly processIds?: () => Promise<ReadonlySet<string> | undefined>
  /** The DSH schedules' and the system timers' ids; undefined when the schedules could not be read. */
  readonly scheduledIds?: () => Promise<ReadonlySet<string> | undefined>
  readonly git?: TicketDirGit
  readonly now?: () => number
  readonly log?: (line: string) => void
  /** #1420 slice 2c: the purge step (ticket-dir-purge.ts ticketDirPurger); absent: no purge. */
  readonly purge?: TicketDirPurger
}

const turn = (): Promise<void> => new Promise(done => setImmediate(done))

/** Runs passes, one at a time, and keeps the last report. */
export class TicketDirRetirer {
  private running: Promise<TicketDirRetireReport | undefined> | undefined
  private last: TicketDirRetireReport | undefined
  private day = ''
  private retired = 0
  private purged = 0
  private freed = 0

  constructor(private readonly d: TicketDirRetirerDeps) {}

  /**
   * One pass, unless the mode is off. A pass already running is returned instead of a second one. Never rejects.
   * @returns the pass's report, or undefined when none ran.
   */
  pass(): Promise<TicketDirRetireReport | undefined> {
    this.running ??= this.run().catch((error: unknown) => {
      this.d.log?.(`superagent: ticket directories: the pass stopped (${error instanceof Error ? error.name : 'error'}); nothing more was done`)
      return undefined
    }).finally(() => { this.running = undefined })
    return this.running
  }

  /** The last pass's report. */
  report(): TicketDirRetireReport | undefined { return this.last }

  /** What admin state shows. */
  state(): TicketDirRetireState {
    const last = this.last
    const today = new Date((this.d.now ?? Date.now)()).toISOString().slice(0, 10)
    return {
      mode: this.d.mode(),
      ...(last !== undefined ? { lastPassAt: last.finishedAt, directories: last.counts.total, blocked: last.counts.blocked } : {}),
      retiredToday: this.day === today ? this.retired : 0,
      ...(this.d.purge !== undefined ? {
        purge: {
          mode: this.d.purge.mode(),
          ...(last?.purge !== undefined ? { planned: last.purge.counts.planned } : {}),
          purgedToday: this.day === today ? this.purged : 0,
          freedBytesToday: this.day === today ? this.freed : 0,
        },
      } : {}),
    }
  }

  private async run(): Promise<TicketDirRetireReport | undefined> {
    const mode = this.d.mode()
    if (mode === 'off') return undefined
    const now = this.d.now ?? Date.now
    const git = this.d.git ?? runGit
    const started = now()
    const rows = this.d.rows()
    const seatCwds: string[] = []
    for (const cwd of this.d.seatCwds()) {
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) continue
      try { seatCwds.push(await realpath(cwd)) } catch { seatCwds.push(resolve(cwd)) }
    }
    const look = async (): Promise<TicketDirLook> => {
      const [processIds, scheduledIds] = await Promise.all([(this.d.processIds ?? procTicketIds)(), (this.d.scheduledIds ?? timerTicketIds)()])
      return { now: now(), processIds, scheduledIds, seatCwds, git }
    }
    const judging = await look()
    const taken = new Set<string>()
    const decisions: TicketDirDecision[] = []
    for (const row of rows) {
      decisions.push(await judgeTicketDir(row, judging, taken))
      await turn()
    }
    // Windows: the host changes nothing in a workspace (held-dir.ts), so an `act` pass there only reports.
    const acting = mode === 'act' && heldDirs()
    // #1420 slice 2c: what may go from the directories this pass leaves where they are (ticket-dir-purge.ts).
    const purger = this.d.purge
    const purgeMode = purger?.mode() ?? 'off'
    const purgeRows: TicketDirPurgeRow[] = []
    if (purger !== undefined && purgeMode !== 'off') {
      for (const [index, row] of rows.entries()) {
        purgeRows.push(await purger.judge(row, decisions[index] as TicketDirDecision, judging, acting))
        await turn()
      }
    }
    const purging = purger !== undefined && purgeMode === 'act' && heldDirs()
    // The purge goes first: a note-end after it still acts, while its write before the purge would hold the directory a day.
    if (purger !== undefined && purging && purgeRows.some(judged => judged.targets.some(target => target.status === 'planned'))) {
      const fresh = await look()
      const pacing = purger.pacing()
      for (const [index, judged] of purgeRows.entries()) {
        if (!judged.targets.some(target => target.status === 'planned')) continue
        purgeRows[index] = await purger.act(rows[index] as TicketDirRow, judged, fresh, pacing)
        await turn()
      }
    }
    let outcomes: TicketDirOutcome[]
    if (acting && decisions.some(decision => decision.action !== 'keep')) {
      const acting = await look()
      outcomes = []
      for (const [index, decision] of decisions.entries()) {
        outcomes.push(await actOnTicketDir(decision, rows[index] as TicketDirRow, acting))
        if (decision.action !== 'keep') await turn()
      }
    } else {
      outcomes = decisions.map(decision => ({ ...decision, status: decision.action === 'keep' ? 'kept' : 'planned', detail: '' }))
    }
    const finished = now()
    const day = new Date(finished).toISOString().slice(0, 10)
    if (day !== this.day) { this.day = day; this.retired = 0; this.purged = 0; this.freed = 0 }
    const counts = tally(outcomes)
    this.retired += counts.done
    const purge: TicketDirPurgeReport | undefined = purger === undefined || purgeMode === 'off' ? undefined : { mode: purging ? 'act' : 'report', counts: purger.tally(purgeRows), rows: purgeRows }
    if (purge !== undefined) { this.purged += purge.counts.done; this.freed += purge.counts.freedBytes }
    const report: TicketDirRetireReport = { mode: acting ? 'act' : 'report', at: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(), processScan: judging.processIds !== undefined, counts, rows: outcomes, ...(purge !== undefined ? { purge } : {}) }
    this.last = report
    this.d.log?.(acting
      ? `superagent: ticket directories (act): ${String(counts.total)} listed, ${String(counts.done)} retired, ${String(counts.skipped)} skipped, ${String(counts.failed)} failed, ${String(counts.blocked)} blocked`
      : `superagent: ticket directories (report${mode === 'act' ? ': this host cannot hold directories open' : ''}): ${String(counts.total)} listed, ${String(counts.planned)} to retire, ${String(counts.blocked)} blocked`)
    if (purge !== undefined) {
      const c = purge.counts
      this.d.log?.(purging
        ? `superagent: ticket directories, purge (act): ${String(c.done)} removed, ${String(c.skipped)} skipped, ${String(c.failed)} failed; ${String(c.removedEntries)} entries, ${String(Math.round(c.freedBytes / 1_048_576))} MiB freed`
        : `superagent: ticket directories, purge (report${purgeMode === 'act' ? ': this host cannot hold directories open' : ''}): ${String(c.planned)} to remove in ${String(c.directories)} directories`)
    }
    return report
  }
}
