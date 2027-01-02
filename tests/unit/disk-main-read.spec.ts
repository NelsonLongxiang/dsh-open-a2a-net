// @vitest-environment node
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { Capacity } from '../../src/disk/capacity.ts'
import { fingerprint } from '../../src/disk/changes.ts'
import { nonce, slot, type Intent } from '../../src/disk/history.ts'
import { LayerFS } from '../../src/disk/layerfs.ts'
import { compareTrees, removesFile } from '../../src/disk/main-delta.ts'
import { MainLog, mainRef, type Proposal } from '../../src/disk/main-log.ts'
import { mainRead } from '../../src/disk/main-read.ts'
import * as settings from '../../src/disk/node.ts'
import { digest } from '../../src/disk/outbox.ts'
import { OwnerDisks } from '../../src/disk/owner.ts'
import { compared, mostChanges } from '../../src/disk/publication.ts'
import { parseDiskQuery, readDisk } from '../../src/faces/user-disks.ts'
import { hideSecrets } from '../../src/session-templates.ts'
import { configureOwnerDelegates } from '../../src/superagent/host/owner-proof.ts'

const team = 'dsh/canvas/画板'
const version = (order: number) => '12' + digest(['version', order])
const seed = { branch: 'seed', commit: version(0) }
const author = 'member@source', holder = 'keeper@host'
const tree = (values: Record<string, string>) => new Map(Object.entries(values)
  .map(([name, value]) => [name, value === 'dir' ? value : digest(value)] as const))
const disk = '/__dsh_a2a/user/disk?team=' + encodeURIComponent(team) + '&section='
function query(selection: string) {
  const q = parseDiskQuery('disk', disk + selection)
  if (q.view !== 'disk') throw Error()
  return q
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'disk-main-read-'))
  const directory = join(root, 'disk')
  await mkdir(directory)
  await writeFile(join(directory, 'team.json'), JSON.stringify({ format: 1, team, seed }))
  const log = new MainLog(directory, team, seed)
  await log.prepare()
  const at = (n: number) => join(log.root, 'versions', slot(mainRef), n + '.json')
  const trees = [tree({})]
  let sequence = 0
  const propose = (files: Map<string, string>, base = trees.length - 1, restore?: number) => {
    const id = ++sequence
    return log.add({ proposal: digest(['proposal', id]), proposedAt: 1700000000000 + id,
      proposedBy: author, proposer: digest('seat'), sourceTree: fingerprint(files), team,
      base: { order: base, version: version(base) }, changes: compareTrees(trees[base]!, files),
      source: { member: author, piece: restore === undefined ? 'notes' : 'main',
        version: restore === undefined ? version(id + 100) : version(restore) },
      operation: restore === undefined ? 'publish' : 'restore' })
  }
  function intent(p: Proposal, next: Map<string, string>): Intent {
    const order = trees.length, attempt = nonce()
    return { ...mainRef, order, attempt, branch: 'v-' + attempt, message: 'internal message', workspace: 'host:' + digest(attempt),
      previous: order === 1 ? null : version(order - 1), base: version(order - 1),
      publication: { ...compared(trees.at(-1)!, next), basedOn: version(order - 1),
        accepted: { request: digest('private request'), proposal: p.proposal, changeDigest: p.changeDigest, source: p.source,
          proposedBy: author, acceptedBy: holder, acceptedBySeat: digest('holder'), changes: p.changes,
          ...(p.operation === 'restore' && { restoredFrom: p.source.version }),
          ...(removesFile(p.changes) && { approvedBy: 'private-approval' }) } } }
  }
  async function publish(next: Map<string, string>, p?: Proposal) {
    const proposal = p ?? await propose(next)
    const row = await log.history.publish(intent(proposal, next), version(trees.length))
    trees.push(next)
    return row
  }
  const read = (selection: string) => mainRead(directory, seed, query(selection))
  const image = async () => {
    const entries = (await readdir(directory, { recursive: true })).sort()
    const data = []
    for (const name of entries) if (name.endsWith('.json')) data.push(digest(await readFile(join(directory, name), 'utf8')))
    return digest([entries, data])
  }
  return { log, root, directory, at, read, propose, intent, publish, image }
}

describe('published team main is an owner read, never a signed approval', () => {
  it('recognizes only exact, exclusive selectors on this view', () => {
    expect(query('proposals&proposal=' + digest(1))).toEqual({ view: 'disk', team, section: 'proposals', limit: 20, proposal: digest(1) })
    expect(query('main-history&limit=100&version=' + version(1))).toMatchObject({ section: 'main-history', version: version(1) })
    for (const bad of ['proposals&proposal=x', 'proposals&proposal=' + version(1), 'proposals&prefix=private',
      'proposals&version=' + version(0), 'proposals&proposal=' + digest(2) + '&proposal=' + digest(1),
      'main-history&proposal=' + digest(2), 'main-history&version=' + digest(1), 'main-history&version=latest',
      'main-history&version=' + version(2) + '&version=' + version(2), 'main-history&act=accept',
      'versions&version=' + version(0), 'files&proposal=' + digest(1)]) expect(() => query(bad), bad).toThrow('invalid')
  })

  it('returns just outstanding requests and a public explanation, sorted by proposal time', async () => {
    const f = await fixture()
    await f.publish(tree({ a: '1', b: '2' }))
    const disjoint = await f.propose(tree({ c: '3' }), 0)
    const clash = await f.propose(tree({ a: '2' }), 0)
    const drop = await f.propose(tree({ a: '1' }))
    const closed = await f.propose(tree({ d: '4' }))
    await f.log.reject(digest(0), closed.proposal, holder, version(1), 'private reason')
    const before = await f.image()
    const result = await f.read('proposals')
    expect(result).toMatchObject({ currentMain: version(1), revision: 1, brokenAt: null, unsettled: false, incomplete: false,
      items: [
        { proposal: drop.proposal, proposedBy: author, proposedAt: drop.proposedAt, operation: 'publish',
          baseMain: version(1), baseOrder: 1, changeCount: 1, needsApproval: true, assessment: 'approval-required' },
        { proposal: clash.proposal, assessment: 'conflict' }, { proposal: disjoint.proposal, assessment: 'no-conflict' },
      ] })
    const detail = await f.read('proposals&proposal=' + drop.proposal)
    expect(detail).toMatchObject({ assessment: 'approval-required', items: [{ path: 'b', kind: 'deleted', type: 'file' }] })
    expect((await f.read('proposals&proposal=' + clash.proposal)).items)
      .toEqual([{ path: 'a', kind: 'added', type: 'file', conflict: true }])
    await expect(f.read('proposals&proposal=' + closed.proposal)).rejects.toThrow('not-found')
    const text = JSON.stringify([result, detail, await f.read('main-history')])
    for (const secret of [drop.changeDigest, drop.proposer, drop.sourceTree, drop.source.version, digest('private request'),
      'workspace', 'private reason', 'sourceTree', 'internal message', 'approvedBy', 'acceptedBySeat', 'proposer', 'canAccept'])
      expect(text).not.toContain(secret)
    expect(await f.image()).toBe(before)
  })

  it('checks all intervening revisions for a proposal but reports only net rollback changes', async () => {
    const f = await fixture()
    await f.publish(tree({ same: 'before', old: 'name', changed: 'first' }))
    const proposal = await f.propose(tree({ same: 'member', old: 'name', changed: 'first' }))
    await f.publish(tree({ same: 'other', old: 'name', changed: 'first' }))
    await f.publish(tree({ same: 'before', extra: 'name', changed: 'last' }))
    expect(await f.read('proposals&proposal=' + proposal.proposal)).toMatchObject({ assessment: 'conflict',
      items: [{ path: 'same', conflict: true }] })
    expect(await f.read('main-history')).toMatchObject({ revision: 3, currentMain: version(3), items: [
      { order: 3, version: version(3), previous: version(2), acceptedAt: expect.any(Number), proposedBy: author, acceptedBy: holder },
      { order: 2, previous: version(1) }, { order: 1, previous: seed.commit }, { order: 0, previous: null },
    ] })
    const back = await f.read('main-history&version=' + version(1))
    expect(back).toMatchObject({ revision: 3, order: 1, version: version(1), changeCount: 3, needsApproval: true,
      assessment: 'approval-required', incomplete: false })
    expect(back.items).toEqual([{ path: 'changed', type: 'file', kind: 'modified' },
      { path: 'extra', type: 'file', kind: 'deleted' }, { path: 'old', type: 'file', kind: 'added' }])
    expect(await f.read('main-history&version=' + version(3))).toMatchObject({ items: [], changeCount: 0, needsApproval: false })
    await expect(f.read('main-history&version=' + version(7))).rejects.toThrow('not-found')
  })

  it('uses reviewed changes beyond the truncated summary and binds cursors to target, list and main', async () => {
    const f = await fixture()
    const many = tree(Object.fromEntries(Array.from({ length: mostChanges + 4 }, (_, i) => ['p' + i, 'v'])))
    const first = await f.publish(many)
    expect(first.publication?.changes).toHaveLength(mostChanges)
    const changing = new Map(many).set('added', digest('new')).set('more', digest('v2'))
    const a = await f.propose(changing)
    const b = await f.propose(changing)
    const one = 'proposals&limit=1&proposal=' + a.proposal
    const p = await f.read(one)
    expect(p.nextCursor).toMatch(/^[a-f0-9]{64}$/)
    expect((await f.read(one + '&cursor=' + p.nextCursor)).items).toEqual([{ path: 'more', type: 'file', kind: 'added' }])
    for (const other of ['proposals', 'main-history', 'proposals&proposal=' + b.proposal])
      await expect(f.read(other + '&cursor=' + p.nextCursor)).rejects.toThrow('invalid')
    const target = 'main-history&version=' + version(0) + '&limit=100'
    const back = await f.read(target)
    expect(back).toMatchObject({ changeCount: mostChanges + 4, incomplete: false })
    const second = await f.read(target + '&cursor=' + back.nextCursor)
    const last = await f.read(target + '&cursor=' + second.nextCursor)
    expect([...back.items, ...second.items, ...last.items]).toEqual([...many.keys()].sort().map(path =>
      ({ path, kind: 'deleted', type: 'file' })))
    expect(last.nextCursor).toBeNull()
    await expect(f.read('main-history&version=' + version(1) + '&cursor=' + back.nextCursor)).rejects.toThrow('invalid')
    await f.publish(new Map(many).set('next', digest('extra')))
    await expect(f.read(one + '&cursor=' + p.nextCursor)).rejects.toThrow('invalid')
    await expect(f.read(target + '&cursor=' + back.nextCursor)).rejects.toThrow('invalid')
  })

  it('handles shared new directories without reporting a duplicate directory change or conflict', async () => {
    const f = await fixture()
    const p = await f.propose(tree({ shared: 'dir', 'shared/b': 'b' }))
    await f.publish(tree({ shared: 'dir', 'shared/a': 'a' }))
    expect(await f.read('proposals&proposal=' + p.proposal)).toMatchObject({ assessment: 'no-conflict' })
    await f.publish(tree({ shared: 'dir', 'shared/a': 'a', 'shared/b': 'b' }), p)
    expect((await f.read('main-history&version=' + version(1))).items)
      .toEqual([{ path: 'shared/b', type: 'file', kind: 'deleted' }])
    expect((await f.read('main-history&version=' + version(0))).items[0])
      .toEqual({ path: 'shared', type: 'directory', kind: 'deleted' })
  })

  it('flags a restore that lost its main pin even if all new names are disjoint', async () => {
    const f = await fixture()
    await f.publish(tree({ original: '1' }))
    const restore = await f.propose(tree({}), 1, 0)
    expect(await f.read('proposals&proposal=' + restore.proposal)).toMatchObject({ assessment: 'approval-required' })
    await f.publish(tree({ original: '1', other: 'new' }))
    expect(await f.read('proposals&proposal=' + restore.proposal)).toMatchObject({ operation: 'restore', assessment: 'conflict',
      needsApproval: true, items: [{ path: 'original', kind: 'deleted' }] })
  })

  it('leaves unconfirmed publication pending and does not call an unknown result a conflict', async () => {
    const f = await fixture()
    const files = tree({ a: '1' })
    const p = await f.propose(files)
    await f.log.history.begin(f.intent(p, files))
    const before = await f.image()
    expect(await f.read('proposals')).toMatchObject({ unsettled: true, items: [{ proposal: p.proposal, assessment: 'unknown' }] })
    expect(await f.read('main-history&version=' + version(0))).toMatchObject(
      { unsettled: true, incomplete: true, assessment: 'unknown', changeCount: null })
    expect(await f.image()).toBe(before)
  })

  it.each(['absent', 'malformed', 'wrong predecessor', 'huge order'])('keeps the other readable rows for %s', async problem => {
    const f = await fixture()
    await f.publish(tree({ a: '1' }))
    await f.publish(tree({ a: '2' }))
    await f.publish(tree({ a: '3' }))
    const p = await f.propose(tree({ a: '4' }), 1)
    const middle = f.at(2)
    if (problem === 'absent') await rename(middle, middle + '.part')
    if (problem === 'malformed') await writeFile(middle, '{')
    if (problem === 'wrong predecessor') {
      const row = JSON.parse(await readFile(middle, 'utf8'))
      row.previous = row.publication.basedOn = version(9)
      await writeFile(middle, JSON.stringify(row))
    }
    if (problem === 'huge order') await writeFile(f.at(Number.MAX_SAFE_INTEGER), '{}')
    const before = await f.image()
    const later = problem === 'huge order'
    const result = await f.read('main-history&limit=1')
    expect(result).toMatchObject({ incomplete: true, brokenAt: later ? 4 : 2,
      revision: later ? null : 3, currentMain: later ? null : version(3), items: [{ order: 3 }] })
    const rest = await f.read('main-history&cursor=' + result.nextCursor)
    expect(rest.items).toContainEqual(expect.objectContaining({ order: 1, version: version(1) }))
    expect(rest.items.at(-1)).toEqual({ order: 0, version: version(0), previous: null })
    expect(await f.read('main-history&version=' + version(1))).toMatchObject(
      { incomplete: true, assessment: 'unknown', changeCount: null, items: [] })
    expect(await f.read('proposals&proposal=' + p.proposal)).toMatchObject({ incomplete: true, assessment: 'unknown' })
    expect(await f.image()).toBe(before)
  })

  it('does not invent a current revision from the last surviving older row', async () => {
    const f = await fixture()
    await f.publish(tree({ a: 'first' }))
    await f.publish(tree({ a: 'second' }))
    await writeFile(f.at(2), 'null')
    expect(await f.read('main-history')).toMatchObject({ incomplete: true, revision: null, currentMain: null, brokenAt: 2,
      items: [{ order: 1 }, { order: 0 }] })
  })

  it('withholds a rollback diff on a mismatched content fingerprint and omits bad proposal records', async () => {
    const f = await fixture()
    const row = await f.publish(tree({ a: '1' }))
    row.publication!.tree = digest('unrelated')
    await writeFile(f.at(1), JSON.stringify(row))
    expect(await f.read('main-history&version=' + version(0))).toMatchObject({ changeCount: null, assessment: 'unknown', incomplete: true })
    const p = await f.propose(tree({ '.env': 'private' }))
    await f.propose(tree({ ok: '1' }))
    await writeFile(join(f.log.root, 'proposals', digest('bad') + '.json'), '{')
    const list = await f.read('proposals')
    expect(list.incomplete).toBe(true)
    expect(list.items).toHaveLength(1)
    await expect(f.read('proposals&proposal=' + p.proposal)).rejects.toThrow('not-found')
    expect(JSON.stringify(list)).not.toContain('.env')
  })

  it('uses a proposal beyond the surviving tail for every page, detail and rollback preview', async () => {
    const f = await fixture()
    const lost = await f.publish(tree({ a: '1' }))
    const earlier = lost.publication!.accepted!.proposal
    await f.propose(tree({ a: '1', b: '2' }))
    const other = await f.propose(tree({ c: '3' }), 0)
    await rename(f.at(1), f.at(1) + '.part')
    const before = await f.image()
    const status = { revision: null, currentMain: null, brokenAt: 1, incomplete: true }
    const page = await f.read('proposals&limit=1')
    expect(page).toMatchObject({ ...status, items: [{ proposal: other.proposal, assessment: 'unknown' }] })
    expect(page.nextCursor).toMatch(/^[a-f0-9]{64}$/)
    expect(await f.read('proposals&cursor=' + page.nextCursor)).toMatchObject({ ...status,
      items: [{ assessment: 'unknown' }, { proposal: earlier, assessment: 'unknown' }] })
    expect(await f.read('proposals&proposal=' + earlier)).toMatchObject({ ...status, assessment: 'unknown' })
    expect(await f.read('main-history')).toMatchObject({ ...status, items: [{ order: 0 }] })
    expect(await f.read('main-history&version=' + seed.commit)).toMatchObject(
      { ...status, assessment: 'unknown', changeCount: null, needsApproval: null })
    expect(await f.image()).toBe(before)
  })

  it('retains earlier revisions but never calls them current after a lost tail', async () => {
    const f = await fixture()
    await f.publish(tree({ a: '1' }))
    await f.publish(tree({ a: '2' }))
    const p = await f.propose(tree({ a: '3' }))
    await f.log.reject(digest('reject'), p.proposal, holder, version(2), 'declined')
    await rename(f.at(2), f.at(2) + '.part')
    expect(await f.read('main-history')).toMatchObject({ brokenAt: 2, revision: null,
      incomplete: true, currentMain: null, items: [{ order: 1 }, { order: 0 }] })
    expect(await f.read('proposals')).toMatchObject({ brokenAt: 2, incomplete: true, items: [{ assessment: 'unknown' }] })
    await expect(f.read('proposals&proposal=' + p.proposal)).rejects.toThrow('not-found')
  })

  it.each(['malformed', 'digest', 'shape'])('distinguishes a %s proposal from a missing proposal', async problem => {
    const f = await fixture()
    const p = await f.propose(tree({ a: '1' }))
    const file = join(f.log.root, 'proposals', p.proposal + '.json')
    const { changeDigest, ...details } = p
    const broken = { ...details, proposedAt: 0 }
    const data = problem === 'malformed' ? '{' : JSON.stringify({ ...broken,
      changeDigest: problem === 'digest' ? changeDigest : digest(broken) })
    await writeFile(file, data)
    const before = await f.image()
    expect(await f.read('proposals')).toMatchObject({ incomplete: true, items: [] })
    await expect(f.read('proposals&proposal=' + p.proposal)).rejects.toThrow('unavailable')
    await expect(f.read('proposals&proposal=' + digest('not present'))).rejects.toThrow('not-found')
    expect(await f.image()).toBe(before)
  })

  it('never lists decided requests when the rejection directory is unavailable', async () => {
    const f = await fixture()
    const p = await f.propose(tree({ a: '1' }))
    await f.log.reject(digest('rejected'), p.proposal, holder, seed.commit, 'no')
    await rename(join(f.log.root, 'rejected'), join(f.root, 'aside'))
    await expect(f.read('proposals')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires the pending directory for a settled answer', async () => {
    const f = await fixture()
    await f.propose(tree({ a: '1' }))
    await rename(join(f.log.root, 'pending'), join(f.root, 'aside'))
    expect(await f.read('proposals')).toMatchObject({ unsettled: true, items: [{ assessment: 'unknown' }] })
    expect(await f.read('main-history&version=' + seed.commit)).toMatchObject(
      { unsettled: true, incomplete: true, assessment: 'unknown', changeCount: null })
  })

  it('checks both the version and order of a proposal base', async () => {
    const f = await fixture()
    await f.publish(tree({ a: '1' }))
    const p = await f.propose(tree({ a: '1', b: '2' }))
    const { changeDigest: _, ...details } = p
    const row = { ...details, base: { version: version(0), order: 1 } }
    await writeFile(join(f.log.root, 'proposals', p.proposal + '.json'), JSON.stringify({ ...row, changeDigest: digest(row) }))
    expect(await f.read('proposals&proposal=' + p.proposal)).toMatchObject({ assessment: 'unknown' })
  })

  it.each(['restoredFrom', 'version', 'proposal'])('rejects a wrong restore target or repeated identity (%s)', async field => {
    const f = await fixture()
    const first = await f.publish(tree({ a: '1' }))
    const p = await f.propose(tree({}), 1, 0)
    const second = await f.publish(tree({}), p)
    const decision = second.publication!.accepted!
    if (field === 'restoredFrom') decision.restoredFrom = version(1)
    if (field === 'version') second.commit = first.commit
    if (field === 'proposal') decision.proposal = first.publication!.accepted!.proposal
    await writeFile(f.at(2), JSON.stringify(second))
    expect(await f.read('main-history')).toMatchObject({ incomplete: true, brokenAt: 2,
      revision: null, currentMain: null, items: [{ order: 1 }, { order: 0 }] })
  })

  it('treats an unrecognized file as an uncertain whole directory without hiding valid rows', async () => {
    const f = await fixture()
    await f.publish(tree({ a: '1' }))
    await writeFile(join(f.log.root, 'versions', slot(mainRef), 'note.txt'), 'not a version')
    expect(await f.read('main-history')).toMatchObject({ incomplete: true, brokenAt: 1,
      revision: null, currentMain: null, items: [{ order: 1 }, { order: 0 }] })
  })

  it('reads only undecided proposal bodies when all older decisions were accepted', async () => {
    const f = await fixture()
    const first = await f.publish(tree({ a: 'a' }))
    const open = await f.propose(tree({ b: 'b' }))
    const look = vi.spyOn(MainLog.prototype, 'proposal')
    try {
      expect((await f.read('proposals')).items).toHaveLength(1)
      expect(look.mock.calls).toEqual([[open.proposal]])
      await expect(f.read('proposals&proposal=' + first.publication!.accepted!.proposal)).rejects.toThrow('not-found')
      expect(look).toHaveBeenCalledTimes(1)
    } finally { look.mockRestore() }
  })

  it('preserves a gap at order one across pagination without numbering later versions again', async () => {
    const f = await fixture()
    await f.publish(tree({ a: '1' }))
    await f.publish(tree({ a: '2' }))
    await rename(f.at(1), f.at(1) + '.part')
    expect(await f.read('main-history')).toMatchObject({ revision: 2, brokenAt: 1, incomplete: true,
      items: [{ order: 2, version: version(2), previous: version(1) }, { order: 0, previous: null }] })
  })

  it('rejects a stale list cursor after a decision even if the main pin did not change', async () => {
    const f = await fixture()
    const a = await f.propose(tree({ left: '1' }))
    await f.propose(tree({ right: '2' }))
    const list = await f.read('proposals&limit=1')
    expect(list.nextCursor).toMatch(/^[a-f0-9]{64}$/)
    await f.log.reject(digest(1), a.proposal, holder, seed.commit, 'closed')
    await expect(f.read('proposals&cursor=' + list.nextCursor)).rejects.toThrow('invalid')
  })

  it('withholds names that require redaction and keeps their unseen changes indeterminate', async () => {
    const f = await fixture()
    const path = 'password=example-only1.txt'
    expect(hideSecrets(path)).not.toBe(path)
    const p = await f.propose(tree({ [path]: 'sample', 'ordinary.txt': '1' }))
    const list = await f.read('proposals')
    const detail = await f.read('proposals&proposal=' + p.proposal)
    expect(list).toMatchObject({ incomplete: true, items: [{ assessment: 'unknown', changeCount: 2 }] })
    expect(detail).toMatchObject({ incomplete: true, assessment: 'unknown', items: [{ path: 'ordinary.txt' }] })
    expect(JSON.stringify([list, detail])).not.toContain(path)
  })

  it('serves both sections over the existing GET, with a second owner proof and an opaque audit target', async () => {
    const f = await fixture()
    const offer = await f.propose(tree({ 'proposal-name.txt': 'hello' }))
    const file = join(f.root, 'owner.json')
    await writeFile(file, JSON.stringify({ on: true, teams: { [team]: { ownerRead: true } } }))
    const bind = vi.spyOn(settings, 'binding').mockReturnValue({ executable: 'never', directory: f.directory })
    const lines: object[] = []
    let valid = true, audit = true, checks = 0
    const server = createServer()
    try {
      configureOwnerDelegates({
        check: token => {
          checks++
          if (token === 'revoke' && checks > 1) return { ok: false, reason: 'revoked' }
          return { ok: true, id: token, name: 'reader', scope: token === 'other' ? ['session.files'] : ['disk.read'] }
        },
        audit: (_, __, row) => { lines.push(row!); return audit },
      })
      const handle = readDisk('disk', new OwnerDisks(file, new Capacity()), () => ({
        browserPeer: { id: 'owner' }, admit: () => ({ peer: { id: 'different' } }),
      }), () => undefined, () => valid)
      server.on('request', (req, res) => { void handle(req, res) })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening', { signal: AbortSignal.timeout(3500) })
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
      const get = async (suffix: string, token = 'disk', method = 'GET') => {
        checks = 0
        const response = await fetch(origin + disk + suffix, { method, signal: AbortSignal.timeout(3500), redirect: 'error',
          headers: { connection: 'close', 'x-dsh-owner-delegate': token } })
        return { status: response.status, body: await response.json() }
      }
      const before = await f.image()
      const detail = 'proposals&proposal=' + offer.proposal
      expect(await get(detail)).toMatchObject({ status: 200, body: { ok: true, team, section: 'proposals',
        currentMain: seed.commit, proposal: offer.proposal, items: [{ path: 'proposal-name.txt', kind: 'added' }] } })
      expect(await get('main-history')).toMatchObject({ status: 200, body: { revision: 0, items: [{ version: seed.commit }] } })
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({ action: 'disk.read', outcome: 'ok', view: 'disk', target: digest(query(detail)) })
      expect((await get(detail, 'other')).status).toBe(403)
      expect((await get(detail, 'disk', 'POST')).status).toBe(405)
      expect((await get('main-history&proposal=' + offer.proposal)).status).toBe(400)
      expect(await get(detail, 'revoke')).toEqual({ status: 404, body: { ok: false, code: 'not-found' } })
      audit = false
      expect(await get(detail)).toEqual({ status: 503, body: { ok: false, code: 'audit' } })
      valid = false
      expect((await get(detail)).status).toBe(404)
      for (const secret of [team, author, offer.proposal, 'proposal-name.txt']) expect(JSON.stringify(lines)).not.toContain(secret)
      expect(await f.image()).toBe(before)
      valid = true
      audit = true
      const bad = digest('damaged')
      await writeFile(join(f.log.root, 'proposals', bad + '.json'), '{')
      const damaged = 'proposals&proposal=' + bad
      expect(await get(damaged)).toEqual({ status: 503, body: { ok: false, code: 'unavailable' } })
      expect(lines.at(-1)).toMatchObject({ outcome: 'unavailable', target: digest(query(damaged)) })
      expect(await get(damaged, 'revoke')).toEqual({ status: 404, body: { ok: false, code: 'not-found' } })
      expect(await get('proposals&proposal=' + digest('absent'))).toEqual({ status: 404, body: { ok: false, code: 'not-found' } })
      expect(JSON.stringify(lines)).not.toContain(bad)
    } finally {
      configureOwnerDelegates(undefined)
      bind.mockRestore()
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('honors explicit owner consent, revocation and cache isolation without starting LayerFS', async () => {
    const f = await fixture()
    const file = join(f.root, 'config.json')
    const set = (policy: object) => writeFile(file, JSON.stringify({ on: true, teams: { [team]: policy } }))
    const disks = new OwnerDisks(file, new Capacity())
    const mount = vi.spyOn(LayerFS.prototype, 'internal').mockRejectedValue(new Error('must not mount'))
    const bind = vi.spyOn(settings, 'binding').mockReturnValue({ executable: 'never', directory: f.directory })
    try {
      await set({ ownerRead: 'true' })
      await expect(disks.session(undefined).read(query('main-history'))).rejects.toThrow('not-found')
      expect(bind).not.toHaveBeenCalled()
      await set({ ownerRead: true })
      const session = disks.session(undefined)
      const before = await f.image()
      expect(await session.read(query('main-history'))).toMatchObject({ team, section: 'main-history', currentMain: seed.commit,
        items: [{ order: 0 }], incomplete: false })
      expect(await session.read(query('proposals'))).toMatchObject({ section: 'proposals', items: [], incomplete: false })
      await set({ ownerRead: false })
      await expect(session.read(query('proposals'))).rejects.toThrow('not-found')
      await set({ ownerRead: true, authority: { key: 'test-owner', origin: 'http://localhost' } })
      for (const section of ['main-history', 'proposals'])
        await expect(disks.session(undefined).read(query(section))).rejects.toThrow('not-found')
      expect(mount).not.toHaveBeenCalled()
      expect(await f.image()).toBe(before)
    } finally { bind.mockRestore(); mount.mockRestore() }
  })
})
