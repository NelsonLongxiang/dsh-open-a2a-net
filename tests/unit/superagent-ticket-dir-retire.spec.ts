// @vitest-environment node
/**
 * #1420 slice 2b (docs/design/superagent-ticket-dirs.md): a ticket's work directory is retired 24 hours after its ticket
 * ended. A clean, pushed worktree is removed, an empty directory deleted, content outside a2a-tickets moved into it, and
 * the end written into ticket.json; whatever is still in use, or would lose something, stays. Real directories and git.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { makeTicketDir } from '../../src/superagent/host/executor.ts'
import { ticketDirPurger } from '../../src/superagent/host/ticket-dir-purge.ts'
import { actOnTicketDir, judgeTicketDir, procTicketIds, runGit, scheduleTicketIds, TicketDirRetirer, ticketIdsIn, type TicketDirLook } from '../../src/superagent/host/ticket-dir-retire.ts'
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
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
/** Whether this git writes a worktree's links as relative paths under worktree.useRelativePaths: 2.48 on. Before that
 *  it ignores the setting and writes absolute ones, which the other tests here already cover. */
const relativeWorktrees = (version: string): boolean => { const m = /(\d+)\.(\d+)/.exec(version); return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 48)) }
const gitVersion = execFileSync('git', ['--version'], { encoding: 'utf8' })
const look = (over: Partial<TicketDirLook> = {}): TicketDirLook => ({ now: LATER, processIds: new Set(), scheduledIds: new Set(), seatCwds: [], git: runGit, ...over })
const row = (root: string, path: string, layout: TicketDirLayout, ticketId: string, over: Partial<TicketDirRow> = {}): TicketDirRow =>
  ({ ticketId, path, root, layout, state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done', ...over })

/** A root holding `repo`, a clone of a bare remote with one pushed commit on main. */
function workspace(): { root: string; repo: string } {
  const root = dir('sa-retire-')
  git(root, 'init', '-q', '--bare', join(root, 'remote.git'))
  const repo = join(root, 'repo')
  git(root, 'init', '-q', repo)
  git(repo, 'checkout', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'readme\n')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\nsecret.txt\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'))
  git(repo, 'push', '-q', 'origin', 'main')
  return { root, repo }
}
/** A worktree of `repo` at `.worktrees/<id>`: on a new branch from main, or detached at `at`. */
function worktree(repo: string, id: string, at: { branch: string } | { detach: string }): string {
  const path = join(repo, '.worktrees', id)
  if ('branch' in at) git(repo, 'worktree', 'add', '-q', '-b', at.branch, path, 'main')
  else git(repo, 'worktree', 'add', '-q', '--detach', path, at.detach)
  return path
}
const commit = (wt: string, file: string): void => { writeFileSync(join(wt, file), `${file}\n`); git(wt, 'add', file); git(wt, 'commit', '-q', '-m', file) }
const branchExists = (repo: string, branch: string): boolean => git(repo, 'branch', '--list', branch) !== ''
const plain = (root: string, id: string, files: Record<string, string> = { 'notes.md': 'work\n' }): string => {
  const path = join(root, id)
  mkdirSync(path)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text)
  return path
}

describe('retiring a ticket\'s work directory', () => {
  it('leaves what is not its to retire: an open or unknown ticket, one ended within 24 hours, one with no end time', async () => {
    const { root } = workspace()
    const id = newId(), path = plain(root, id)
    expect((await judgeTicketDir(row(root, path, 'root', id, { state: 'open', endedAt: undefined }), look())).reason).toBe('open')
    expect((await judgeTicketDir(row(root, path, 'root', id, { state: 'unknown', endedAt: undefined }), look())).reason).toBe('unknown')
    expect((await judgeTicketDir(row(root, path, 'root', id, { endedAt: new Date(LATER - 23 * HOUR).toISOString() }), look())).reason).toBe('grace')
    expect((await judgeTicketDir(row(root, path, 'root', id, { endedAt: undefined }), look())).reason).toBe('end-unknown')
    expect((await judgeTicketDir(row(root, path, 'root', id, { endedAt: new Date(LATER - 25 * HOUR).toISOString() }), look())).action).toBe('move')
  })

  it('removes a clean worktree whose commits are on the remote, with its entry in the repository; its branch stays', async () => {
    const { root, repo } = workspace()
    const merged = newId(), side = newId(), detached = newId()
    const a = worktree(repo, merged, { branch: `b-${merged}` })
    mkdirSync(join(a, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(a, 'node_modules', 'pkg', 'index.js'), '// rebuilt from the lockfile\n')
    // As pnpm links a package to its store: the link goes, the store stays.
    const store = dir('sa-retire-store-')
    writeFileSync(join(store, 'index.js'), '// in the store\n')
    symlinkSync(store, join(a, 'node_modules', 'linked'))
    const b = worktree(repo, side, { branch: `b-${side}` })
    commit(b, 'side.md')
    git(b, 'push', '-q', 'origin', `b-${side}`)
    const c = worktree(repo, detached, { detach: 'main' })
    for (const [id, path] of [[merged, a], [side, b], [detached, c]] as const) {
      const r = row(root, path, 'worktree', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision, id).toMatchObject({ action: 'remove-worktree', reason: '' })
      expect((await actOnTicketDir(decision, r, look())).status).toBe('done')
      expect(existsSync(path)).toBe(false)
    }
    expect(readdirSync(store)).toEqual(['index.js'])
    expect(branchExists(repo, `b-${merged}`)).toBe(true)
    expect(branchExists(repo, `b-${side}`)).toBe(true)
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1) // only the main worktree is left
    expect(git(repo, 'worktree', 'prune', '--dry-run', '-v')).toBe('') // and no entry is left behind for prune
    expect(git(repo, 'fsck', '--no-progress')).toBe('')
  }, 60_000)

  it('keeps a worktree with changes, unpushed commits, a detached head outside the default branch, or ignored files nothing rebuilds', async () => {
    const { root, repo } = workspace()
    const dirty = newId(), unpushed = newId(), outside = newId(), ignored = newId()
    writeFileSync(join(worktree(repo, dirty, { branch: `b-${dirty}` }), 'draft.md'), 'not added\n')
    commit(worktree(repo, unpushed, { branch: `b-${unpushed}` }), 'local.md')
    git(repo, 'checkout', '-q', '-b', 'side')
    commit(repo, 'side.md')
    git(repo, 'push', '-q', 'origin', 'side')
    git(repo, 'checkout', '-q', 'main')
    worktree(repo, outside, { detach: 'side' })
    writeFileSync(join(worktree(repo, ignored, { branch: `b-${ignored}` }), 'secret.txt'), 'kept only here\n')
    const reasons = await Promise.all([dirty, unpushed, outside, ignored].map(async id => (await judgeTicketDir(row(root, join(repo, '.worktrees', id), 'worktree', id), look())).reason))
    expect(reasons).toEqual(['dirty', 'unpushed', 'detached-unmerged', 'ignored-content'])
  }, 60_000)

  it('reads which git versions write relative worktree links', () => {
    expect(['git version 2.43.0', 'git version 2.47.1.windows.1', 'git version 2.48.0', 'git version 2.54.0 (Apple Git-157)', 'git version 3.0.0'].map(relativeWorktrees)).toEqual([false, false, true, true, true])
  })

  it.skipIf(!relativeWorktrees(gitVersion))('removes a worktree git linked by relative paths, with its entry', async () => {
    const { root, repo } = workspace()
    const id = newId(), path = join(repo, '.worktrees', id)
    git(repo, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', '-b', `b-${id}`, path, 'main')
    expect(readFileSync(join(path, '.git'), 'utf8')).toMatch(/^gitdir: \.\.\//) // relative, as git writes it under that setting
    const r = row(root, path, 'worktree', id)
    const decision = await judgeTicketDir(r, look())
    expect(decision).toMatchObject({ action: 'remove-worktree', reason: '' })
    expect(await actOnTicketDir(decision, r, look())).toMatchObject({ status: 'done', detail: '' })
    expect(existsSync(path)).toBe(false)
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1)
    expect(git(repo, 'worktree', 'prune', '--dry-run', '-v')).toBe('')
  }, 60_000)

  it('retires a worktree with relative registration paths even when git cannot create them natively', async () => {
    const { root, repo } = workspace()
    const id = newId(), path = worktree(repo, id, { branch: 'b-' + id })
    const entry = join(repo, '.git', 'worktrees', id)
    // Start with a real worktree, then express both registration paths relative to their owners.
    writeFileSync(join(path, '.git'), 'gitdir: ' + relative(path, entry) + '\n')
    writeFileSync(join(entry, 'gitdir'), relative(entry, join(path, '.git')) + '\n')
    const head = git(path, 'rev-parse', 'HEAD')
    expect(git(path, 'status', '--porcelain')).toBe('')
    const r = row(root, path, 'worktree', id)
    const decision = await judgeTicketDir(r, look())
    expect(decision).toMatchObject({ action: 'remove-worktree', head })
    expect(await actOnTicketDir(decision, r, look())).toMatchObject({ status: 'done', detail: '' })
    expect(existsSync(path)).toBe(false)
    expect(existsSync(entry)).toBe(false)
    expect(git(repo, 'rev-parse', 'b-' + id)).toBe(head)
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1)
    expect(git(repo, 'worktree', 'prune', '--dry-run', '-v')).toBe('')
  }, 60_000)

  it('keeps a copy of a worktree: its entry in the repository names the original, which stays whole', async () => {
    const { root, repo } = workspace()
    const id = newId(), copy = newId()
    const original = worktree(repo, id, { branch: `b-${id}` })
    execFileSync('cp', ['-R', original, join(repo, '.worktrees', copy)])
    expect((await judgeTicketDir(row(root, join(repo, '.worktrees', copy), 'worktree', copy), look())).reason).toBe('repository-elsewhere')
    expect(git(original, 'status', '--porcelain')).toBe('')
  }, 60_000)

  it('acts on what it finds when it comes to act: a lock taken, an entry naming another, a ticket.json made a link since the judge', async () => {
    const { root, repo } = workspace()
    for (const change of ['locked', 'renamed'] as const) {
      const id = newId(), path = worktree(repo, id, { branch: `b-${id}` }), r = row(root, path, 'worktree', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, change).toBe('remove-worktree')
      if (change === 'locked') git(repo, 'worktree', 'lock', path)
      else writeFileSync(join(repo, '.git', 'worktrees', id, 'gitdir'), `${join(root, 'elsewhere', '.git')}\n`)
      expect(await actOnTicketDir(decision, r, look()), change).toMatchObject({ status: 'skipped', detail: change === 'locked' ? 'locked' : 'repository-elsewhere' })
      expect(existsSync(join(path, 'README.md')), change).toBe(true)
    }
    const id = newId(), path = join(root, 'a2a-tickets', '2026-11', id)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'ticket.json'), JSON.stringify({ ticketId: id }))
    writeFileSync(join(path, 'notes.md'), 'work\n')
    const r = row(root, path, 'ticket-dir', id)
    const decision = await judgeTicketDir(r, look())
    expect(decision.action).toBe('note-end')
    const other = join(dir('sa-retire-out-'), 'ticket.json')
    writeFileSync(other, JSON.stringify({ ticketId: id, endedAt: ENDED }))
    rmSync(join(path, 'ticket.json'))
    symlinkSync(other, join(path, 'ticket.json'))
    expect(await actOnTicketDir(decision, r, look())).toMatchObject({ status: 'skipped', detail: 'ticket-json-foreign' }) // read through the link: never
  }, 60_000)

  it('keeps a worktree whose repository lies outside the root, and a locked one', async () => {
    const { root, repo } = workspace()
    const elsewhere = newId(), locked = newId()
    const other = dir('sa-retire-root-')
    const away = join(other, '.worktrees', elsewhere)
    git(repo, 'worktree', 'add', '-q', '-b', `b-${elsewhere}`, away, 'main')
    worktree(repo, locked, { branch: `b-${locked}` })
    git(repo, 'worktree', 'lock', join(repo, '.worktrees', locked))
    expect((await judgeTicketDir(row(other, away, 'worktree', elsewhere), look())).reason).toBe('repository-elsewhere')
    expect((await judgeTicketDir(row(root, join(repo, '.worktrees', locked), 'worktree', locked), look())).reason).toBe('locked')
  }, 60_000)

  it('moves a plain directory with content into a2a-tickets/<created month>/<id> and writes its end there', async () => {
    const { root, repo } = workspace()
    const id = newId(), residue = newId()
    const path = plain(root, id)
    const stray = join(repo, '.worktrees', residue)
    mkdirSync(stray, { recursive: true })
    writeFileSync(join(stray, 'out.log'), 'left behind\n')
    for (const [ticketId, from, layout] of [[id, path, 'root'], [residue, stray, 'worktree']] as const) {
      const r = row(root, from, layout, ticketId)
      const decision = await judgeTicketDir(r, look())
      const target = join(root, 'a2a-tickets', '2026-11', ticketId)
      expect(decision).toMatchObject({ action: 'move', target })
      expect((await actOnTicketDir(decision, r, look())).status).toBe('done')
      expect(existsSync(from)).toBe(false)
      expect(JSON.parse(readFileSync(join(target, 'ticket.json'), 'utf8'))).toMatchObject({ ticketId, team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done', movedFrom: from })
    }
    expect(readFileSync(join(root, 'a2a-tickets', '2026-11', id, 'notes.md'), 'utf8')).toBe('work\n')
  }, 60_000)

  it('deletes an empty directory', async () => {
    const { root } = workspace()
    const id = newId(), path = plain(root, id, {})
    const r = row(root, path, 'root', id)
    const decision = await judgeTicketDir(r, look())
    expect(decision.action).toBe('delete-empty')
    expect((await actOnTicketDir(decision, r, look())).status).toBe('done')
    expect(existsSync(path)).toBe(false)
  })

  it('writes the end into a ticket directory\'s ticket.json and leaves the directory where it is', async () => {
    const { root } = workspace()
    const made = newId(), bare = newId(), foreign = newId()
    const a = makeTicketDir(root, { id: made, createdAt: CREATED }, 'session-a', 'ops') as string
    writeFileSync(join(a, 'report.md'), 'work\n')
    const b = join(root, 'a2a-tickets', '2026-11', bare)
    mkdirSync(b, { recursive: true })
    writeFileSync(join(b, 'report.md'), 'work\n')
    const c = join(root, 'a2a-tickets', '2026-11', foreign)
    mkdirSync(c, { recursive: true })
    writeFileSync(join(c, 'ticket.json'), JSON.stringify({ ticketId: newId() }))
    for (const [id, path] of [[made, a], [bare, b]] as const) {
      const r = row(root, path, 'ticket-dir', id, { team: 'ops' })
      const decision = await judgeTicketDir(r, look({ processIds: new Set([id]) }))
      expect(decision.action).toBe('note-end')
      expect((await actOnTicketDir(decision, r, look())).status).toBe('done')
      expect(readFileSync(join(path, 'report.md'), 'utf8')).toBe('work\n')
      expect((await judgeTicketDir(r, look())).reason).toBe('noted')
    }
    expect(JSON.parse(readFileSync(join(a, 'ticket.json'), 'utf8'))).toEqual({ ticketId: made, team: 'ops', member: 'session-a', createdAt: CREATED, writtenBy: 'superagent host (#1420)', endedAt: ENDED, outcome: 'done' })
    expect(JSON.parse(readFileSync(join(b, 'ticket.json'), 'utf8'))).toMatchObject({ ticketId: bare, team: 'ops', endedAt: ENDED, outcome: 'done' })
    expect(readdirSync(a).sort()).toEqual(['report.md', 'ticket.json'])
    expect((await judgeTicketDir(row(root, c, 'ticket-dir', foreign), look())).reason).toBe('ticket-json-foreign')
  })

  it('keeps what is still in use: named by a schedule or a process, a seat working in it, or changed within 24 hours', async () => {
    const { root } = workspace()
    const id = newId(), path = plain(root, id)
    mkdirSync(join(path, 'sub'))
    const r = row(root, path, 'root', id)
    expect((await judgeTicketDir(r, look({ scheduledIds: new Set([id]) }))).reason).toBe('referenced')
    expect((await judgeTicketDir(r, look({ seatCwds: [join(path, 'sub')] }))).reason).toBe('seat-cwd')
    expect((await judgeTicketDir(r, look({ processIds: new Set([id]) }))).reason).toBe('in-use')
    utimesSync(join(path, 'sub'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    expect((await judgeTicketDir(r, look())).reason).toBe('recent-write')
  })

  it('removes and moves nothing where it cannot see processes or read the schedules, and still writes the end', async () => {
    const { root, repo } = workspace()
    const full = newId(), empty = newId(), wt = newId(), noted = newId()
    plain(root, full)
    plain(root, empty, {})
    worktree(repo, wt, { branch: `b-${wt}` })
    const ticket = makeTicketDir(root, { id: noted, createdAt: CREATED }, 'session-a') as string
    writeFileSync(join(ticket, 'report.md'), 'work\n')
    const rows = [row(root, join(root, full), 'root', full), row(root, join(root, empty), 'root', empty), row(root, join(repo, '.worktrees', wt), 'worktree', wt), row(root, ticket, 'ticket-dir', noted)]
    for (const [over, reason] of [[{ processIds: undefined }, 'process-scan-unavailable'], [{ scheduledIds: undefined }, 'schedules-unreadable']] as const) {
      const decisions = await Promise.all(rows.map(r => judgeTicketDir(r, look(over))))
      expect(decisions.map(d => d.action === 'keep' ? d.reason : d.action)).toEqual([reason, reason, reason, 'note-end'])
    }
  }, 60_000)

  it('keeps a directory a move would break: an absolute link into itself, a worktree inside it, or a clone', async () => {
    const { root, repo } = workspace()
    const linked = newId(), nested = newId(), clone = newId()
    const a = plain(root, linked)
    symlinkSync(join(a, 'notes.md'), join(a, 'latest'))
    const b = plain(root, nested)
    git(repo, 'worktree', 'add', '-q', '--detach', join(b, 'checkout'), 'main')
    git(root, 'clone', '-q', join(root, 'remote.git'), join(root, clone))
    expect((await judgeTicketDir(row(root, a, 'root', linked), look())).reason).toBe('self-links')
    expect((await judgeTicketDir(row(root, b, 'root', nested), look())).reason).toBe('nested-worktree')
    expect((await judgeTicketDir(row(root, join(root, clone), 'root', clone), look())).reason).toBe('clone')
  }, 60_000)

  it('acts only through the canonical path: a directory or a target folder swapped for a link is skipped', async () => {
    const { root } = workspace()
    const outside = dir('sa-retire-out-')
    const id = newId(), path = plain(root, id)
    const r = row(root, path, 'root', id)
    const decision = await judgeTicketDir(r, look())
    renameSync(path, join(outside, 'moved-away'))
    symlinkSync(join(outside, 'moved-away'), path)
    expect(await actOnTicketDir(decision, r, look())).toMatchObject({ status: 'skipped', detail: 'not-canonical' })
    expect(readdirSync(join(outside, 'moved-away'))).toEqual(['notes.md'])
    const other = newId(), second = plain(root, other)
    const r2 = row(root, second, 'root', other)
    const move = await judgeTicketDir(r2, look())
    symlinkSync(outside, join(root, 'a2a-tickets'))
    expect(await actOnTicketDir(move, r2, look())).toMatchObject({ status: 'skipped', detail: 'target folder is a link or a file' })
    expect(existsSync(second)).toBe(true)
    expect(readdirSync(outside)).toEqual(['moved-away'])
  })

  it('checks again when it comes to act: a write since the judge, or a worktree changed since, is skipped', async () => {
    const { root, repo } = workspace()
    const id = newId(), path = plain(root, id)
    const r = row(root, path, 'root', id)
    const move = await judgeTicketDir(r, look())
    writeFileSync(join(path, 'late.md'), 'written after the judge\n')
    utimesSync(join(path, 'late.md'), new Date(LATER - HOUR), new Date(LATER - HOUR))
    expect(await actOnTicketDir(move, r, look())).toMatchObject({ status: 'skipped', detail: 'recent-write' })
    const wt = newId(), wtPath = worktree(repo, wt, { branch: `b-${wt}` })
    const w = row(root, wtPath, 'worktree', wt)
    const remove = await judgeTicketDir(w, look())
    expect(remove.action).toBe('remove-worktree')
    commit(wtPath, 'more.md')
    git(wtPath, 'push', '-q', 'origin', `b-${wt}`)
    expect(await actOnTicketDir(remove, w, look())).toMatchObject({ status: 'skipped', detail: 'changed since judged' })
    expect(await actOnTicketDir(remove, w, look({ processIds: new Set([wt]) }))).toMatchObject({ status: 'skipped', detail: 'in-use' })
    expect(existsSync(wtPath)).toBe(true)
  }, 60_000)

  it('a report pass changes nothing, an act pass retires, and the state counts directories, retired today and blocked', async () => {
    const { root, repo } = workspace()
    const ids = { move: newId(), empty: newId(), wt: newId(), dirty: newId(), open: newId() }
    plain(root, ids.move)
    plain(root, ids.empty, {})
    worktree(repo, ids.wt, { branch: `b-${ids.wt}` })
    writeFileSync(join(worktree(repo, ids.dirty, { branch: `b-${ids.dirty}` }), 'draft.md'), 'not added\n')
    plain(root, ids.open)
    const ledger = new Map<string, TicketLedgerEntry>(Object.entries(ids).map(([name, id]) => [id, name === 'open' ? { state: 'open', team: '' } : { state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done' }]))
    let mode: 'off' | 'report' | 'act' = 'off'
    const lines: string[] = []
    const retirer = new TicketDirRetirer({
      mode: () => mode,
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date().toISOString(), limit: 5000 }).rows,
      seatCwds: () => [],
      processIds: async () => new Set(),
      scheduledIds: async () => new Set(),
      now: () => LATER,
      log: line => lines.push(line),
    })
    expect(await retirer.pass()).toBeUndefined()
    mode = 'report'
    const report = await retirer.pass()
    expect(report?.counts).toMatchObject({ total: 5, planned: 3, done: 0, blocked: 1, byAction: { 'delete-empty': 1, move: 1, 'remove-worktree': 1 }, kept: { dirty: 1, open: 1 } })
    expect(existsSync(join(root, ids.move)) && existsSync(join(root, ids.empty)) && existsSync(join(repo, '.worktrees', ids.wt))).toBe(true)
    expect(retirer.state()).toMatchObject({ mode: 'report', directories: 5, blocked: 1, retiredToday: 0 })
    mode = 'act'
    const acted = await retirer.pass()
    expect(acted?.counts).toMatchObject({ total: 5, done: 3, skipped: 0, failed: 0, blocked: 1 })
    expect(existsSync(join(root, ids.move)) || existsSync(join(root, ids.empty)) || existsSync(join(repo, '.worktrees', ids.wt))).toBe(false)
    expect(existsSync(join(root, 'a2a-tickets', '2026-11', ids.move, 'notes.md'))).toBe(true)
    expect(retirer.state()).toMatchObject({ mode: 'act', retiredToday: 3, blocked: 1 })
    expect(lines.at(-1)).toBe('superagent: ticket directories (act): 5 listed, 3 retired, 0 skipped, 0 failed, 1 blocked')
    expect(lines.join('\n')).not.toContain(root)
  }, 60_000)

  it('shares an in-flight pass and starts a fresh pass after it settles', async () => {
    const { root } = workspace()
    const id = newId(), path = plain(root, id, {})
    const ledger = new Map<string, TicketLedgerEntry>([[id, { state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done' }]])
    const gate = Promise.withResolvers<ReadonlySet<string>>()
    let scans = 0, reads = 0
    const retirer = new TicketDirRetirer({
      mode: () => 'act',
      rows: () => { reads += 1; return ticketDirsView({ roots: [root], ledger, now: new Date(LATER).toISOString(), limit: 5000 }).rows },
      seatCwds: () => [],
      processIds: async () => { scans += 1; return scans === 1 ? gate.promise : new Set() },
      scheduledIds: async () => new Set(), now: () => LATER,
    })
    const first = retirer.pass()
    const overlap = retirer.pass()
    expect(overlap).toBe(first)
    expect(reads).toBe(1)
    expect(existsSync(path)).toBe(true)
    expect(retirer.report()).toBeUndefined()
    gate.resolve(new Set())
    const report = await first
    expect(await overlap).toBe(report)
    expect(report?.counts).toMatchObject({ done: 1, failed: 0 })
    expect(existsSync(path)).toBe(false)
    expect(retirer.state().retiredToday).toBe(1)
    const next = await retirer.pass()
    expect(reads).toBe(2)
    expect(next?.counts).toMatchObject({ total: 0, done: 0 })
    expect(retirer.report()).toBe(next)
    expect(retirer.state().retiredToday).toBe(1)
  })

  it('repeats a same-day act pass across move, delete-empty, note-end, remove-worktree, blocked worktree, and purge without double-counting', async () => {
    const { root, repo } = workspace()
    const ids = { move: newId(), empty: newId(), note: newId(), wt: newId(), dirty: newId() }
    plain(root, ids.move)
    plain(root, ids.empty, {})
    const noted = join(root, 'a2a-tickets', '2026-11', ids.note)
    mkdirSync(join(noted, 'node_modules'), { recursive: true })
    writeFileSync(join(noted, 'notes.md'), 'keep noted\n')
    writeFileSync(join(noted, 'node_modules', 'pkg.js'), 'generated\n')
    const wtPath = worktree(repo, ids.wt, { branch: `b-${ids.wt}` })
    const wtHead = git(wtPath, 'rev-parse', 'HEAD')
    const dirtyPath = worktree(repo, ids.dirty, { branch: `b-${ids.dirty}` })
    writeFileSync(join(dirtyPath, 'draft.md'), 'uncommitted\n')
    const ledger = new Map<string, TicketLedgerEntry>(
      Object.values(ids).map(id => [id, { state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done' }]),
    )
    const clock = new Date(LATER)
    clock.setUTCHours(12, 0, 0, 0)
    let now = clock.getTime()
    const retirer = new TicketDirRetirer({
      mode: () => 'act',
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date(now).toISOString(), limit: 5000 }).rows,
      seatCwds: () => [], processIds: async () => new Set(), scheduledIds: async () => new Set(),
      now: () => now,
      purge: ticketDirPurger(() => 'act'),
    })
    const first = await retirer.pass()
    expect(first?.counts).toMatchObject({
      total: 5, done: 4, skipped: 0, failed: 0, blocked: 1,
      byAction: { 'delete-empty': 1, move: 1, 'note-end': 1, 'remove-worktree': 1 },
      kept: { dirty: 1 },
    })
    expect(first?.purge?.counts).toMatchObject({ done: 1, skipped: 0, failed: 0 })
    const freed = first!.purge!.counts.freedBytes
    expect(freed).toBeGreaterThan(0)
    expect(existsSync(wtPath)).toBe(false)
    expect(git(repo, 'rev-parse', `b-${ids.wt}`)).toBe(wtHead)
    expect(existsSync(dirtyPath)).toBe(true)
    expect(existsSync(join(noted, 'node_modules'))).toBe(false)
    const afterFirst = retirer.state()
    expect(afterFirst).toMatchObject({
      mode: 'act', retiredToday: 4, blocked: 1,
      purge: { mode: 'act', purgedToday: 1, freedBytesToday: freed },
    })

    // Same UTC day (+1h): second act pass performs zero retirement and zero purge; daily counters do not double-count.
    now += HOUR
    const second = await retirer.pass()
    expect(second?.counts).toMatchObject({ total: 3, planned: 0, done: 0, skipped: 0, failed: 0, blocked: 1 })
    expect(second?.purge?.counts).toMatchObject({ planned: 0, done: 0, freedBytes: 0, removedEntries: 0 })
    expect(retirer.state()).toMatchObject({
      mode: 'act', lastPassAt: new Date(now).toISOString(), directories: 3, blocked: 1, retiredToday: 4,
      purge: { mode: 'act', planned: 0, purgedToday: 1, freedBytesToday: freed },
    })
    expect(readFileSync(join(noted, 'notes.md'), 'utf8')).toBe('keep noted\n')
    expect(readFileSync(join(root, 'a2a-tickets', '2026-11', ids.move, 'notes.md'), 'utf8')).toBe('work\n')
    expect(git(repo, 'rev-parse', `b-${ids.wt}`)).toBe(wtHead)
    expect(existsSync(dirtyPath)).toBe(true)
  }, 60_000)

  it('only reports where the host cannot hold a directory open (Windows), though set to act', async () => {
    const { root } = workspace()
    const id = newId()
    plain(root, id)
    const ledger = new Map<string, TicketLedgerEntry>([[id, { state: 'ended', team: '', createdAt: CREATED, endedAt: ENDED, outcome: 'done' }]])
    const lines: string[] = []
    const retirer = new TicketDirRetirer({
      mode: () => 'act',
      rows: () => ticketDirsView({ roots: [root], ledger, now: new Date().toISOString(), limit: 5000 }).rows,
      seatCwds: () => [], processIds: async () => new Set(), scheduledIds: async () => new Set(), now: () => LATER, log: line => lines.push(line),
    })
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    let report
    try { report = await retirer.pass() } finally { Object.defineProperty(process, 'platform', { value: platform }) }
    expect(report).toMatchObject({ mode: 'report', counts: { planned: 1, done: 0 } })
    expect(existsSync(join(root, id))).toBe(true)
    expect(lines.at(-1)).toBe('superagent: ticket directories (report: this host cannot hold directories open): 1 listed, 1 to retire, 0 blocked')
    const r = row(root, join(root, id), 'root', id)
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try { expect(await actOnTicketDir(await judgeTicketDir(r, look()), r, look())).toMatchObject({ status: 'skipped', detail: 'no-held-dirs' }) } finally { Object.defineProperty(process, 'platform', { value: platform }) }
  })

  it('counts a schedule by what defines it, whatever its status, and not by what it delivered', () => {
    const [prompt, title, target, delivered] = [newId(), newId(), newId(), newId()]
    const items = [
      { id: 's1', status: 'ended', title: 'x', prompt: `cd a2a-tickets/2026-12/${prompt}`, target: { kind: 'session' }, lastDelivery: { text: delivered } },
      { id: 's2', status: 'paused', title: `review ${title}`, prompt: '', target: { kind: 'session', note: target } },
      null, 'text',
    ]
    expect(scheduleTicketIds(items)).toEqual(new Set([prompt, title, target]))
  })

  it('finds the ticket whose folder a schedule names through a workspace', () => {
    const [named, second, unnamed] = [newId(), newId(), newId()], at = (id: string): string => `/w/a2a-tickets/2026-12/${id}`
    const items = [{ id: 's1', status: 'active', title: 'nightly', prompt: 'look', target: { kind: 'new', create: { workspaceId: 'ws-1' } } }]
    const workspaces = new Map([['ws-1', [at(named), at(second)]], ['ws-2', [at(unnamed)]]])
    expect(scheduleTicketIds(items, workspaces)).toEqual(new Set([named, second]))
    expect(scheduleTicketIds(items)).toEqual(new Set())
  })

  it('reads ticket ids from text and from a process table, and says when there is no process table', async () => {
    const id = newId()
    expect([...ticketIdsIn(`cd /w/${id.toUpperCase()} && run ${id}0 x${newId()}`)]).toHaveLength(2)
    const proc = dir('sa-retire-proc-')
    mkdirSync(join(proc, '41', 'fd'), { recursive: true })
    symlinkSync(join('/w', 'a2a-tickets', '2026-12', id), join(proc, '41', 'cwd'))
    const held = newId(), argv = newId()
    symlinkSync(join('/w', held, 'log.txt'), join(proc, '41', 'fd', '3'))
    writeFileSync(join(proc, '41', 'cmdline'), `node\0/w/${argv}/run.js\0`)
    mkdirSync(join(proc, 'self'))
    expect(await procTicketIds(proc)).toEqual(new Set([id, held, argv]))
    expect(await procTicketIds(join(proc, 'none'))).toBeUndefined()
  })
})
