/** Folder-backed LayerFS CLI for the #1791 review cases. Drive letters exist only in JSON. */
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
interface Space { id: string; branch: string; commit: string; drive: string; path: string; readOnly: boolean }

export class World {
  n = 0
  readonly base: string
  readonly calls: string[][] = []
  readonly options: Record<string, unknown>[] = []
  readonly commits = new Map<string, { dir: string; parent: string | null }>()
  readonly branches = new Map<string, string>()
  readonly spaces = new Map<string, Space>()
  readonly attempts = new Map<string, { branch: string; parent: string; commit: string }>()
  before?: (args: string[]) => unknown
  after?: (args: string[], reply: Record<string, unknown>) => unknown
  constructor(base: string) {
    this.base = base
    for (const dir of ['commits', 'gone', 'drives']) fs.mkdirSync(join(base, dir))
  }

  // Translate a validated drive root before any path join or directory read.
  local(path: string): string {
    if (!/^[A-Z]:\\$/.test(path) && !path.startsWith('\\\\?\\GLOBALROOT\\Device\\Volume{')) return path
    return [...this.spaces.values()].find(s => s.drive === path)?.path ?? World.fail('NotFound')
  }

  static fail(error: string): never {
    throw Object.assign(new Error('exit 1'), { code: 1, stdout: '', stderr: JSON.stringify({ error }) })
  }

  tree(root: string, at = ''): string[] {
    return fs.readdirSync(join(root, at), { withFileTypes: true }).flatMap(e => {
      const p = at ? at + '/' + e.name : e.name
      return e.isDirectory() ? ['d ' + p, ...this.tree(root, p)] : ['f ' + p + ' ' + hex(fs.readFileSync(join(root, p)))]
    }).sort()
  }

  snapshot(from: string, id: string, parent: string | null): void {
    const dir = join(this.base, 'commits', id)
    fs.cpSync(from, dir, { recursive: true })
    this.commits.set(id, { dir, parent })
  }

  reply(s: Space) {
    return { ok: true, project: 'team/disk', branch: s.branch, commit: s.commit, read_only: s.readOnly, outcome: 'mounted', workspace: s.id, path: s.drive }
  }

  // The service is gone: every drive disappears with what was not committed, as on Windows.
  kill(): void { for (const s of this.spaces.values()) this.release(s) }
  release(s: Space): void {
    if (fs.existsSync(s.path)) fs.renameSync(s.path, join(this.base, 'gone', String(this.n++)))
    this.spaces.delete(s.id)
  }

  async run(args: string[], options: Record<string, unknown>): Promise<{ stdout: string; stderr: string }> {
    const a = args.slice(0, -2)
    if (args.slice(-2).join(' ') !== '--detail --json') throw Error('flags')
    this.calls.push(a)
    this.options.push(options)
    await this.before?.(a)
    const reply = this.handle(a)
    const other = await this.after?.(a, reply)
    return { stdout: JSON.stringify(other ?? reply), stderr: '' }
  }

  handle(a: string[]): Record<string, unknown> {
    const word = a.slice(0, 2).join(' ')
    if (word === 'home init') return { ok: true }
    if (word === 'store create') return { ok: true, profile: 'normal', engine: 'sqlite', machine: 'native' }
    if (word === 'project init') {
      const id = '32' + hex('layer' + this.n++)
      this.snapshot(a[3]!, id, null)
      this.branches.set('main', id)
      return { ok: true, commit: id }
    }
    if (word === 'branch fork') {
      const [, , , name, from, , at] = a as string[]
      if (this.branches.has(name!)) World.fail('AlreadyExists')
      if (!this.branches.has(from!) || !this.commits.has(at!)) World.fail('NotFound')
      this.branches.set(name!, at!)
      return { ok: true, outcome: 'forked', branch: name, commit: at }
    }
    if (word === 'workspace mount') {
      const branch = a[3]!, commit = this.branches.get(branch)
      if (!commit) World.fail('NotFound')
      const used = new Set([...this.spaces.values()].map(s => s.drive))
      const drive = a.includes('--volume-only')
        ? '\\\\?\\GLOBALROOT\\Device\\Volume{fedcba98-7654-3210-abcd-' + this.n.toString(16).padStart(12, '0') + '}\\'
        : [...'ZYXWVUTSRQPONMLKJIHGFED'].map(c => c + ':\\').find(p => !used.has(p)) ?? World.fail('Unavailable')
      const path = join(this.base, 'drives', a.includes('--volume-only') ? 'vol-' + this.n : drive[0]!)
      fs.cpSync(this.commits.get(commit)!.dir, path, { recursive: true })
      const s = { id: 'host:' + hex('ws' + this.n++), branch, commit, drive, path, readOnly: !a.includes('--writable') }
      this.spaces.set(s.id, s)
      return this.reply(s)
    }
    if (word === 'workspace status') return this.reply(this.spaces.get(a[2]!) ?? World.fail('NotFound'))
    if (word === 'workspace commit') {
      const s = this.spaces.get(a[2]!) ?? World.fail('NotFound')
      const attempt = a[a.indexOf('--attempt') + 1]!, parent = s.commit
      if (this.tree(s.path).join('\n') === this.tree(this.commits.get(parent)!.dir).join('\n')) {
        return { ok: true, attempt, branch: s.branch, commit: parent, unchanged: true, outcome: 'unchanged' }
      }
      const id = '12' + hex(parent + attempt + this.n++)
      this.snapshot(s.path, id, parent)
      this.branches.set(s.branch, id)
      s.commit = id
      this.attempts.set(s.branch + ' ' + attempt, { branch: s.branch, parent, commit: id })
      return { ok: true, attempt, branch: s.branch, commit: id, unchanged: false, outcome: 'committed', merged: false, parent }
    }
    if (word === 'commit get') {
      const row = this.attempts.get(a[a.indexOf('--branch') + 1]! + ' ' + a[a.indexOf('--attempt') + 1]!) ?? World.fail('NotFound')
      const layer = row.parent.startsWith('32')
      return { ok: true, branch: row.branch, commit: row.commit, second_parent: null, parent: layer ? null : row.parent, base: layer ? row.parent : 'x' }
    }
    if (word === 'workspace unmount') {
      const s = this.spaces.get(a[2]!) ?? World.fail('NotFound')
      this.release(s)
      return { ok: true, workspace: s.id, unmounted: true }
    }
    return World.fail('Unknown ' + word)
  }
}
