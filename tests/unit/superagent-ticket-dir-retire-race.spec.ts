// @vitest-environment node
/**
 * #1420 slice 2b (docs/design/superagent-ticket-dirs.md): a ticket's directory, or its worktree's entry in the
 * repository, swapped for a link to outside just before the pass changes it. Each change goes through directories held
 * open (held-dir.ts), so nothing is changed where the link points. Its own file: node:fs is mocked to time the swap.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from '../temp-dirs.ts'
import { heldDirs } from '../../src/superagent/host/held-dir.ts'
import { actOnTicketDir, judgeTicketDir, runGit, type TicketDirLook } from '../../src/superagent/host/ticket-dir-retire.ts'
import type { TicketDirLayout, TicketDirRow } from '../../src/superagent/host/ticket-dirs.ts'

type Call = 'rename' | 'rmdir' | 'unlink' | 'open' | 'readdir'
const hook = vi.hoisted(() => ({ before: undefined as undefined | ((call: Call, path: string) => void) }))
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return {
    ...real,
    renameSync: ((from: fs.PathLike, to: fs.PathLike) => { hook.before?.('rename', String(from)); real.renameSync(from, to) }) as typeof real.renameSync,
    rmdirSync: ((path: fs.PathLike, options?: fs.RmDirOptions) => { hook.before?.('rmdir', String(path)); real.rmdirSync(path, options) }) as typeof real.rmdirSync,
    unlinkSync: ((path: fs.PathLike) => { hook.before?.('unlink', String(path)); real.unlinkSync(path) }) as typeof real.unlinkSync,
    openSync: ((path: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => { hook.before?.('open', String(path)); return real.openSync(path, flags, mode) }) as typeof real.openSync,
    readdirSync: ((path: fs.PathLike, options?: never) => { hook.before?.('readdir', String(path)); return real.readdirSync(path, options) }) as typeof real.readdirSync,
  }
})

const HOUR = 3_600_000
const LATER = Date.now() + 72 * HOUR
const CREATED = '2026-11-20T08:00:00.000Z'
const newId = (): string => randomBytes(16).toString('hex')
const dir = (prefix: string): string => fs.realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const look = (): TicketDirLook => ({ now: LATER, processIds: new Set(), scheduledIds: new Set(), seatCwds: [], git: runGit })
const row = (root: string, path: string, layout: TicketDirLayout, ticketId: string): TicketDirRow =>
  ({ ticketId, path, root, layout, state: 'ended', team: '', createdAt: CREATED, endedAt: new Date(Date.now() - HOUR).toISOString(), outcome: 'done' })
/** A directory outside every root, with a file in it: what a link put in a directory's place points at. */
function outside(): { path: string; before: string[] } {
  const path = dir('sa-retire-out-')
  fs.writeFileSync(join(path, 'victim.txt'), 'keep me\n')
  return { path, before: fs.readdirSync(path) }
}
/** Runs `swap` once, just before the first `call` on a path that `match` accepts; reports whether it ran. */
function swapBefore(call: Call, match: (path: string) => boolean, swap: () => void): () => boolean {
  let ran = false
  hook.before = (made, path) => { if (!ran && made === call && match(path)) { ran = true; swap() } }
  return () => ran
}
/** Moves `path` aside within its parent and puts a link to `to` in its place. */
const relink = (path: string, aside: string, to: string): void => { fs.renameSync(path, aside); fs.symlinkSync(to, path) }
afterEach(() => { hook.before = undefined })

/** A directory outside every root holding `files` (path → text): where a swapped-in link points, laid out like what it replaced. */
function mirror(files: Record<string, string>): { path: string; snapshot: () => string } {
  const path = dir('sa-retire-out-')
  for (const [name, text] of Object.entries(files)) { fs.mkdirSync(join(path, name, '..'), { recursive: true }); fs.writeFileSync(join(path, name), text) }
  const snapshot = (): string => JSON.stringify(fs.readdirSync(path, { recursive: true, withFileTypes: true }).map(e => [join(e.parentPath, e.name).slice(path.length), e.isFile() ? fs.readFileSync(join(e.parentPath, e.name), 'utf8') : e.isDirectory() ? 'dir' : 'other']).sort())
  return { path, snapshot }
}
/** A repository in `root` with one pushed commit and a clean worktree at .worktrees/<id> on its own branch. */
function worktreeIn(root: string, id: string): { repo: string; path: string; entry: string } {
  git(root, 'init', '-q', '--bare', join(root, 'remote.git'))
  const repo = join(root, 'repo')
  git(root, 'init', '-q', repo)
  git(repo, 'checkout', '-q', '-b', 'main')
  fs.writeFileSync(join(repo, 'README.md'), 'readme\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', join(root, 'remote.git'))
  git(repo, 'push', '-q', 'origin', 'main')
  const path = join(repo, '.worktrees', id)
  git(repo, 'worktree', 'add', '-q', '-b', `b-${id}`, path, 'main')
  return { repo, path, entry: join(repo, '.git', 'worktrees', id) }
}

describe.runIf(heldDirs())('retiring a ticket directory swapped for a link meanwhile', () => {
  it('moves the directory held, or nothing, wherever a link is put: in its place, above it, or in the target\'s path', async () => {
    for (const level of ['leaf', 'replaced', 'parent', 'target'] as const) {
      const root = dir('sa-retire-race-'), id = newId()
      const parent = join(root, 'repo', '.worktrees'), path = join(parent, id) // a plain directory where worktrees go: one that moves
      fs.mkdirSync(path, { recursive: true })
      fs.writeFileSync(join(path, 'notes.md'), 'work\n')
      fs.mkdirSync(join(root, 'a2a-tickets', '2026-11'), { recursive: true })
      const out = mirror(level === 'target' ? { '2026-11/keep.txt': 'keep me\n' } : { [`${id}/victim.txt`]: 'keep me\n', 'victim.txt': 'keep me\n' })
      const before = out.snapshot()
      const r = row(root, path, 'worktree', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, level).toBe('move')
      const swapped = swapBefore('rename', p => p.endsWith(`/${id}`), () => {
        if (level === 'leaf') relink(path, join(parent, 'aside'), out.path)
        else if (level === 'replaced') { fs.renameSync(path, join(parent, 'aside')); fs.mkdirSync(path) } // a real directory, not the one held
        else if (level === 'parent') relink(parent, join(root, 'repo', 'aside'), out.path)
        else relink(join(root, 'a2a-tickets'), join(root, 'aside'), out.path)
      })
      const outcome = await actOnTicketDir(decision, r, look())
      expect(swapped(), level).toBe(true)
      expect(out.snapshot(), level).toBe(before) // nothing moved out of or into where the link points
      if (level === 'leaf' || level === 'replaced') {
        expect(outcome, level).toMatchObject({ status: 'failed', detail: 'swapped meanwhile' }) // what stood there went, as itself
        expect(fs.readdirSync(join(parent, 'aside')), level).toEqual(['notes.md'])
        if (level === 'replaced') expect(fs.readdirSync(join(root, 'a2a-tickets', '2026-11', id)), level).toEqual([]) // no ticket.json in it
      } else {
        expect(outcome, level).toMatchObject({ status: 'done', detail: '' }) // into the folder held, wherever it now is
        const landed = level === 'parent' ? join(root, 'a2a-tickets', '2026-11', id) : join(root, 'aside', '2026-11', id)
        expect(fs.readdirSync(landed).sort(), level).toEqual(['notes.md', 'ticket.json'])
      }
    }
  })

  it('deletes only the empty directory held, wherever a link is put', async () => {
    for (const level of ['leaf', 'parent'] as const) {
      const root = dir('sa-retire-race-'), id = newId()
      const parent = join(root, 'a2a-tickets', '2026-11'), path = join(parent, id)
      fs.mkdirSync(path, { recursive: true })
      const out = mirror({ [`${id}/.keep`]: '', '.keep': '' })
      fs.rmSync(join(out.path, id, '.keep')) // an empty directory with the ticket's name where the link points
      const before = out.snapshot()
      const r = row(root, path, 'ticket-dir', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, level).toBe('delete-empty')
      const swapped = swapBefore('rmdir', p => p.endsWith(`/${id}`), () => relink(level === 'leaf' ? path : parent, join(level === 'leaf' ? parent : join(root, 'a2a-tickets'), 'aside'), out.path))
      const outcome = await actOnTicketDir(decision, r, look())
      expect(swapped(), level).toBe(true)
      expect(out.snapshot(), level).toBe(before)
      if (level === 'leaf') expect(outcome, level).toMatchObject({ status: 'failed' }) // rmdir does not follow the link
      else {
        expect(outcome, level).toMatchObject({ status: 'done' })
        expect(fs.readdirSync(join(root, 'a2a-tickets', 'aside')), level).toEqual([])
      }
    }
  })

  it('writes the end only into the directory held, though it, its ticket.json or the level above is swapped for a link', async () => {
    for (const level of ['leaf', 'ticket.json', 'parent'] as const) {
      const root = dir('sa-retire-race-'), id = newId()
      const parent = join(root, 'a2a-tickets', '2026-11'), path = join(parent, id)
      fs.mkdirSync(path, { recursive: true })
      fs.writeFileSync(join(path, 'ticket.json'), JSON.stringify({ ticketId: id, createdAt: CREATED }))
      fs.writeFileSync(join(path, 'notes.md'), 'work\n')
      const out = mirror({ [`${id}/ticket.json`]: JSON.stringify({ ticketId: id }), 'victim.txt': 'keep me\n' })
      const before = out.snapshot()
      const r = row(root, path, 'ticket-dir', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, level).toBe('note-end')
      const swapped = swapBefore('rename', p => p.endsWith('.tmp'), () => {
        if (level === 'leaf') relink(path, join(parent, 'aside'), out.path)
        else if (level === 'parent') relink(parent, join(root, 'a2a-tickets', 'aside'), out.path)
        else { fs.unlinkSync(join(path, 'ticket.json')); fs.symlinkSync(join(out.path, 'victim.txt'), join(path, 'ticket.json')) }
      })
      expect(await actOnTicketDir(decision, r, look()), level).toMatchObject({ status: 'done' })
      expect(swapped(), level).toBe(true)
      expect(out.snapshot(), level).toBe(before)
      const held = level === 'leaf' ? join(parent, 'aside') : level === 'parent' ? join(root, 'a2a-tickets', 'aside', id) : path
      expect(fs.lstatSync(join(held, 'ticket.json')).isFile(), level).toBe(true) // a link there is replaced, not followed
      expect(JSON.parse(fs.readFileSync(join(held, 'ticket.json'), 'utf8')), level).toMatchObject({ ticketId: id, outcome: 'done' })
    }
  })

  it('removes nothing where a link points, put in the place of the worktree, of its entry in the repository, or above either', async () => {
    for (const level of ['worktree', 'worktree-parent', 'entry', 'entry-parent'] as const) {
      const root = dir('sa-retire-race-'), id = newId()
      const { repo, path, entry } = worktreeIn(root, id)
      const out = mirror({ [`${id}/victim.txt`]: 'keep me\n', [`${id}/gitdir`]: 'keep me\n', 'victim.txt': 'keep me\n', gitdir: 'keep me\n' })
      const before = out.snapshot()
      const r = row(root, path, 'worktree', id)
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, level).toBe('remove-worktree')
      const swapped = level === 'worktree' ? swapBefore('unlink', () => true, () => relink(path, join(repo, '.worktrees', 'aside'), out.path))
        : level === 'worktree-parent' ? swapBefore('unlink', () => true, () => relink(join(repo, '.worktrees'), join(repo, 'aside'), out.path))
          : level === 'entry' ? swapBefore('unlink', p => p.endsWith('/gitdir'), () => relink(entry, join(repo, '.git', 'worktrees', 'aside'), out.path))
            : swapBefore('unlink', p => p.endsWith('/gitdir'), () => relink(join(repo, '.git', 'worktrees'), join(repo, '.git', 'aside'), out.path))
      const outcome = await actOnTicketDir(decision, r, look())
      expect(swapped(), level).toBe(true)
      expect(out.snapshot(), level).toBe(before)
      if (level === 'worktree') expect(outcome, level).toMatchObject({ status: 'failed' }) // rmdir does not follow the link
      else if (level === 'entry') expect(outcome, level).toMatchObject({ status: 'done', detail: 'its entry in the repository left' })
      else expect(outcome, level).toMatchObject({ status: 'done', detail: '' }) // what was held is gone, wherever it was moved
      expect(git(repo, 'branch', '--list', `b-${id}`), level).not.toBe('') // the branch stays either way
    }
  }, 120_000)

  it('leaves a directory moved aside after it was held, before the step: it acts only where the directory still is', async () => {
    for (const action of ['note-end', 'remove-worktree', 'delete-empty', 'move'] as const) {
      const root = dir('sa-retire-race-'), id = newId()
      let path: string, r: TicketDirRow, read: string, call: Call = 'open'
      if (action === 'delete-empty' || action === 'move') {
        path = join(root, id)
        fs.mkdirSync(path)
        if (action === 'move') fs.writeFileSync(join(path, 'notes.md'), 'work\n')
        r = row(root, path, 'root', id)
        // After the walk by path: delete-empty's last look into the directory held; move's hold on the target folder.
        read = action === 'move' ? '/a2a-tickets' : ''
        call = action === 'move' ? 'open' : 'readdir'
      } else if (action === 'note-end') {
        path = join(root, 'a2a-tickets', '2026-11', id)
        fs.mkdirSync(path, { recursive: true })
        fs.writeFileSync(join(path, 'ticket.json'), JSON.stringify({ ticketId: id }))
        fs.writeFileSync(join(path, 'notes.md'), 'work\n')
        r = row(root, path, 'ticket-dir', id)
        read = '/ticket.json'
      } else {
        path = worktreeIn(root, id).path
        r = row(root, path, 'worktree', id)
        read = '/.git'
      }
      const decision = await judgeTicketDir(r, look())
      expect(decision.action, action).toBe(action)
      const aside = join(root, 'aside')
      let looks = 0
      const swapped = swapBefore(call, p => call === 'readdir' ? !p.startsWith(root) && ++looks === 2 : p.endsWith(read), () => fs.renameSync(path, aside))
      expect(await actOnTicketDir(decision, r, look()), action).toMatchObject({ status: 'skipped', detail: 'not-canonical' })
      expect(swapped(), action).toBe(true)
      if (action === 'note-end') expect(JSON.parse(fs.readFileSync(join(aside, 'ticket.json'), 'utf8')), action).toEqual({ ticketId: id })
      else if (action === 'remove-worktree') expect(fs.readdirSync(aside), action).toContain('README.md')
      else expect(fs.readdirSync(aside), action).toEqual(action === 'move' ? ['notes.md'] : [])
    }
  }, 60_000)
})
