// @vitest-environment node
/**
 * #1420 slice 2c (docs/design/superagent-ticket-dirs.md): 24 hours after its ticket ended, a ticket's work directory loses
 * its rebuildable middleware and the scratch in its own tmp/, on the conditions of a removal in slice 2b. Documents, data,
 * evidence, other tickets' directories, repositories and anything git tracks stay. Real directories and git.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { type Dirent, existsSync, linkSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { HeldDir } from '../../src/superagent/host/held-dir.ts'
import { actOnTicketDirPurge, judgeTicketDirPurge, PURGE_RECHECK_MS, purgePacing, tallyPurge, ticketDirPurger, type TicketDirPurgeRow } from '../../src/superagent/host/ticket-dir-purge.ts'
import { judgeTicketDir, runGit, TicketDirRetirer, type TicketDirDecision, type TicketDirLook } from '../../src/superagent/host/ticket-dir-retire.ts'
import { ticketDirsView, type TicketDirLayout, type TicketDirRow, type TicketLedgerEntry } from '../../src/superagent/host/ticket-dirs.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.now()
/** Every pass below looks three days after the files were written: past the 24-hour windows. */
const LATER = T0 + 3 * DAY
const ENDED = new Date(T0 - HOUR).toISOString()
const CREATED = '2026-11-20T08:00:00.000Z'

const newId = (): string => randomBytes(16).toString('hex')
const dir = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const look = (over: Partial<TicketDirLook> = {}): TicketDirLook => ({ now: LATER, processIds: new Set(), scheduledIds: new Set(), seatCwds: [], git: runGit, ...over })
const row = (root: string, path: string, layout: TicketDirLayout, ticketId: string, over: Partial<TicketDirRow> = {}): TicketDirRow =>
  ({ ticketId, path, root, layout, state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done', ...over })
const keep = (r: TicketDirRow, reason = 'clone'): TicketDirDecision => ({ ticketId: r.ticketId, path: r.path, layout: r.layout, action: 'keep', reason })
const ended = (endedAt = ENDED): TicketLedgerEntry => ({ state: 'ended', team: '', createdAt: CREATED, endedAt, outcome: 'done' })

type Tree = Record<string, string | { link: string } | null>
/** Writes `tree` under `base`: a file's text, a link's target, or null for a directory. */
function make(base: string, tree: Tree): void {
  for (const [rel, what] of Object.entries(tree)) {
    const path = join(base, rel)
    mkdirSync(dirname(path), { recursive: true })
    if (what === null) mkdirSync(path, { recursive: true })
    else if (typeof what === 'string') writeFileSync(path, what)
    else symlinkSync(what.link, path)
  }
}
const there = (base: string, rel: string): boolean => { try { lstatSync(join(base, rel)); return true } catch { return false } }
/** Sets the times of `path` and of everything under it, links as themselves, to `at`. */
function age(path: string, at: Date): void {
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name), at)
  lutimesSync(path, at, at)
}

/** A ticket's directory in a2a-tickets: middleware, a tmp/ of scratch and of what it keeps, and what the purge never takes. */
function ticketDir(root: string, id: string, other = newId()): string {
  const path = join(root, 'a2a-tickets', '2026-11', id)
  const outside = join(root, 'outside')
  make(root, { 'outside/keep.bin': 'outside\n' })
  make(path, {
    'notes.md': 'work\n',
    'node_modules/pkg/index.js': 'x\n',
    'node_modules/pkg/node_modules/dep/index.js': 'y\n',
    'node_modules/.bin/tool': { link: join(outside, 'keep.bin') },
    'app/.venv/bin/python': 'py\n',
    'app/src/__pycache__/m.pyc': 'pyc\n',
    'reports/node_modules/kept.js': 'evidence\n',
    [`${other}/node_modules/other.js`]: 'another ticket\n',
    'build/node_modules/out.js': 'built\n',
    'lib/node_modules': { link: outside },
    'tmp/scratch.log': 'scratch\n',
    'tmp/data.csv': 'a,b\n',
    'tmp/run.db-wal': 'wal\n',
    'tmp/cache/blob.bin': 'blob\n',
    'tmp/evidence/shot.bin': 'evidence\n',
    'tmp/交付/x.bin': 'deliverable\n',
    'tmp/reports': { link: outside },
    'tmp/out.lnk': { link: join(outside, 'keep.bin') },
    'tmp/clone/.git/HEAD': 'ref: refs/heads/main\n',
    'tmp/clone/x.tmp': 'in a repository\n',
    'tmp/node_modules/z.js': 'z\n',
  })
  return path
}
/** What the purge removes from ticketDir, and what it leaves there. */
const GONE = ['node_modules', 'app/.venv', 'app/src/__pycache__', 'tmp/node_modules', 'tmp/scratch.log', 'tmp/cache', 'tmp/out.lnk']
const LEFT = ['notes.md', 'app/src', 'reports/node_modules/kept.js', 'build/node_modules/out.js', 'lib/node_modules', 'tmp', 'tmp/data.csv', 'tmp/run.db-wal', 'tmp/evidence/shot.bin', 'tmp/交付/x.bin', 'tmp/reports', 'tmp/clone/x.tmp', 'tmp/clone/.git/HEAD']
/** Entries those removals take: node_modules 8, .venv 3, __pycache__ 2, tmp/node_modules 2, from tmp/ 4. */
const REMOVED = 19

const planned = (judged: TicketDirPurgeRow): string[] => judged.targets.filter(t => t.status === 'planned').map(t => `${t.class}:${t.path}`).sort()

describe('purging an ended ticket\'s work directory', () => {
  it('leaves a directory it is not to look at: open, unknown, no end, within 24 hours, held, unseen, retiring or changed', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = ticketDir(root, id)
    const r = row(root, path, 'ticket-dir', id)
    const reason = async (over: Partial<TicketDirRow>, l: Partial<TicketDirLook> = {}, decision = keep(r), acting = false): Promise<string> =>
      (await judgeTicketDirPurge({ ...r, ...over }, decision, look(l), acting)).reason
    expect(await reason({ state: 'open', endedAt: undefined })).toBe('open')
    expect(await reason({ state: 'unknown', endedAt: undefined })).toBe('unknown')
    expect(await reason({ endedAt: undefined })).toBe('end-unknown')
    expect(await reason({ endedAt: 'not a time' })).toBe('end-unknown')
    expect(await reason({ endedAt: new Date(LATER - 23 * HOUR).toISOString() })).toBe('grace')
    expect(await reason({ endedAt: new Date(LATER - 25 * HOUR).toISOString() })).toBe('')
    expect(await reason({}, { scheduledIds: new Set([id]) })).toBe('referenced')
    expect(await reason({}, { seatCwds: [join(path, 'app')] })).toBe('seat-cwd')
    expect(await reason({}, { processIds: new Set([id]) })).toBe('in-use')
    expect(await reason({}, { processIds: undefined })).toBe('process-scan-unavailable')
    expect(await reason({}, { scheduledIds: undefined })).toBe('schedules-unreadable')
    // A ticket.json naming another ticket: not this ticket's directory, whatever the retirement made of it.
    writeFileSync(join(path, 'ticket.json'), JSON.stringify({ ticketId: newId() }))
    expect(await reason({})).toBe('ticket-json-foreign')
    writeFileSync(join(path, 'ticket.json'), JSON.stringify({ ticketId: id }))
    expect(await reason({})).toBe('')
    // A directory the retirement removes, deletes or moves this pass is left to it; one it only lists is not.
    for (const action of ['move', 'remove-worktree', 'delete-empty'] as const) {
      expect(await reason({}, {}, { ...keep(r), action, reason: '' }, true)).toBe('retiring')
      expect(await reason({}, {}, { ...keep(r), action, reason: '' }, false)).toBe('')
    }
    expect(await reason({}, {}, { ...keep(r), action: 'note-end', reason: '' }, true)).toBe('')
    // A change within 24 hours anywhere but in middleware and .git holds the whole directory.
    utimesSync(join(path, 'tmp', 'evidence', 'shot.bin'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    expect(await reason({})).toBe('recent-write')
    // Not the canonical path: a link on the way.
    symlinkSync(path, join(root, 'via-link'))
    expect(await reason({ path: join(root, 'via-link') })).toBe('not-canonical')
    // Nothing to take.
    const bare = newId(), barePath = join(root, bare)
    make(barePath, { 'notes.md': 'work\n' })
    expect((await judgeTicketDirPurge(row(root, barePath, 'root', bare), keep(r), look(), false)).reason).toBe('nothing-to-purge')
  })

  it('lists the outermost middleware and the ticket\'s tmp/, and nothing under evidence, other tickets, build output or links', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = ticketDir(root, id)
    const r = row(root, path, 'ticket-dir', id)
    const judged = await judgeTicketDirPurge(r, await judgeTicketDir(r, look()), look(), true)
    expect(judged.reason).toBe('')
    expect(planned(judged)).toEqual([
      `middleware:${join(path, 'app', '.venv')}`, `middleware:${join(path, 'app', 'src', '__pycache__')}`,
      `middleware:${join(path, 'node_modules')}`, `middleware:${join(path, 'tmp', 'node_modules')}`, `tmp:${join(path, 'tmp')}`,
    ])
    expect(judged.targets.every(t => t.repo === '' && t.removedEntries === 0 && t.freedBytes === 0)).toBe(true)
    // Judging changes nothing.
    for (const rel of [...GONE, ...LEFT]) expect(there(path, rel), rel).toBe(true)
  })

  it('removes them through held directories, keeps what tmp/ keeps, and never follows a link', async () => {
    const root = dir('sa-purge-')
    const id = newId(), other = newId(), path = ticketDir(root, id, other)
    const r = row(root, path, 'ticket-dir', id)
    const judged = await judgeTicketDirPurge(r, keep(r, 'noted'), look(), true)
    const pauses: number[] = []
    const pacing = purgePacing({ pauseEvery: 5, pause: async () => { pauses.push(pacing.left) } })
    const acted = await actOnTicketDirPurge(r, judged, look(), pacing)
    expect(acted.targets.map(t => [t.class, t.status, t.detail])).toEqual(expect.arrayContaining([['middleware', 'done', ''], ['tmp', 'done', '']]))
    expect(acted.targets.every(t => t.status === 'done')).toBe(true)
    for (const rel of GONE) expect(there(path, rel), rel).toBe(false)
    for (const rel of LEFT) expect(there(path, rel), rel).toBe(true)
    expect(there(path, `${other}/node_modules/other.js`)).toBe(true)
    // Links were removed as links: what they named is untouched.
    expect(readFileSync(join(root, 'outside', 'keep.bin'), 'utf8')).toBe('outside\n')
    const counts = tallyPurge([acted])
    expect(counts).toMatchObject({ directories: 1, done: 5, planned: 0, skipped: 0, failed: 0, removedEntries: REMOVED })
    expect(counts.freedBytes).toBeGreaterThan(0)
    expect(acted.targets.find(t => t.class === 'tmp')?.removedEntries).toBe(4)
    expect(acted.targets.find(t => t.path === join(path, 'node_modules'))?.removedEntries).toBe(8)
    // A pause after every five entries, the budget counted down as it went.
    expect(pauses).toHaveLength(Math.floor(REMOVED / 5))
    expect(pacing.left).toBe(200_000 - REMOVED)
    // A second pass finds nothing more to take.
    const again = await judgeTicketDirPurge(r, keep(r, 'noted'), look({ now: LATER + 2 * DAY }), true)
    expect(again.targets.map(t => [t.class, t.status, t.detail])).toEqual([['tmp', 'kept', 'nothing-to-remove']])
  })

  it('keeps what git tracks, a tmp/ that is a repository, and middleware changed within 24 hours', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    make(path, { 'README.md': 'readme\n', 'vendor/node_modules/pinned.js': 'tracked\n', 'node_modules/x.js': 'ignored\n', '.gitignore': 'node_modules/\n', 'tmp/fixture.bin': 'tracked\n' })
    git(path, 'init', '-q')
    git(path, 'add', '-f', 'README.md', '.gitignore', 'vendor', 'tmp')
    git(path, 'commit', '-q', '-m', 'init')
    make(path, { 'tmp/scratch.bin': 'untracked\n', '.cache/x.bin': 'cache\n' })
    const r = row(root, path, 'root', id)
    utimesSync(join(path, '.cache'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    const byPath = Object.fromEntries(judged.targets.map(t => [t.path, [t.status, t.detail, t.repo]]))
    expect(byPath).toEqual({
      [join(path, 'node_modules')]: ['planned', '', path],
      [join(path, 'vendor', 'node_modules')]: ['kept', 'tracked', path],
      [join(path, '.cache')]: ['kept', 'recent-write', path],
      [join(path, 'tmp')]: ['kept', 'tracked', path],
    })
    expect(tallyPurge([judged])).toMatchObject({ planned: 1 })
    expect(tallyPurge([judged]).kept).toEqual({ tracked: 2 })
    // Checked again when it comes to it: changed since, or tracked since.
    const nodeModules = async (): Promise<unknown> => (await actOnTicketDirPurge(r, judged, look(), purgePacing())).targets.find(t => t.path === join(path, 'node_modules'))
    utimesSync(join(path, 'node_modules'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    expect(await nodeModules()).toMatchObject({ status: 'skipped', detail: 'recent-write' })
    utimesSync(join(path, 'node_modules'), new Date(T0), new Date(T0))
    git(path, 'add', '-f', 'node_modules/x.js')
    expect(await nodeModules()).toMatchObject({ status: 'skipped', detail: 'tracked' })
    git(path, 'rm', '-q', '--cached', 'node_modules/x.js')
    // Swapped for another directory after it was held, before it is emptied: neither is touched.
    const swap = async (args: readonly string[], cwd: string): Promise<string> => {
      if (there(path, 'node_modules/x.js')) { renameSync(join(path, 'node_modules'), join(path, 'nm-held')); make(path, { 'node_modules/new.js': 'new\n' }) }
      return runGit(args, cwd)
    }
    expect((await actOnTicketDirPurge(r, judged, look({ git: swap }), purgePacing())).targets.find(t => t.path === join(path, 'node_modules'))).toMatchObject({ status: 'skipped', detail: 'not-canonical' })
    expect([there(path, 'nm-held/x.js'), there(path, 'node_modules/new.js')]).toEqual([true, true])
    renameSync(join(path, 'node_modules'), join(path, 'nm-new'))
    renameSync(join(path, 'nm-held'), join(path, 'node_modules'))
    expect(await nodeModules()).toMatchObject({ status: 'done', removedEntries: 2 })
    expect([there(path, 'node_modules'), there(path, 'vendor/node_modules/pinned.js'), there(path, '.cache/x.bin'), there(path, 'tmp/scratch.bin')]).toEqual([false, true, true, true])
    // A name git would read as pathspec magic is taken as written: `:!x` names that directory, not all but `x`.
    make(path, { ':!x/node_modules/x.js': 'x\n' })
    const magic = await judgeTicketDirPurge(r, keep(r), look(), true)
    expect(magic.targets.find(t => t.path === join(path, ':!x', 'node_modules'))).toMatchObject({ status: 'planned' })
    // A git that fails keeps the target.
    make(path, { 'node_modules/y.js': 'again\n' })
    const failing = await judgeTicketDirPurge(r, keep(r), look({ git: async () => { throw new Error('git') } }), true)
    expect(failing.targets.find(t => t.path === join(path, 'node_modules'))).toMatchObject({ status: 'kept', detail: 'git-error' })
    // tmp/ holding .git is a repository: kept whole.
    const id2 = newId(), path2 = join(root, id2)
    make(path2, { 'tmp/.git/HEAD': 'ref: refs/heads/main\n', 'tmp/x.bin': 'x\n' })
    const repo = await judgeTicketDirPurge(row(root, path2, 'root', id2), keep(r), look(), true)
    expect(repo.targets).toMatchObject([{ class: 'tmp', status: 'kept', detail: 'tmp-is-a-repository' }])
  })

  it('checks again before it removes, and skips what changed since it judged', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = ticketDir(root, id)
    const r = row(root, path, 'ticket-dir', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    const skippedAll = (out: TicketDirPurgeRow, detail: string): void => {
      expect(out.targets.map(t => [t.status, t.detail])).toEqual(judged.targets.map(() => ['skipped', detail]))
      for (const rel of GONE) expect(there(path, rel), rel).toBe(true)
    }
    skippedAll(await actOnTicketDirPurge(r, judged, look({ processIds: new Set([id]) }), purgePacing()), 'in-use')
    skippedAll(await actOnTicketDirPurge(r, judged, look({ processIds: undefined }), purgePacing()), 'process-scan-unavailable')
    skippedAll(await actOnTicketDirPurge(r, judged, look(), purgePacing({ left: 0 })), 'budget')
    // Once a pass has spent its budget it looks no further: not even at what holds the directory.
    skippedAll(await actOnTicketDirPurge(r, judged, look({ processIds: new Set([id]) }), purgePacing({ left: 0 })), 'budget')
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try { skippedAll(await actOnTicketDirPurge(r, judged, look(), purgePacing()), 'no-held-dirs') } finally { Object.defineProperty(process, 'platform', { value: platform }) }
    utimesSync(join(path, 'notes.md'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    skippedAll(await actOnTicketDirPurge(r, judged, look(), purgePacing()), 'recent-write')
    utimesSync(join(path, 'notes.md'), new Date(T0), new Date(T0))
    // node_modules swapped for a link to a directory outside: the link is not followed, and what it names stays.
    const elsewhere = join(root, 'elsewhere')
    renameSync(join(path, 'node_modules'), elsewhere)
    symlinkSync(elsewhere, join(path, 'node_modules'))
    // tmp/ that became a repository is left whole.
    make(path, { 'tmp/.git/HEAD': 'ref: refs/heads/main\n' })
    const acted = await actOnTicketDirPurge(r, judged, look(), purgePacing())
    const byPath = Object.fromEntries(acted.targets.map(t => [t.path, [t.status, t.detail]]))
    expect(byPath[join(path, 'node_modules')]).toEqual(['skipped', 'not-canonical'])
    expect(byPath[join(path, 'tmp')]).toEqual(['skipped', 'tmp-is-a-repository'])
    expect(byPath[join(path, 'app', '.venv')]).toEqual(['done', ''])
    expect(existsSync(join(elsewhere, 'pkg', 'index.js')) && there(path, 'tmp/scratch.log')).toBe(true)
    // A target the judgement did not make is refused whatever it names.
    const forged: TicketDirPurgeRow = { ...judged, targets: [
      { class: 'middleware', path: join(path, 'reports', 'node_modules'), repo: '', status: 'planned', detail: '', removedEntries: 0, freedBytes: 0 },
      { class: 'middleware', path: join(path, 'notes.md'), repo: '', status: 'planned', detail: '', removedEntries: 0, freedBytes: 0 },
      { class: 'tmp', path: join(path, 'app'), repo: '', status: 'planned', detail: '', removedEntries: 0, freedBytes: 0 },
      { class: 'middleware', path: join(root, 'outside'), repo: '', status: 'planned', detail: '', removedEntries: 0, freedBytes: 0 },
    ] }
    const refused = await actOnTicketDirPurge(r, forged, look(), purgePacing())
    expect(refused.targets.map(t => [t.status, t.detail])).toEqual([['skipped', 'not a target'], ['skipped', 'not a target'], ['skipped', 'not a target'], ['skipped', 'not a target']])
    expect([there(path, 'reports/node_modules/kept.js'), there(path, 'notes.md'), there(path, 'app/src'), there(root, 'outside/keep.bin')]).toEqual([true, true, true, true])
  })

  it('starts no target once a pass has removed its budget, and finishes the one it started', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = ticketDir(root, id)
    const r = row(root, path, 'ticket-dir', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    const pacing = purgePacing({ left: 2, pause: async () => {} })
    const acted = await actOnTicketDirPurge(r, judged, look(), pacing)
    const done = acted.targets.filter(t => t.status === 'done')
    expect(done).toHaveLength(1)
    expect(done[0]?.class).toBe('middleware')
    expect(there(path, done[0]!.path.slice(path.length + 1))).toBe(false)
    expect(acted.targets.filter(t => t.status === 'skipped').map(t => t.detail)).toEqual(['budget', 'budget', 'budget', 'budget'])
    expect(pacing.left).toBe(2 - done[0]!.removedEntries)
  })

  it('keeps what changed within 24 hours anywhere in tmp/, build output there included', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    make(path, { 'tmp/out/fresh.bin': 'fresh\n', 'tmp/out/old.bin': 'old\n', 'tmp/dist/old.js': 'old\n', 'tmp/build/old.log': 'old\n', 'tmp/coverage/later.bin': 'later\n' })
    // Five minutes old: a file in tmp/out, and tmp/dist itself. The directory's own check leaves build output out.
    const recent = new Date(LATER - 5 * 60_000)
    utimesSync(join(path, 'tmp', 'out', 'fresh.bin'), recent, recent)
    utimesSync(join(path, 'tmp', 'dist'), recent, recent)
    const r = row(root, path, 'root', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    expect(judged.targets).toMatchObject([{ class: 'tmp', status: 'planned' }])
    // Changed after the judgement: looked at again when it comes to it.
    utimesSync(join(path, 'tmp', 'coverage', 'later.bin'), recent, recent)
    const acted = await actOnTicketDirPurge(r, judged, look(), purgePacing())
    expect(acted.targets).toMatchObject([{ class: 'tmp', status: 'done', removedEntries: 3 }])
    expect(['tmp/out/fresh.bin', 'tmp/out/old.bin', 'tmp/dist/old.js', 'tmp/build/old.log', 'tmp/build', 'tmp/coverage/later.bin'].map(rel => there(path, rel)))
      .toEqual([true, false, true, false, false, true])
    // Only what changed lately: nothing to take.
    const id2 = newId(), path2 = join(root, id2)
    make(path2, { 'tmp/out/fresh.bin': 'fresh\n' })
    utimesSync(join(path2, 'tmp', 'out', 'fresh.bin'), recent, recent)
    const r2 = row(root, path2, 'root', id2)
    expect((await judgeTicketDirPurge(r2, keep(r2), look(), true)).targets).toMatchObject([{ class: 'tmp', status: 'kept', detail: 'nothing-to-remove' }])
  })

  it('leaves a directory whose ticket.json names another ticket or cannot be read, in any layout, and reads it again before removing', async () => {
    const root = dir('sa-purge-')
    const other = newId()
    const clone = newId(), clonePath = join(root, 'a2a-tickets', '2026-11', clone)
    make(clonePath, { 'tmp/scratch.log': 'scratch\n', 'ticket.json': JSON.stringify({ ticketId: other }) })
    git(clonePath, 'init', '-q')
    const wt = newId(), wtPath = join(root, 'repo', '.worktrees', wt)
    make(wtPath, { 'tmp/scratch.log': 'scratch\n', 'ticket.json': JSON.stringify({ ticketId: other }) })
    const linked = newId(), linkedPath = join(root, linked)
    make(root, { 'elsewhere.json': JSON.stringify({ ticketId: linked }) })
    make(linkedPath, { 'tmp/scratch.log': 'scratch\n', 'ticket.json': { link: join(root, 'elsewhere.json') } })
    for (const [path, layout, id] of [[clonePath, 'ticket-dir', clone], [wtPath, 'worktree', wt], [linkedPath, 'root', linked]] as const) {
      const r = row(root, path, layout, id)
      expect((await judgeTicketDirPurge(r, keep(r, 'clone'), look(), true)).reason, layout).toBe('ticket-json-foreign')
      expect(there(path, 'tmp/scratch.log')).toBe(true)
    }
    // This ticket's ticket.json, made another's after the judgement: read again through the directory held.
    const own = newId(), ownPath = join(root, 'a2a-tickets', '2026-11', own)
    make(ownPath, { 'tmp/scratch.log': 'scratch\n', 'node_modules/x.js': 'x\n', 'ticket.json': JSON.stringify({ ticketId: own }) })
    const r = row(root, ownPath, 'ticket-dir', own)
    const judged = await judgeTicketDirPurge(r, keep(r, 'noted'), look(), true)
    expect(planned(judged)).toHaveLength(2)
    writeFileSync(join(ownPath, 'ticket.json'), JSON.stringify({ ticketId: other }))
    const acted = await actOnTicketDirPurge(r, judged, look(), purgePacing())
    expect(acted.targets.map(t => [t.status, t.detail])).toEqual([['skipped', 'ticket-json-foreign'], ['skipped', 'ticket-json-foreign']])
    expect(there(ownPath, 'tmp/scratch.log') && there(ownPath, 'node_modules/x.js')).toBe(true)
  })

  it('judges each entry of tmp/ by its own lstat, whatever type the directory listing gives', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    make(root, { 'outside/keep.bin': 'outside\n' })
    make(path, { 'tmp/evidence': { link: join(root, 'outside') }, 'tmp/交付': { link: join(root, 'outside') }, 'tmp/reports/r.bin': 'report\n', 'tmp/old.log': 'old\n', 'tmp/sub/x.bin': 'x\n' })
    const r = row(root, path, 'root', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    // A listing with no types, as a file system that answers DT_UNKNOWN would give, were the types not looked up.
    const list = HeldDir.prototype.list
    const untyped = vi.spyOn(HeldDir.prototype, 'list').mockImplementation(function (this: HeldDir): Dirent[] {
      return list.call(this).map(entry => Object.assign(Object.create(entry) as Dirent, { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false }))
    })
    let acted: TicketDirPurgeRow
    try { acted = await actOnTicketDirPurge(r, judged, look(), purgePacing()) } finally { untyped.mockRestore() }
    expect(acted.targets).toMatchObject([{ class: 'tmp', status: 'done', removedEntries: 3 }])
    expect(['tmp/evidence', 'tmp/交付', 'tmp/reports/r.bin', 'tmp/old.log', 'tmp/sub'].map(rel => there(path, rel))).toEqual([true, true, true, false, false])
    expect(readFileSync(join(root, 'outside', 'keep.bin'), 'utf8')).toBe('outside\n')
  })

  it('leaves the middleware in tmp/ to its own rules', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    make(path, { 'tmp/node_modules/z.js': 'z\n', 'tmp/scratch.log': 'scratch\n' })
    utimesSync(join(path, 'tmp', 'node_modules'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    const r = row(root, path, 'root', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    expect(judged.targets.map(t => [t.class, t.status, t.detail])).toEqual([['middleware', 'kept', 'recent-write'], ['tmp', 'planned', '']])
    const acted = await actOnTicketDirPurge(r, judged, look(), purgePacing())
    expect(acted.targets.find(t => t.class === 'tmp')).toMatchObject({ status: 'done', removedEntries: 1 })
    expect([there(path, 'tmp/scratch.log'), there(path, 'tmp/node_modules/z.js')]).toEqual([false, true])
    // Unchanged a day and more, but kept by its own rule (git cannot say whether it tracks it): tmp/ leaves it too.
    const id2 = newId(), path2 = join(root, id2)
    make(path2, { 'README.md': 'readme\n', 'tmp/node_modules/z.js': 'z\n', 'tmp/scratch.log': 'scratch\n' })
    git(path2, 'init', '-q')
    git(path2, 'add', 'README.md')
    git(path2, 'commit', '-q', '-m', 'init')
    const r2 = row(root, path2, 'root', id2)
    const gitFails = look({ git: async (args, cwd) => { if (args.some(arg => arg.includes('node_modules'))) throw new Error('git'); return runGit(args, cwd) } })
    const judged2 = await judgeTicketDirPurge(r2, keep(r2), gitFails, true)
    expect(judged2.targets.map(t => [t.class, t.status, t.detail])).toEqual([['middleware', 'kept', 'git-error'], ['tmp', 'planned', '']])
    const acted2 = await actOnTicketDirPurge(r2, judged2, gitFails, purgePacing())
    expect(acted2.targets.find(t => t.class === 'tmp')).toMatchObject({ status: 'done', removedEntries: 1 })
    expect([there(path2, 'tmp/scratch.log'), there(path2, 'tmp/node_modules/z.js')]).toEqual([false, true])
  })

  it('lets the host\'s other work run while it removes', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    const files: Tree = {}
    for (let i = 0; i < 600; i += 1) files[`node_modules/f${String(i)}.js`] = 'x\n'
    make(path, { 'README.md': 'readme\n', '.gitignore': 'node_modules/\n', ...files })
    git(path, 'init', '-q')
    git(path, 'add', 'README.md', '.gitignore')
    git(path, 'commit', '-q', '-m', 'init')
    const r = row(root, path, 'root', id)
    const judged = await judgeTicketDirPurge(r, keep(r), look(), true)
    const pacing = purgePacing({ pause: async () => {} })
    // The last git call before the removal starts schedules a callback; it runs once the removal lets other work in.
    let seen: number | undefined
    const watch = async (args: readonly string[], cwd: string): Promise<string> => {
      const out = await runGit(args, cwd)
      setImmediate(() => { seen ??= 200_000 - pacing.left })
      return out
    }
    const acted = await actOnTicketDirPurge(r, judged, look({ git: watch }), pacing)
    expect(acted.targets).toMatchObject([{ class: 'middleware', status: 'done', removedEntries: 601 }])
    expect(seen).toBe(256)
  })

  it('judges a directory with nothing to remove again only a day later', async () => {
    const root = dir('sa-purge-')
    const bare = newId(), barePath = join(root, bare), full = newId(), fullPath = join(root, full)
    make(barePath, { 'notes.md': 'work\n', 'tmp/data.csv': 'a,b\n' })
    make(fullPath, { 'notes.md': 'work\n', 'node_modules/x.js': 'x\n' })
    const step = ticketDirPurger(() => 'report')
    const b = row(root, barePath, 'root', bare), f = row(root, fullPath, 'root', full)
    const reasons = async (now: number): Promise<string[]> => [
      (await step.judge(b, keep(b), look({ now }), false)).reason,
      (await step.judge(f, keep(f), look({ now }), false)).reason,
    ]
    expect(await step.judge(b, keep(b), look(), false)).toMatchObject({ reason: '', targets: [{ class: 'tmp', status: 'kept', detail: 'nothing-to-remove' }] })
    expect(await step.judge(f, keep(f), look(), false)).toMatchObject({ reason: '', targets: [{ class: 'middleware', status: 'planned' }] })
    // Nothing to remove: not walked again within the day. Something to remove: judged every pass.
    expect(await reasons(LATER + HOUR)).toEqual(['checked', ''])
    expect(await reasons(LATER + PURGE_RECHECK_MS - 1)).toEqual(['checked', ''])
    make(barePath, { 'tmp/scratch.log': 'scratch\n' })
    expect(await reasons(LATER + PURGE_RECHECK_MS)).toEqual(['', ''])
    expect(tallyPurge([{ ticketId: bare, path: barePath, reason: 'checked', targets: [] }]).kept).toEqual({})
  })

  it('counts what it frees, a file also linked from elsewhere left out', async () => {
    const root = dir('sa-purge-')
    const id = newId(), path = join(root, id)
    make(root, { 'store/big.bin': 'x'.repeat(1 << 20) })
    make(path, { 'node_modules/own.bin': 'y'.repeat(64 << 10) })
    linkSync(join(root, 'store', 'big.bin'), join(path, 'node_modules', 'linked.bin'))
    const r = row(root, path, 'root', id)
    const acted = await actOnTicketDirPurge(r, await judgeTicketDirPurge(r, keep(r), look(), true), look(), purgePacing())
    const target = acted.targets.find(t => t.class === 'middleware')
    expect(target).toMatchObject({ status: 'done', removedEntries: 3 })
    expect(target!.freedBytes).toBeGreaterThanOrEqual(64 << 10)
    expect(target!.freedBytes).toBeLessThan(1 << 20)
    expect(lstatSync(join(root, 'store', 'big.bin'))).toMatchObject({ nlink: 1, size: 1 << 20 })
  })
})

describe('the purge in the retirement pass', () => {
  /** Four directories: one in a2a-tickets whose end is noted this pass, one at the root the pass moves, an open one, and
   *  one at the root held by a process. */
  function setup(endedAt = ENDED): { root: string; ids: Record<'noted' | 'moved' | 'open' | 'held', string>; ledger: Map<string, TicketLedgerEntry> } {
    const root = dir('sa-purge-pass-')
    const ids = { noted: newId(), moved: newId(), open: newId(), held: newId() }
    ticketDir(root, ids.noted)
    for (const name of ['moved', 'open', 'held'] as const) make(join(root, ids[name]), { 'notes.md': 'work\n', 'node_modules/x.js': 'x\n', 'tmp/scratch.log': 'scratch\n' })
    const ledger = new Map<string, TicketLedgerEntry>(Object.entries(ids).map(([name, id]) => [id, name === 'open' ? { state: 'open', team: '' } : ended(endedAt)]))
    return { root, ids, ledger }
  }

  it('reports, then removes before the retirement acts, and leaves what the retirement moves to it', async () => {
    // On the clock: the files are three days old and the tickets ended two days ago, so what a pass writes is new.
    const endedAt = new Date(T0 - 2 * DAY).toISOString()
    const { root, ids, ledger } = setup(endedAt)
    age(root, new Date(T0 - 3 * DAY))
    let retire: 'off' | 'report' | 'act' = 'report', purge: 'off' | 'report' | 'act' = 'off'
    const lines: string[] = []
    const retirer = new TicketDirRetirer({
      mode: () => retire,
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date().toISOString(), limit: 5000 }).rows,
      seatCwds: () => [],
      processIds: async () => new Set([ids.held]),
      scheduledIds: async () => new Set(),
      log: line => lines.push(line),
      purge: ticketDirPurger(() => purge),
    })
    expect((await retirer.pass())?.purge).toBeUndefined()
    expect(retirer.state().purge).toMatchObject({ mode: 'off', purgedToday: 0, freedBytesToday: 0 })
    purge = 'report'
    const listed = await retirer.pass()
    // The retirement only lists, so the directory it would move is the purge's too.
    expect(listed?.purge?.counts).toMatchObject({ directories: 2, planned: 7, done: 0 })
    expect(listed?.purge?.counts.kept).toEqual({ 'in-use': 1 })
    expect(lines.at(-1)).toBe('superagent: ticket directories, purge (report): 7 to remove in 2 directories')
    expect(retirer.state().purge).toMatchObject({ mode: 'report', planned: 7, purgedToday: 0 })
    expect(there(join(root, ids.moved), 'node_modules')).toBe(true)
    retire = 'act'
    purge = 'act'
    const acted = await retirer.pass()
    const byId = Object.fromEntries((acted?.purge?.rows ?? []).map(r => [r.ticketId, r]))
    expect(byId[ids.moved]?.reason).toBe('retiring')
    expect(byId[ids.open]?.reason).toBe('open')
    expect(byId[ids.held]?.reason).toBe('in-use')
    expect(acted?.purge?.counts).toMatchObject({ directories: 1, done: 5, skipped: 0, failed: 0, removedEntries: REMOVED })
    // The purge went first, and the end was still noted in the same pass.
    const noted = join(root, 'a2a-tickets', '2026-11', ids.noted)
    for (const rel of GONE) expect(there(noted, rel), rel).toBe(false)
    expect(JSON.parse(readFileSync(join(noted, 'ticket.json'), 'utf8'))).toMatchObject({ ticketId: ids.noted, endedAt })
    // The moved directory went whole, middleware and all, for the next pass.
    expect(there(join(root, 'a2a-tickets', '2026-11', ids.moved), 'node_modules/x.js')).toBe(true)
    expect(there(join(root, ids.held), 'node_modules/x.js') && there(join(root, ids.open), 'tmp/scratch.log')).toBe(true)
    expect(acted?.counts).toMatchObject({ done: 2 })
    const state = retirer.state().purge
    expect(state).toMatchObject({ mode: 'act', planned: 0, purgedToday: 5 })
    expect(state?.freedBytesToday).toBeGreaterThan(0)
    expect(lines.at(-1)).toMatch(/^superagent: ticket directories, purge \(act\): 5 removed, 0 skipped, 0 failed; 19 entries, \d+ MiB freed$/)
    expect(lines.join('\n')).not.toContain(root)
  }, 60_000)

  // Each pass rediscovers the actual filesystem, as the host does. The clock is controlled
  // independently of real file creation, and only these test-owned files are ever touched.
  function recurring(root: string, ledger: Map<string, TicketLedgerEntry>, options: {
    now: () => number; retire?: 'report' | 'act'; purge?: 'report' | 'act'; budget?: number
  }) {
    return new TicketDirRetirer({
      mode: () => options.retire ?? 'act',
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date(options.now()).toISOString(), limit: 5000 }).rows,
      seatCwds: () => [], processIds: async () => new Set(), scheduledIds: async () => new Set(),
      now: options.now,
      purge: ticketDirPurger(() => options.purge ?? 'act', () => purgePacing({ left: options.budget ?? 200_000, pause: async () => {} })),
    })
  }

  it('honours the exact 24-hour grace boundary for both retirement and purge', async () => {
    const root = dir('sa-purge-boundary-')
    const id = newId(), path = join(root, id)
    make(path, { 'notes.md': 'keep', 'node_modules/pkg.js': 'rebuild' })
    const r = row(root, path, 'root', id, { endedAt: new Date(LATER - DAY).toISOString() })
    for (const delta of [-1, 0, 1]) {
      const l = look({ now: LATER + delta })
      const decision = await judgeTicketDir(r, l)
      const purge = await judgeTicketDirPurge(r, decision, l, false)
      if (delta < 0) {
        expect(decision).toMatchObject({ action: 'keep', reason: 'grace' })
        expect(purge).toMatchObject({ reason: 'grace', targets: [] })
      } else {
        expect(decision).toMatchObject({ action: 'move', reason: '' })
        expect(purge.targets).toMatchObject([{ class: 'middleware', status: 'planned' }])
      }
      expect(readFileSync(join(path, 'notes.md'), 'utf8')).toBe('keep')
      expect(there(path, 'node_modules/pkg.js')).toBe(true)
    }
  })

  it('honours the exact 24-hour quiet-write and empty-purge recheck boundaries', async () => {
    const root = dir('sa-purge-quiet-boundary-')
    const id = newId(), path = join(root, id)
    make(path, { 'notes.md': 'keep', 'node_modules/pkg.js': 'rebuild' })
    const mtime = Math.floor((LATER - DAY) / 1000) * 1000
    const boundary = mtime + DAY
    for (const rel of ['notes.md', 'node_modules/pkg.js', 'node_modules', '.']) {
      utimesSync(join(path, rel), new Date(mtime), new Date(mtime))
    }
    const r = row(root, path, 'root', id)
    for (const delta of [-1, 0, 1]) {
      const l = look({ now: boundary + delta })
      const decision = await judgeTicketDir(r, l)
      const purge = await judgeTicketDirPurge(r, decision, l, false)
      if (delta < 0) {
        expect(decision).toMatchObject({ action: 'keep', reason: 'recent-write' })
        expect(purge).toMatchObject({ reason: 'recent-write', targets: [] })
      } else {
        expect(decision).toMatchObject({ action: 'move', reason: '' })
        expect(purge.targets).toMatchObject([{ class: 'middleware', status: 'planned' }])
      }
    }

    // Empty-purge recheck cache (PURGE_RECHECK_MS = 24h): -1ms stays cached, 0ms and +1ms recheck.
    const cacheId = newId(), cachePath = join(root, 'a2a-tickets', '2026-11', cacheId)
    make(cachePath, { 'ticket.json': JSON.stringify({ ticketId: cacheId, endedAt: ENDED }), 'notes.md': 'keep' })
    const ledger = new Map([[cacheId, ended()]])
    let now = boundary
    const retirer = recurring(root, ledger, { now: () => now, retire: 'report', purge: 'report' })
    const initial = await retirer.pass()
    expect(initial?.purge?.rows.find(row => row.ticketId === cacheId)).toMatchObject({ reason: 'nothing-to-purge', targets: [] })
    // Drop a stale middleware folder while the directory is cached as nothing-to-purge.
    make(cachePath, { 'node_modules/stale.js': 'rebuild' })
    for (const rel of ['node_modules/stale.js', 'node_modules', '.']) {
      utimesSync(join(cachePath, rel), new Date(mtime), new Date(mtime))
    }
    now = boundary + DAY - 1
    expect((await retirer.pass())?.purge?.rows.find(row => row.ticketId === cacheId)).toMatchObject({ reason: 'checked', targets: [] })
    now = boundary + DAY
    expect((await retirer.pass())?.purge?.rows.find(row => row.ticketId === cacheId)?.targets).toMatchObject([{ class: 'middleware', status: 'planned' }])
  })

  it('repeats act passes without repeating retirement, and purges a moved directory on a later pass', async () => {
    const root = dir('sa-retire-repeat-')
    const ids = { move: newId(), empty: newId(), note: newId() }
    const moved = join(root, 'a2a-tickets', '2026-11', ids.move)
    const noted = join(root, 'a2a-tickets', '2026-11', ids.note)
    const oldMove = join(root, ids.move)
    const contents = { 'report.md': 'preserved report', 'node_modules/x.js': 'generated', 'tmp/scratch.log': 'scratch', 'tmp/data.csv': 'kept data' }
    make(oldMove, contents)
    make(noted, contents)
    mkdirSync(join(root, ids.empty))
    const ledger = new Map(Object.values(ids).map(id => [id, ended()]))
    let now = LATER
    const retirer = recurring(root, ledger, { now: () => now })
    const first = await retirer.pass()
    expect(first?.counts).toMatchObject({ done: 3, skipped: 0, failed: 0, byAction: { move: 1, 'delete-empty': 1, 'note-end': 1 } })
    expect(first?.purge?.counts).toMatchObject({ done: 2, skipped: 0, failed: 0 })
    expect(first?.purge?.rows.find(r => r.ticketId === ids.move)?.reason).toBe('retiring')
    expect(existsSync(oldMove)).toBe(false)
    expect(existsSync(join(root, ids.empty))).toBe(false)
    expect(there(moved, 'node_modules/x.js')).toBe(true)
    expect(there(noted, 'node_modules/x.js')).toBe(false)
    expect(there(noted, 'tmp/scratch.log')).toBe(false)
    const manifests = [moved, noted].map(p => readFileSync(join(p, 'ticket.json'), 'utf8'))
    const freed = first!.purge!.counts.freedBytes
    expect(freed).toBeGreaterThan(0)
    // Time passes after the move's metadata write. The moved tree now qualifies for its own purge.
    now += DAY + 1
    const second = await retirer.pass()
    expect(second?.counts).toMatchObject({ done: 0, skipped: 0, failed: 0 })
    expect(second?.purge?.counts).toMatchObject({ done: 2, skipped: 0, failed: 0 })
    for (const [index, p] of [moved, noted].entries()) {
      expect(there(p, 'node_modules')).toBe(false)
      expect(there(p, 'tmp/scratch.log')).toBe(false)
      expect(readFileSync(join(p, 'ticket.json'), 'utf8')).toBe(manifests[index])
      expect(readFileSync(join(p, 'report.md'), 'utf8')).toBe(contents['report.md'])
      expect(readFileSync(join(p, 'tmp/data.csv'), 'utf8')).toBe(contents['tmp/data.csv'])
    }
    const daily = retirer.state()
    expect(daily).toMatchObject({ retiredToday: 0, purge: { purgedToday: 2, freedBytesToday: second!.purge!.counts.freedBytes } })
    const third = await retirer.pass()
    expect(third?.counts).toMatchObject({ done: 0, planned: 0, failed: 0 })
    expect(third?.purge?.counts).toMatchObject({ done: 0, planned: 0, freedBytes: 0, removedEntries: 0 })
    expect(retirer.state()).toEqual(daily)
  })

  it('finishes a budget-limited purge in the next eligible pass without recounting removed targets', async () => {
    const root = dir('sa-purge-budget-repeat-')
    const id = newId(), path = join(root, 'a2a-tickets', '2026-11', id)
    make(path, { 'ticket.json': JSON.stringify({ ticketId: id, endedAt: ENDED }), 'node_modules/x.js': 'one', 'tmp/scratch.log': 'two', 'tmp/report.md': 'keep' })
    const clock = new Date(LATER)
    clock.setUTCHours(12, 0, 0, 0)
    let now = clock.getTime()
    const options = { now: () => now, budget: 1 }
    const retirer = recurring(root, new Map([[id, ended()]]), options)
    const first = await retirer.pass()
    expect(first?.purge?.counts).toMatchObject({ done: 1, skipped: 1, removedEntries: 2 })
    expect(first?.purge?.rows[0]?.targets.find(t => t.class === 'tmp')).toMatchObject({ status: 'skipped', detail: 'budget' })
    expect(there(path, 'node_modules')).toBe(false)
    expect(there(path, 'tmp/scratch.log')).toBe(true)
    now += HOUR
    const second = await retirer.pass()
    expect(second?.purge?.counts).toMatchObject({ done: 1, skipped: 0, removedEntries: 1 })
    expect(there(path, 'tmp/scratch.log')).toBe(false)
    expect(readFileSync(join(path, 'tmp/report.md'), 'utf8')).toBe('keep')
    const sum = first!.purge!.counts.freedBytes + second!.purge!.counts.freedBytes
    expect(retirer.state().purge).toMatchObject({ purgedToday: 2, freedBytesToday: sum })
    expect((await retirer.pass())?.purge?.counts).toMatchObject({ done: 0, removedEntries: 0, freedBytes: 0 })
  })

  it.each([['report', 'act'], ['act', 'report']] as const)('keeps retire=%s and purge=%s independent', async (retire, purge) => {
    const root = dir('sa-purge-mixed-')
    const id = newId(), notedId = newId()
    const path = join(root, id), noted = join(root, 'a2a-tickets', '2026-11', notedId)
    const contents = { 'notes.md': 'kept', 'node_modules/x.js': 'generated', 'tmp/scratch.log': 'scratch' }
    make(path, contents)
    make(noted, contents)
    const ledger = new Map([[id, ended()], [notedId, ended()]])
    const retirer = recurring(root, ledger, { now: () => LATER, retire, purge })
    const report = await retirer.pass()
    expect(report?.mode).toBe(retire)
    expect(report?.purge?.mode).toBe(purge)
    if (retire === 'report') {
      expect(report?.counts).toMatchObject({ planned: 2, done: 0 })
      expect(report?.purge?.counts).toMatchObject({ planned: 0, done: 4 })
      expect(existsSync(path)).toBe(true)
      expect(there(noted, 'ticket.json')).toBe(false)
      for (const p of [path, noted]) {
        expect(there(p, 'node_modules')).toBe(false)
        expect(there(p, 'tmp/scratch.log')).toBe(false)
      }
    } else {
      expect(report?.counts).toMatchObject({ planned: 0, done: 2 })
      expect(report?.purge?.counts).toMatchObject({ planned: 2, done: 0, freedBytes: 0 })
      expect(existsSync(path)).toBe(false)
      expect(there(noted, 'ticket.json')).toBe(true)
      for (const p of [join(root, 'a2a-tickets', '2026-11', id), noted]) {
        expect(there(p, 'node_modules/x.js')).toBe(true)
        expect(there(p, 'tmp/scratch.log')).toBe(true)
      }
    }
  })

  it('updates the most recent report and counts actual actions once per UTC day', async () => {
    const root = dir('sa-purge-daily-')
    const ledger = new Map<string, TicketLedgerEntry>()
    const add = () => {
      const id = newId(), path = join(root, 'a2a-tickets', '2026-11', id)
      make(path, { 'notes.md': 'keep', 'node_modules/x.js': 'generated' })
      ledger.set(id, ended())
      return id
    }
    const clock = new Date(LATER)
    clock.setUTCHours(12, 0, 0, 0)
    let now = clock.getTime()
    const firstId = add()
    const retirer = recurring(root, ledger, { now: () => now })
    const first = await retirer.pass()
    expect(first?.counts.done).toBe(1)
    expect(first?.purge?.counts.done).toBe(1)
    expect(retirer.report()).toBe(first)
    const firstBytes = first!.purge!.counts.freedBytes
    expect(firstBytes).toBeGreaterThan(0)
    now += HOUR
    const secondId = add()
    const second = await retirer.pass()
    expect(second?.counts.done).toBe(1)
    expect(second?.purge?.counts.done).toBe(1)
    expect(second?.rows.find(r => r.ticketId === firstId)).toMatchObject({ status: 'kept', reason: 'noted' })
    expect(second?.rows.find(r => r.ticketId === secondId)).toMatchObject({ status: 'done', action: 'note-end' })
    expect(retirer.report()).toBe(second)
    expect(retirer.state()).toMatchObject({ lastPassAt: new Date(now).toISOString(), retiredToday: 2, purge: { purgedToday: 2, freedBytesToday: firstBytes + second!.purge!.counts.freedBytes } })
    now += DAY
    expect(retirer.state()).toMatchObject({ retiredToday: 0, purge: { purgedToday: 0, freedBytesToday: 0 } })
    const nextId = add()
    const third = await retirer.pass()
    expect(third?.counts.done).toBe(1)
    expect(third?.purge?.counts.done).toBe(1)
    expect(third?.rows.find(r => r.ticketId === nextId)).toMatchObject({ status: 'done', action: 'note-end' })
    expect(retirer.report()).toBe(third)
    expect(retirer.state()).toMatchObject({ lastPassAt: new Date(now).toISOString(), retiredToday: 1, purge: { purgedToday: 1, freedBytesToday: third!.purge!.counts.freedBytes } })
  })

  it('only reports where the host cannot hold a directory open (Windows), and needs the retirement pass', async () => {
    const { root, ids, ledger } = setup()
    const lines: string[] = []
    const deps = {
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date().toISOString(), limit: 5000 }).rows,
      seatCwds: () => [], processIds: async () => new Set<string>(), scheduledIds: async () => new Set<string>(), now: () => LATER, log: (line: string) => lines.push(line),
      purge: ticketDirPurger(() => 'act'),
    }
    expect(await new TicketDirRetirer({ ...deps, mode: () => 'off' }).pass()).toBeUndefined()
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    let report
    try { report = await new TicketDirRetirer({ ...deps, mode: () => 'act' }).pass() } finally { Object.defineProperty(process, 'platform', { value: platform }) }
    expect(report?.purge).toMatchObject({ mode: 'report', counts: { done: 0, planned: 9 } })
    expect(lines.at(-1)).toBe('superagent: ticket directories, purge (report: this host cannot hold directories open): 9 to remove in 3 directories')
    expect(there(join(root, ids.moved), 'node_modules/x.js') && there(join(root, 'a2a-tickets', '2026-11', ids.noted), 'tmp/scratch.log')).toBe(true)
  }, 60_000)
})
