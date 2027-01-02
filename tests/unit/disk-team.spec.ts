// @vitest-environment node
/** #1791. Run the actual member API and adapter with a folder-backed CLI on any host. */
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { World } from '../fixtures/disk-cli.ts'

const io = vi.hoisted(() => ({
  world: undefined as World | undefined,
  pending: undefined as string[] | undefined,
  beforeList: undefined as ((path: string) => void) | undefined,
  afterListing: undefined as ((path: string) => void) | undefined,
  onRead: undefined as ((path: string) => void) | undefined,
  onWrite: undefined as ((path: string) => void) | undefined,
}))
vi.mock('node:child_process', async original => {
  const real = await original<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const execFile = Object.assign(() => { throw Error('promisified only') }, {
    [promisify.custom]: (_exe: string, args: string[], options: Record<string, unknown>) => io.world!.run(args, options),
  })
  return { ...real, default: real, execFile }
})
vi.mock('node:path', async original => {
  const real = await original<typeof import('node:path')>()
  return { ...real, default: real, join: (root: string, ...parts: string[]) => real.join(io.world?.local(root) ?? root, ...parts) }
})
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>()
  return { ...real, default: real, createReadStream(path: string) {
    io.onRead?.(path)
    return real.createReadStream(path)
  } }
})
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof import('node:fs/promises')>()
  return {
    ...real, default: real,
    async readdir(path: string, ...options: never[]) {
      io.beforeList?.(path)
      const entries = await real.readdir(io.world?.local(path) ?? path, ...options)
      io.afterListing?.(path)
      const order = io.pending
      if (order && basename(path) === 'pending') entries.sort((a, b) => order.indexOf(a) - order.indexOf(b))
      return entries
    },
    writeFile: async (path: string, ...args: [string, object]) => {
      io.onWrite?.(path)
      return real.writeFile(path, ...args)
    },
  }
})

let world: World, config: { directory: string; executable: string; team: string; members: string[] }
beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'disk-team-'))
  io.world = world = new World(base)
  io.beforeList = io.afterListing = io.onRead = io.onWrite = io.pending = undefined
  config = { directory: join(base, 'team'), executable: join(base, 'layerfs.exe'), team: 'trial', members: ['alice', 'bob'] }
})

// Fresh module state models separate processes sharing a single home and service.
// Only the adapter constructor needs to see win32. No chdir, real drive or chmod.
async function start(method: 'create' | 'connect') {
  vi.resetModules()
  const { TeamDisk } = await import('../../src/disk/team.ts')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    return TeamDisk[method](config)
  } finally { Object.defineProperty(process, 'platform', platform) }
}
const create = () => start('create')
const connect = () => start('connect')
const commitCount = () => world.calls.filter(a => a[0] === 'workspace' && a[1] === 'commit').length
const say = async (p: Promise<unknown>) => p.then(value => ({ value }), (e: Error & { code?: string; paths?: string[]; last?: string; attempt?: string }) =>
  ({ name: e.name, code: e.code, message: e.message, paths: e.paths, last: e.last, attempt: e.attempt }))
const text = async (m: { look(r: object): Promise<unknown> }, at: string) => ((await m.look({ at })) as { bytes: Buffer }).bytes.toString()
const drives = () => [...world.spaces.values()].map(s => s.branch.replace(/-.*/, '') + (s.readOnly ? ' ro' : ' rw')).sort()

describe('member isolation and competing versions', () => {
  it('two members keep their own; a stale save, write and restore are refused', async () => {
    const team = await create()
    const alice = team.forMember('alice'), bob = team.forMember('bob')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const a = await alice.open({ piece: 'demo' }), b = await bob.open({ piece: 'demo', from: (await alice.look() as { pieces: { at: string }[] }).pieces[0]!.at })
    fs.writeFileSync(join(a.path, 'note'), 'A'); fs.writeFileSync(join(b.path, 'note'), 'B')
    const sb = await bob.save({ work: b.work }), sa = await alice.save({ work: a.work })
    expect(await text(bob, 'a2a://trial/alice/demo/note')).toBe('A')
    expect(await text(alice, 'a2a://trial/bob/demo/note')).toBe('B')
    expect(await text(bob, v1.at)).toBe('first')
    expect(await say(alice.write({ at: 'demo/note', text: 'stale', ifVersion: v1.version }))).toMatchObject({ code: 'conflict', last: sa.version })
    // The editor saved v2. A write then makes v3. Saving the old editor again must not cover v3.
    const v3 = await alice.write({ at: 'demo/note', text: 'v3', ifVersion: sa.version })
    fs.writeFileSync(join(a.path, 'note'), 'again')
    expect(await say(alice.save({ work: a.work }))).toMatchObject({ code: 'conflict', last: v3.version })
    expect(await say(alice.save({ work: a.work }))).toMatchObject({ code: 'conflict', last: v3.version })
    expect(fs.readFileSync(join(a.path, 'note'), 'utf8')).toBe('again')
    expect(await text(alice, 'demo/note')).toBe('v3')
    // Restore: only with the present version, and only while it is still the present one.
    expect(await say(alice.open({ piece: 'demo', from: v1.at.replace('/note', '') }))).toMatchObject({ code: 'invalid' })
    const r = await alice.open({ piece: 'demo', from: 'demo@' + v1.version, ifVersion: v3.version })
    const v4 = await alice.write({ at: 'demo/note', text: 'v4', ifVersion: v3.version })
    expect(await say(alice.save({ work: r.work }))).toMatchObject({ code: 'conflict', last: v4.version })
    expect(await text(alice, 'demo/note')).toBe('v4')
    expect(sb.member).toBe('bob')
    await alice.close({ work: r.work })
    await bob.close({ work: b.work })
  })

  it('a member cannot write to, save or close what is another\'s, and unknown names all answer the same', async () => {
    const team = await create(), alice = team.forMember('alice'), bob = team.forMember('bob')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const a = await alice.open({ piece: 'demo' })
    const unknown = { name: 'DiskError', code: 'not-found', message: 'not-found', paths: [], last: undefined, attempt: undefined }
    const hexes = '0'.repeat(32)
    const answers: Record<string, unknown> = {
      lookTeam: await say(bob.look({ at: 'a2a://else/alice/demo' })), lookMember: await say(bob.look({ at: 'a2a://trial/charlie/demo' })),
      lookPiece: await say(bob.look({ at: 'a2a://trial/alice/none' })), lookVersion: await say(bob.look({ at: 'a2a://trial/alice/demo@12' + 'a'.repeat(64) })),
      openTeam: await say(bob.open({ piece: 'x', from: 'a2a://else/alice/demo' })), openMember: await say(bob.open({ piece: 'x', from: 'a2a://trial/charlie/demo' })),
      openPiece: await say(bob.open({ piece: 'x', from: 'a2a://trial/alice/none' })),
      writeOther: await say(bob.write({ at: 'a2a://trial/alice/demo/note', text: 'x', ifVersion: v1.version })),
      writeMember: await say(bob.write({ at: 'a2a://trial/charlie/demo/note', text: 'x', ifVersion: null })),
      writeTeam: await say(bob.write({ at: 'a2a://else/bob/demo/note', text: 'x', ifVersion: null })),
      saveOther: await say(bob.save({ work: a.work })), closeOther: await say(bob.close({ work: a.work })),
      saveNone: await say(bob.save({ work: hexes })), saveOdd: await say(bob.save({ work: '../x' })), closeNone: await say(bob.close({ work: hexes })),
    }
    for (const [k, v] of Object.entries(answers)) expect(v, k).toEqual(unknown)
    expect(() => team.forMember('charlie')).toThrow('not-found')
    for (const forged of [alice.write({ at: 'demo/note', text: 'x', ifVersion: v1.version, member: 'bob' } as never), alice.open({ piece: 'demo', member: 'bob' } as never),
      alice.save({ work: a.work, member: 'bob' } as never), alice.look({ member: 'bob' } as never), alice.close({ work: a.work, force: true } as never)]) {
      expect(await say(forged)).toMatchObject({ code: 'invalid' })
    }
    expect(await text(bob, 'a2a://trial/alice/demo/note')).toBe('first')
  })

  it('two commits for one place: one wins, the other is kept and named', async () => {
    const team = await create(), alice = team.forMember('alice'), again = (await connect()).forMember('alice')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    // Both have passed every check and are at the commit before either publishes.
    let there = 0, go!: () => void
    const both = new Promise<void>(r => { go = r })
    world.before = async a => { if (a[1] === 'commit' && a[0] === 'workspace') { if (++there === 2) go(); await both } }
    const [x, y] = await Promise.all([say(alice.write({ at: 'demo/note', text: 'left', ifVersion: v1.version })), say(again.write({ at: 'demo/note', text: 'right', ifVersion: v1.version }))])
    world.before = undefined
    const won = ('value' in x ? x.value : (y as { value: unknown }).value) as { version: string }
    const lost = ('value' in x ? y : x) as { code: string; last: string; attempt: string }
    expect(lost).toMatchObject({ code: 'conflict', last: won.version })
    const kept = JSON.parse(fs.readFileSync(join(config.directory, 'conflicts', lost.attempt + '.json'), 'utf8'))
    expect(kept.previous).toBe(v1.version)
    expect(fs.readFileSync(join(world.commits.get(kept.commit)!.dir, 'files/note'), 'utf8')).toBe('value' in x ? 'right' : 'left')
    expect(await (await connect()).recover()).toEqual([])
    expect(drives()).toEqual([])
  })

  it('someone publishes after both checks passed: refused at publication, the work folder is untouched', async () => {
    const team = await create(), alice = team.forMember('alice'), again = (await connect()).forMember('alice')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const a = await alice.open({ piece: 'demo' })
    fs.writeFileSync(join(a.path, 'note'), 'mine')
    let v2: { version: string } | undefined
    world.after = async args => {
      if (args[0] !== 'workspace' || args[1] !== 'commit' || v2) return
      v2 = { version: '' }
      world.after = undefined
      v2 = await again.write({ at: 'demo/note', text: 'theirs', ifVersion: v1.version })
    }
    const answer = await say(alice.save({ work: a.work }))
    expect(answer).toMatchObject({ code: 'conflict', last: v2!.version })
    expect(fs.readFileSync(join(a.path, 'note'), 'utf8')).toBe('mine')
    expect(await text(alice, 'demo/note')).toBe('theirs')
    expect(fs.readdirSync(join(config.directory, 'pending'))).toEqual([])
  })
})

describe('refusal and interrupted saves', () => {
  it('close: unsaved, new, removed, misplaced and refused files, a missing folder, a dead service', async () => {
    const team = await create(), alice = team.forMember('alice')
    await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const a = await alice.open({ piece: 'demo' }), at = (p: string) => join(a.path, p)
    const refused = async (more: object) => { expect(await say(alice.close({ work: a.work }))).toMatchObject(more); expect(drives()).toEqual(['work rw']) }
    fs.writeFileSync(at('note'), 'edited'); await refused({ code: 'dirty', paths: ['note'] })
    fs.writeFileSync(at('note'), 'first'); fs.mkdirSync(at('empty')); await refused({ code: 'dirty', paths: ['empty'] })
    fs.renameSync(at('empty'), join(world.base, 'gone', 'e')); fs.renameSync(at('note'), at('other')); await refused({ code: 'dirty', paths: ['note', 'other'] })
    fs.renameSync(at('other'), at('note')); fs.writeFileSync(join(a.path, '..', 'stray'), 'x'); await refused({ code: 'dirty', paths: ['/stray'] })
    fs.renameSync(join(a.path, '..', 'stray'), join(world.base, 'gone', 's')); fs.writeFileSync(at('.env'), 'x'); await refused({ code: 'blocked', paths: ['.env'] })
    fs.renameSync(at('.env'), join(world.base, 'gone', 'v')); fs.renameSync(a.path, join(world.base, 'gone', 'f')); await refused({ code: 'unavailable' })
    fs.renameSync(join(world.base, 'gone', 'f'), a.path)
    io.onRead = path => {
      if (path === at('note')) throw Object.assign(Error('read refused'), { code: 'EACCES' })
    }
    const unreadable = await say(alice.close({ work: a.work }))
    expect(unreadable).toMatchObject({ code: 'EACCES' }); expect(drives()).toEqual(['work rw'])
    io.onRead = undefined
    fs.writeFileSync(at('note'), 'edited')
    world.kill()
    const last = (await alice.look({ at: 'demo' }) as { version: string }).version
    for (const f of [alice.close, alice.save]) expect(await say(f({ work: a.work }))).toMatchObject({ code: 'unavailable', last })
  })

  it.each([
    ['before commit', 'first', 'unresolved', undefined],
    ['commit done, answer lost', 'first', 'saved', 'unmounted'],
    ['confirmed, still mounted', 'first', 'saved', 'unmounted'],
    ['unmounted, not published', 'first', 'saved', 'not-observed'],
    ['published, not tidied', 'second', 'saved', 'not-observed'],
  ] as const)('recovers without resubmitting: %s', async (step, early, state, staging) => {
    const alice = (await create()).forMember('alice')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const { History } = await import('../../src/disk/history.ts')
    // Stop exactly at the boundary. Leave no timer, file or child process behind.
    let reached!: () => void
    const stopped = new Promise<void>(resolve => { reached = resolve })
    const stop = () => new Promise<never>(() => { reached() })
    const atCommit = (a: string[]) => a[0] === 'workspace' && a[1] === 'commit' ? stop() : undefined
    switch (step) {
      case 'before commit': world.before = atCommit; break
      case 'commit done, answer lost': world.after = atCommit; break
      case 'confirmed, still mounted': world.before = a => a[1] === 'unmount' ? stop() : undefined; break
      case 'unmounted, not published': History.prototype.publish = stop; break
      case 'published, not tidied': History.prototype.finish = stop; break
    }
    const writing = alice.write({ at: 'demo/note', text: 'second', ifVersion: v1.version })
    await Promise.race([stopped, writing.then(() => { throw Error('missed ' + step) })])
    world.before = world.after = undefined
    const commits = commitCount()
    const team = await connect(), bob = team.forMember('bob')
    expect(await text(bob, 'a2a://trial/alice/demo/note')).toBe(early)
    const answers = await team.recover()
    expect(answers).toHaveLength(1)
    expect(answers[0]!.state).toBe(state)
    expect((answers[0] as { staging?: string }).staging).toBe(staging)
    const saved = state === 'saved'
    expect(await text(bob, 'a2a://trial/alice/demo/note')).toBe(saved ? 'second' : 'first')
    expect(await text(bob, v1.at)).toBe('first')
    const versions = join(config.directory, 'versions')
    expect(fs.readdirSync(join(versions, fs.readdirSync(versions)[0]!)).sort()).toEqual(saved ? ['1.json', '2.json'] : ['1.json'])
    expect((await team.recover()).map(o => o.state)).toEqual(saved ? [] : ['unresolved'])
    expect(commitCount()).toBe(commits)
    expect(drives()).toEqual(saved ? [] : ['v rw'])
  })

  it('a full disk at each record: never reported as saved, the folder stays, a later save succeeds', async () => {
    const full = (dir: string) => (path: string) => {
      if (path.startsWith(join(config.directory, dir) + sep)) throw Object.assign(Error('disk full'), { code: 'ENOSPC' })
    }
    const team = await create(), alice = team.forMember('alice')
    await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    io.onWrite = full('open')
    expect(await say(alice.open({ piece: 'demo' }))).toMatchObject({ code: 'ENOSPC' })
    expect(drives()).toEqual([])
    io.onWrite = undefined
    const a = await alice.open({ piece: 'demo' })
    fs.writeFileSync(join(a.path, 'note'), 'second')
    io.onWrite = full('pending')
    expect(await say(alice.save({ work: a.work }))).toMatchObject({ code: 'ENOSPC' })
    io.onWrite = full('versions')
    const answer = await say(alice.save({ work: a.work }))
    expect(answer).toMatchObject({ code: 'unresolved' })
    expect(await text(alice, 'demo/note')).toBe('first')
    expect(await say(alice.close({ work: a.work }))).toMatchObject({ code: 'dirty', paths: ['note'] })
    io.onWrite = undefined
    fs.writeFileSync(join(a.path, 'note'), 'third')
    const saved = await alice.save({ work: a.work })
    expect(await text(alice, 'demo/note')).toBe('third')
    const outcomes = await (await connect()).recover()
    expect(outcomes.map(o => o.state)).toEqual(['conflict'])
    expect(await text(alice, 'demo/note')).toBe('third')
    expect((await alice.close({ work: a.work })).version).toBe(saved.version)
    expect(drives()).toEqual([])
  })
})

describe('save checks the contents before submitting', () => {
  it.each(['write', 'save'] as const)('blocks PGP private headers but permits public keys via %s', async method => {
    const alice = (await create()).forMember('alice')
    const secret = ['-----BEGIN PGP', 'PRIVATE KEY BLOCK-----'].join(' ')
    const publicKey = secret.replace('PRIVATE', 'PUBLIC')
    const v1 = await alice.write({ at: 'demo/note', text: 'original', ifVersion: null })
    const draft = await alice.open({ piece: 'demo' })
    const send = (body: string) => {
      if (method === 'write') return alice.write({ at: 'demo/note', text: body, ifVersion: v1.version })
      fs.writeFileSync(join(draft.path, 'note'), body)
      return alice.save({ work: draft.work })
    }
    await expect(send(secret)).rejects.toMatchObject({ code: 'blocked', paths: ['note'] })
    await expect(send('PuTTY-User-Key-File-3: ssh-ed25519')).rejects.toMatchObject({ code: 'blocked', paths: ['note'] })
    expect(commitCount()).toBe(1)
    expect(await text(alice, 'demo/note')).toBe('original')
    await send(publicKey)
    expect(await text(alice, 'demo/note')).toBe(publicKey)
    await alice.close({ work: draft.work })
    expect(drives()).toEqual([])
  })

  it('refuses an extra file at the volume root created during staging', async () => {
    const alice = (await create()).forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    const note = join(draft.path, 'note')
    fs.writeFileSync(note, 'edit')
    io.onRead = path => {
      if (path !== note) return
      io.onRead = undefined
      fs.writeFileSync(join(dirname(draft.path), 'extra'), 'misplaced')
    }
    await expect(alice.save({ work: draft.work })).rejects.toMatchObject({ code: 'dirty', paths: ['/extra'] })
    expect(commitCount()).toBe(0)
    expect(drives()).toEqual(['work rw'])
  })

  it('checks the same workspace again after staging even if the drive letter is unchanged', async () => {
    const alice = (await create()).forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    fs.writeFileSync(join(draft.path, 'note'), 'edit')
    let checks = 0
    world.after = (args, reply) => {
      if (args[1] === 'status' && ++checks === 2) return { ...reply, workspace: 'host:' + '0'.repeat(64) }
    }
    await expect(alice.save({ work: draft.work })).rejects.toMatchObject({ code: 'unresolved' })
    expect(checks).toBe(2)
    expect(commitCount()).toBe(0)
    expect(drives()).toEqual(['work rw'])
  })

  it('keeps the first scan as a guard even when the copy and final scan agree', async () => {
    const alice = (await create()).forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    const note = join(draft.path, 'note')
    fs.writeFileSync(note, 'initial')
    let reads = 0
    io.onRead = path => {
      if (path === note && ++reads === 2) fs.writeFileSync(note, 'during copy')
    }
    await expect(alice.save({ work: draft.work })).rejects.toMatchObject({ code: 'dirty', paths: ['note'] })
    expect(commitCount()).toBe(0)
    expect(await alice.look()).toEqual({ kind: 'pieces', pieces: [] })
    expect(fs.readFileSync(note, 'utf8')).toBe('during copy')
  })

  it.each(['replace all', 'add file'] as const)('refuses changes during the first scan: %s', async change => {
    const alice = (await create()).forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    const files = ['a', 'b', 'c']
    for (const name of files) fs.writeFileSync(join(draft.path, name), 'old')
    const original = await alice.save({ work: draft.work })
    // The directory has been enumerated. Wait for the first file to be completely
    // read, regardless of directory order, then edit before the second is opened.
    let first = ''
    io.onRead = path => {
      if (dirname(path) !== draft.path) return
      if (!first) { first = basename(path); return }
      io.onRead = undefined
      for (const name of change === 'replace all' ? files : ['extra']) fs.writeFileSync(join(draft.path, name), 'new')
    }
    const result = await say(alice.save({ work: draft.work }))
    expect(io.onRead).toBeUndefined()
    const changed = change === 'replace all' ? first : 'extra'
    expect(result).toMatchObject({ code: 'dirty', paths: [changed] })
    expect(commitCount()).toBe(1)
    expect(fs.readdirSync(join(config.directory, 'pending'))).toEqual([])
    expect(drives()).toEqual(['work rw'])
    expect(await alice.look({ at: 'demo' })).toMatchObject({ version: original.version, entries: files })
    expect(await text(alice, 'demo/' + first)).toBe('old')
    expect(fs.readFileSync(join(draft.path, changed), 'utf8')).toBe('new')
    const stable = await alice.save({ work: draft.work })
    expect((await alice.close({ work: draft.work })).version).toBe(stable.version)
    expect(await text(alice, 'demo/' + changed)).toBe('new')
    expect(drives()).toEqual([])
  })
})

describe('lost replies and new commands', () => {
  it('bounds each command, treats a killed CLI as uncertain and releases the home queue', async () => {
    const alice = (await create()).forMember('alice')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    world.before = args => {
      if (args[0] !== 'branch' || args[1] !== 'fork') return
      world.before = undefined
      throw Object.assign(Error('timed out'), { killed: true, stderr: '{"error":"Busy"}' })
    }
    await expect(alice.write({ at: 'demo/note', text: 'late', ifVersion: v1.version })).rejects.toMatchObject({ code: 'unresolved' })
    expect(await text(alice, 'demo/note')).toBe('first')
    expect(commitCount()).toBe(1)
    for (const options of world.options) {
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.timeout).toBeLessThanOrEqual(60_000)
    }
    world.before = args => { if (args[1] === 'fork') World.fail('Busy') }
    await expect(alice.write({ at: 'demo/note', text: 'busy', ifVersion: v1.version })).rejects.toMatchObject({ code: 'busy' })
  })

  it('recovers the later confirmed save first even when the earlier attempt is listed first', async () => {
    const alice = (await create()).forMember('alice')
    const v1 = await alice.write({ at: 'demo/note', text: 'first', ifVersion: null })
    const attempts: string[] = []
    world.after = (args, reply) => {
      if (args[0] === 'workspace' && args[1] === 'commit') {
        attempts.push(String(reply.attempt))
        throw Object.assign(Error('lost reply'), { killed: true })
      }
    }
    for (const body of ['older', 'newer']) {
      const writer = (await connect()).forMember('alice')
      await expect(writer.write({ at: 'demo/note', text: body, ifVersion: v1.version })).rejects.toMatchObject({ code: 'unresolved' })
    }
    world.after = undefined
    expect(attempts).toHaveLength(2)
    expect(await text(alice, 'demo/note')).toBe('first')
    io.pending = attempts.map(attempt => attempt + '.json')
    const team = await connect()
    const recovered = await team.recover()
    expect(recovered).toMatchObject([
      { attempt: attempts[1], state: 'saved' },
      { attempt: attempts[0], state: 'conflict' },
    ])
    expect(await text(alice, 'demo/note')).toBe('newer')
    expect(await text(alice, v1.at)).toBe('first')
    const lost = JSON.parse(fs.readFileSync(join(config.directory, 'conflicts', attempts[0] + '.json'), 'utf8'))
    expect(fs.readFileSync(join(world.commits.get(lost.commit)!.dir, 'files/note'), 'utf8')).toBe('older')
    expect(await team.recover()).toEqual([])
    expect(commitCount()).toBe(3)
    expect(drives()).toEqual([])
  })

  it('never publishes a receipt for another branch or resends a commit after losing its reply', async () => {
    const team = await create(), alice = team.forMember('alice')
    world.after = (args, reply) => {
      if (args[1] === 'commit') throw Error('lost reply')
      if (args[0] === 'commit' && args[1] === 'get') return { ...reply, branch: 'unrelated' }
    }
    const result = await say(alice.write({ at: 'demo/note', text: 'saved', ifVersion: null }))
    if ('value' in result) throw Error('unexpected success')
    expect(result.code).toBe('unresolved')
    const restarted = await connect()
    expect(await restarted.recover()).toMatchObject([{ state: 'unresolved', attempt: result.attempt }])
    expect(await alice.look()).toEqual({ kind: 'pieces', pieces: [] })
    world.after = undefined
    expect(await restarted.recover()).toMatchObject([{ state: 'saved', attempt: result.attempt }])
    expect(await text(alice, 'demo/note')).toBe('saved')
    expect(commitCount()).toBe(1)
    for (const query of world.calls.filter(a => a[0] === 'commit' && a[1] === 'get')) {
      expect(query).toEqual(['commit', 'get', 'team/disk', '--branch', 'v-' + result.attempt, '--attempt', result.attempt])
    }
  })
})

describe('CLI calls for one staged save', () => {
  it('checks every word, including both branch origins, the host flags and the exact query', async () => {
    const alice = (await create()).forMember('alice')
    const first = await alice.write({ at: 'demo/note', text: 'old', ifVersion: null })
    const parent = [...world.attempts.values()][0]!.branch
    const cli = vi.spyOn(world, 'run')
    const draft = await alice.open({ piece: 'demo' })
    const source = [...world.spaces.values()][0]!.id
    fs.writeFileSync(join(draft.path, 'note'), 'new')
    let staging = ''
    world.after = (args, response) => {
      if (args[1] === 'mount') staging = String(response.workspace)
    }
    const saved = await alice.save({ work: draft.work, message: '甲 的修改' })
    const version = [...world.attempts.values()].find(row => row.commit === saved.version)!.branch
    const attempt = version.slice(2)
    expect(attempt).toMatch(/^[0-9a-f]{32}$/)
    expect(staging).toMatch(/^host:[0-9a-f]{64}$/)
    expect(staging).not.toBe(source)
    expect(cli.mock.calls.map(([args]) => args)).toEqual([
      ['branch', 'fork', 'team/disk', 'work-' + draft.work, parent, '--at', first.version, '--detail', '--json'],
      ['workspace', 'mount', 'team/disk', 'work-' + draft.work, '--host', '--writable', '--detail', '--json'],
      ['workspace', 'status', source, '--detail', '--json'],
      ['branch', 'fork', 'team/disk', version, parent, '--at', first.version, '--detail', '--json'],
      ['workspace', 'mount', 'team/disk', version, '--host', '--volume-only', '--writable', '--detail', '--json'],
      ['workspace', 'status', source, '--detail', '--json'],
      ['workspace', 'commit', staging, '--attempt', attempt, '--message', 'disk 甲 的修改', '--detail', '--json'],
      ['commit', 'get', 'team/disk', '--branch', version, '--attempt', attempt, '--detail', '--json'],
      ['workspace', 'unmount', staging, '--detail', '--json'],
    ])
    await alice.close({ work: draft.work })
  })

  it('checks an expired commit once on the same live host before publishing, without resubmitting', async () => {
    const team = await create(), alice = team.forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    fs.writeFileSync(join(draft.path, 'note'), 'saved')
    let attempt = ''
    world.after = (a, reply) => {
      if (a[1] !== 'commit') return
      attempt = String(reply.attempt)
      throw Object.assign(Error('deadline'), { code: 'ETIMEDOUT', stderr: '{"error":"Busy"}' })
    }
    const saved = await alice.save({ work: draft.work })
    expect(attempt).toMatch(/^[0-9a-f]{32}$/)
    expect(world.calls.filter(a => a[0] === 'commit')).toEqual([
      ['commit', 'get', 'team/disk', '--branch', 'v-' + attempt, '--attempt', attempt],
    ])
    expect(saved.version).toBe(world.attempts.get('v-' + attempt + ' ' + attempt)!.commit)
    expect(await text(alice, 'demo/note')).toBe('saved')
    expect(await team.recover()).toEqual([])
    expect(commitCount()).toBe(1)
    await alice.close({ work: draft.work })
    expect(drives()).toEqual([])
  })

  it.each(['absent', 'other branch', 'different base', 'same version', 'two parents', 'lookup timed out'] as const)(
    'leaves the original intent when the one deadline lookup cannot confirm it: %s', async failure => {
      const team = await create(), alice = team.forMember('alice')
      const old = await alice.write({ at: 'demo/note', text: 'old', ifVersion: null })
      const draft = await alice.open({ piece: 'demo' })
      fs.writeFileSync(join(draft.path, 'note'), 'new')
      let attempt = ''
      const expired = () => { throw Object.assign(Error('deadline'), { code: 'ETIMEDOUT' }) }
      world.before = a => {
        if (a[1] === 'commit') {
          attempt = a[4]!
          if (failure === 'absent') expired()
        }
      }
      world.after = (a, row) => {
        if (a[1] === 'commit') expired()
        if (a[0] !== 'commit') return
        if (failure === 'lookup timed out') expired()
        if (failure === 'same version') return { ...row, commit: old.version }
        if (failure === 'two parents') return { ...row, second_parent: old.version }
        if (failure === 'different base') return { ...row, parent: '12' + 'a'.repeat(64) }
        return { ...row, branch: 'someone-else' }
      }
      const offset = world.calls.length
      const outcome = await say(alice.save({ work: draft.work }))
      expect(outcome).toMatchObject({ code: 'unresolved', last: old.version, attempt })
      expect(world.calls.slice(offset).filter(a => a[0] === 'commit')).toEqual([
        ['commit', 'get', 'team/disk', '--branch', 'v-' + attempt, '--attempt', attempt],
      ])
      expect(fs.readdirSync(join(config.directory, 'pending'))).toEqual([attempt + '.json'])
      expect(await text(alice, 'demo/note')).toBe('old')
      expect(fs.readFileSync(join(draft.path, 'note'), 'utf8')).toBe('new')
      expect(commitCount()).toBe(2)
      expect(drives()).toEqual(['work rw'])
    })

  it.each(['external signal', 'overflow'] as const)('does not parse incomplete output as a refusal: %s', async how => {
    const alice = (await create()).forMember('alice')
    world.before = a => {
      const failure = how === 'external signal' ? { signal: 'SIGTERM', killed: false } : { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }
      if (a[1] === 'fork') throw Object.assign(Error('incomplete'), failure, { stderr: '{"error":"Busy"}' })
    }
    await expect(alice.open({ piece: 'demo' })).rejects.toMatchObject({ code: 'unresolved' })
    expect(world.calls.some(a => a[0] === 'commit')).toBe(false)
    expect(commitCount()).toBe(0)
  })
})

describe('edits between inspection and opening a path', () => {
  it.each(['unchanged', 'during scan', 'during copy'] as const)('classifies WinFsp EINVAL only with a path change: %s', async when => {
    const alice = (await create()).forMember('alice')
    const draft = await alice.open({ piece: 'demo' })
    const file = join(draft.path, 'note')
    fs.writeFileSync(file, 'draft')
    let reads = 0
    io.onRead = path => {
      if (path !== file) return
      if (++reads === 1 && when === 'during copy') return
      io.onRead = undefined
      if (when !== 'unchanged') {
        fs.renameSync(file, file + '.kept')
        fs.mkdirSync(file)
      }
      throw Object.assign(new Error('invalid argument, read'), { code: 'EINVAL', syscall: 'read' })
    }
    const answer = await say(alice.save({ work: draft.work }))
    expect(answer).toMatchObject(when === 'unchanged'
      ? { name: 'Error', code: 'EINVAL' }
      : { name: 'DiskError', code: 'dirty', paths: ['note'] })
    expect(reads).toBe(when === 'during copy' ? 2 : 1)
    expect(fs.readFileSync(when === 'unchanged' ? file : file + '.kept', 'utf8')).toBe('draft')
    expect(commitCount()).toBe(0)
    expect(drives()).toEqual(['work rw'])
  })

  it.each(['removed', 'now a directory', 'parent replaced', 'moved during copy', 'folder replaced'] as const)(
    'reports only the affected relative path and never commits: %s', async change => {
      const team = await create(), alice = team.forMember('alice')
      const published = await alice.write({ at: 'demo/note', text: 'published', ifVersion: null })
      const draft = await alice.open({ piece: 'demo' })
      const dir = join(draft.path, 'folder'), file = join(dir, 'body')
      fs.mkdirSync(dir)
      fs.writeFileSync(file, 'draft')
      const parent = change === 'folder replaced' || change === 'parent replaced'
      const moved = parent ? dir : file
      let seen = 0
      const changePath = (path: string) => {
        if (path !== moved && (change !== 'parent replaced' || path !== file)) return
        if (++seen === 1 && change === 'moved during copy') return
        io.onRead = io.beforeList = undefined
        fs.renameSync(moved, moved + '.moved')
        if (parent) fs.writeFileSync(dir, 'now a file')
        if (change === 'now a directory') fs.mkdirSync(file)
      }
      if (change === 'folder replaced') io.beforeList = changePath
      else io.onRead = changePath
      const answer = await say(alice.save({ work: draft.work }))
      expect(seen).toBe(change === 'moved during copy' ? 2 : 1)
      expect(answer).toMatchObject({
        name: 'DiskError', code: 'dirty', message: 'dirty', paths: [change === 'folder replaced' ? 'folder' : 'folder/body'],
      })
      expect(commitCount()).toBe(1)
      expect(drives()).toEqual(['work rw'])
      expect(fs.readdirSync(join(config.directory, 'pending'))).toEqual([])
      expect(fs.readFileSync(parent ? join(dir + '.moved', 'body') : file + '.moved', 'utf8')).toBe('draft')
      expect(await text(alice, 'demo/note')).toBe('published')
      expect(await alice.look({ at: 'demo' })).toMatchObject({ version: published.version })
    })
})

it('skips a completed pending record removed after listing while assigning a sequence', async () => {
  const { History } = await import('../../src/disk/history.ts')
  const history = new History(config.directory)
  await fs.promises.mkdir(config.directory)
  await history.initialize()
  const proposal = (digit: string) => {
    const attempt = digit.repeat(32)
    return { member: 'alice', piece: 'demo', order: 1, previous: null, message: 'saved', attempt,
      branch: 'v-' + attempt, base: '32' + 'a'.repeat(64), workspace: 'host:' + '1'.repeat(64) }
  }
  const one = proposal('1'), two = proposal('2')
  await history.begin(one)
  const path = join(config.directory, 'pending', one.attempt + '.json')
  io.afterListing = folder => {
    if (folder !== dirname(path)) return
    io.afterListing = undefined
    fs.unlinkSync(path)
  }
  await history.begin(two)
  expect(io.afterListing).toBeUndefined()
  expect(await history.pending()).toEqual([two])
})
