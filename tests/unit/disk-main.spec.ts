// @vitest-environment node
/** Exercise real signed-action semantics, history and recovery. Only the LayerFS CLI is a folder-backed fixture. */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { browserOwnerProof } from '../../src/superagent/host/owner-proof.ts'
import { diskMainOwner, localOwnerId, type DiskOwnerAction } from '../../src/faces/disk-main.ts'
import { existsSync, linkSync, statSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { World } from '../fixtures/disk-cli.ts'
import { DiskNode } from '../../src/disk/node.ts'
import { Replica } from '../../src/disk/replica.ts'
import { addressOf } from '../../src/terminal/protocol.ts'
import { drafts } from '../../src/disk/drafts.ts'
import { copyCloseIndex } from '../../src/disk/requests.ts'
import { empty, fingerprint } from '../../src/disk/changes.ts'
import { digest } from '../../src/disk/outbox.ts'
import { parseAction, type Principal } from '../../src/disk/protocol.ts'
import { seat, type MainRoster, type OwnerAction } from '../../src/disk/main-roles.ts'

const io = vi.hoisted(() => ({ world: undefined as World | undefined }))
// World backs the Windows CLI with ordinary folders. Only the synchronous
// adapter constructor needs a Windows platform, even on the CI runners.
vi.mock('../../src/disk/layerfs.ts', async original => {
  const real = await original<typeof import('../../src/disk/layerfs.ts')>()
  class FixtureLayerFS extends real.LayerFS {
    constructor(exe: string, home: string) {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
        super(exe, home)
      } finally {
        Object.defineProperty(process, 'platform', platform)
      }
    }
  }
  return { ...real, LayerFS: FixtureLayerFS }
})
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
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof import('node:fs/promises')>()
  return { ...real, default: real, readdir: (root: string, ...args: never[]) => real.readdir(io.world?.local(root) ?? root, ...args) }
})

const team = 'dsh/canvas/trial'
const person = 'project-owner'
const member = (handle: string) => ({ handle, publicKey: handle + '-key' })
const a = member('a'), b = member('b'), c = member('c')
const members = [a, b, c]
let directory: string, world: World, roster: MainRoster, node: DiskNode
// Owner evidence is a test capability for one exact command. No member action carries this object.
let approved: OwnerAction | undefined
function start() {
  return new DiskNode({
    binding: id => id !== team ? undefined : { directory, executable: join(directory, 'layerfs.exe') },
    members: (id, who) => team === id && members.find(m => m.handle === who.handle && m.publicKey === who.publicKey)
      ? members.map(m => m.handle) : undefined,
    main: {
      roster: id => id === team ? roster : undefined,
      enrolled: (id, holder) => team === id && members.some(m => m.handle === holder.handle && seat(m).binding === holder.binding),
      async confirm(request, evidence) {
        if (approved && approved === evidence && JSON.stringify(approved) === JSON.stringify(request)) {
          approved = undefined
          return person
        }
      },
    },
  })
}
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'main-'))
  io.world = world = new World(root)
  directory = join(root, 'team')
  roster = { lead: seat(c), projectOwner: person }
  approved = undefined
  node = start()
})

async function ask(who: Principal, act: string, fields: Record<string, unknown> = {}, requestId: string = randomUUID()) {
  const action = parseAction({ act, team, requestId, ...fields })
  if (!action) throw Error('invalid test action ' + act)
  return node.request(who, action)
}

async function ok(who: Principal, act: string, fields: Record<string, unknown> = {}, id?: string) {
  const reply = await ask(who, act, fields, id)
  expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true, caller: who.handle, act })
  if (!reply.ok) throw Error(reply.code)
  return reply as Record<string, any>
}
const open = (who: Principal, piece = 'patch') => ok(who, 'open', { piece })
async function save(who: Principal, work: string) {
  const saved = await ok(who, 'save', { work })
  await ok(who, 'close', { work })
  return saved
}
const publish = (who: Principal, { piece, version }: Record<string, any>) => ok(who, 'publish', { piece, version })
const accept = (proposal: string, id?: string) => ok(c, 'accept', { proposal }, id)
const write = (who: Principal, path: string, text: string, ifVersion: string | null = null) =>
  ok(who, 'write', { at: path, text, ifVersion })
const contents = (path: string, name: string) => readFileSync(join(path, name), 'utf8')
const count = () => world.calls.filter(([a, b]) => a === 'workspace' && b === 'commit').length
async function confirm(p: Record<string, any>, expectedMain: string) {
  const action: OwnerAction = { team, act: 'approve-delete', proposal: p.proposal, expectedMain, changeDigest: p.changeDigest }
  approved = action
  return node.decideMain(action, approved)
}

describe('draft observation after retiring a guest checkout', () => {
  const observe = () => drafts(directory, null, true)
  async function checkout() {
    const replica = new Replica()
    const authority = digest('paired-authority')
    const config = { directory, authority, executable: join(directory, 'layerfs.exe'), admitted: () => true }
    const work = randomUUID().replaceAll('-', '')
    const journal = join(directory, 'open', work + '.copy')
    const lease = join(directory, 'open', work + '.json')
    const caller = b.handle
    const blank = fingerprint(empty())
    const openId = randomUUID()
    const opened = await replica.request(config, b, { act: 'open', team, piece: 'beta-clash', requestId: openId },
      async () => ({ ok: true, act: 'open', caller, team, requestId: openId, work, openedFrom: '1'.repeat(66),
        version: null, files: { before: blank, after: blank, entries: [] } }))
    expect(opened.ok, JSON.stringify(opened)).toBe(true)
    if (!opened.ok || typeof opened.path !== 'string') throw Error('missing fixture drive')
    const path = opened.path
    const saveId = randomUUID(), requestId = randomUUID()
    const ticket = join(directory, 'requests', digest([team, caller, requestId]))
    const close = (confirmed = true, actor = caller) => replica.request(config, b, { act: 'close', team, work, requestId },
      async () => ({ ok: true, act: 'close', caller: actor, team, requestId, closed: confirmed }))
    const save = async () => {
      writeFileSync(join(path, 'text.md'), '原样重提')
      const answer = await replica.request(config, b, { act: 'save', team, requestId: saveId, work },
        async transfer => ({ ok: true, act: 'save', caller, team, requestId: saveId,
          ...(transfer && 'inspect' in transfer ? { unseen: true } : { version: '2'.repeat(66) }) }))
      expect(answer).toMatchObject({ ok: true, version: '2'.repeat(66) })
    }
    return { work, lease, journal, saveReceipt: journal + '.' + saveId, ticket, close, save, config, path }
  }

  it('never sends a second shipment if a restarted guest hears unseen after sending', async () => {
    const { work, path, config, journal } = await checkout()
    writeFileSync(join(path, 'note'), 'sent just once')
    const action = { act: 'save' as const, team, requestId: randomUUID(), work }
    let sends = 0
    const deliver = () => new Replica().request(config, b, action, async transfer => {
      if (transfer && 'inspect' in transfer) return { ...action, ok: true, caller: b.handle, unseen: true }
      sends++
      throw Error('reply lost')
    })
    const pending = { code: 'pending', pendingId: action.requestId, delivery: 'uncertain' }
    expect(await deliver()).toMatchObject(pending)
    const frozen = readFileSync(journal)
    const part = journal + '.' + 'c'.repeat(32) + '.part'
    linkSync(journal, part)
    expect(await deliver()).toMatchObject(pending)
    expect(sends).toBe(1)
    expect(existsSync(part)).toBe(false)
    expect(readFileSync(journal)).toEqual(frozen)
    world.kill()
  })

  it('confirms the closed guest copy after an explicit save and retains both journal and receipt', async () => {
    const edit = await checkout()
    await edit.save()
    const before = [readFileSync(edit.journal), readFileSync(edit.saveReceipt)]
    expect(await edit.close()).toMatchObject({ ok: true, closed: true, version: '2'.repeat(66) })
    expect(world.spaces.size).toBe(0)
    expect(readdirSync(join(directory, 'open')).sort()).toEqual([edit.journal, edit.saveReceipt]
      .map(p => basename(p)).sort())
    const calls = world.calls.length
    expect(await observe()).toEqual({ entries: [], incomplete: false })
    expect(world.calls).toHaveLength(calls)
    expect([readFileSync(edit.journal), readFileSync(edit.saveReceipt)]).toEqual(before)
  })

  it('also confirms an unedited copy, leaving the local reader independent of a live service', async () => {
    const edit = await checkout()
    expect(await edit.close()).toMatchObject({ ok: true, closed: true, version: null })
    expect(await observe()).toEqual({ entries: [], incomplete: false })
    expect(await drafts(directory, null, false)).toEqual({ entries: [], incomplete: true })
  })

  it('keeps an orphan unknown when the lease disappears without a close', async () => {
    const edit = await checkout()
    unlinkSync(edit.lease)
    expect(await observe()).toEqual({ entries: [], incomplete: true })
    expect(world.spaces.size).toBe(1)
  })

  it('will not retire a lease on an unconfirmed answer from the authority', async () => {
    const edit = await checkout()
    expect(await edit.close(false)).toMatchObject({ ok: false, code: 'unresolved' })
    expect(world.spaces.size).toBe(1)
    expect(await observe()).toMatchObject({ incomplete: true,
      entries: [{ id: 'workspace' + edit.work, item: { source: 'workspace', state: 'unknown', member: b.handle, piece: 'beta-clash' } }] })
    expect(readdirSync(join(directory, 'requests')).some(n => n.endsWith('.closed'))).toBe(false)
  })

  it('does not close on an answer belonging to another member', async () => {
    const edit = await checkout()
    expect(await edit.close(true, a.handle)).toMatchObject({ ok: false, code: 'unresolved' })
    expect(world.spaces.size).toBe(1)
    expect(readdirSync(join(directory, 'requests')).some(n => n.endsWith('.closed'))).toBe(false)
  })

  it('does not use a receipt replay to reconstruct missing local release evidence', async () => {
    const edit = await checkout()
    const result = await edit.close()
    expect(result).toMatchObject({ ok: true, closed: true })
    const before = world.calls.length
    unlinkSync(copyCloseIndex(directory, edit.work))
    expect(await edit.close()).toEqual(result)
    expect(await observe()).toEqual({ entries: [], incomplete: true })
    expect(world.calls).toHaveLength(before)
  })

  it('keeps a second live checkout visible next to a retired one', async () => {
    const first = await checkout()
    expect(await first.close()).toMatchObject({ ok: true, closed: true })
    const second = await checkout()
    expect(await observe()).toMatchObject({ entries: [{ id: 'workspace' + second.work,
      item: { state: 'unknown', member: b.handle } }], incomplete: true })
    expect(await second.close()).toMatchObject({ ok: true, closed: true })
    expect(await observe()).toEqual({ entries: [], incomplete: false })
  })

  it('does not certify a local Busy after the remote checkout has retired', async () => {
    const edit = await checkout()
    world.before = args => { if (args[1] === 'unmount') World.fail('Busy') }
    expect(await edit.close()).toMatchObject({ ok: false, code: 'busy' })
    expect(world.spaces.size).toBe(1)
    expect(readdirSync(join(directory, 'requests')).some(n => n.endsWith('.closed'))).toBe(false)
    expect(await observe()).toMatchObject({ incomplete: true,
      entries: [{ id: 'workspace' + edit.work, item: { source: 'workspace', state: 'unknown', member: b.handle, piece: 'beta-clash' } }] })
  })

  it.each(['journal', 'pointer', 'intent', 'receipt', 'version', 'holder', 'pending', 'authority', 'closed'] as const)(
    'a missing or inconsistent %s cannot hide a retained journal', async change => {
      const edit = await checkout()
      await edit.save()
      expect(await edit.close()).toMatchObject({ ok: true, closed: true })
      const pointer = copyCloseIndex(directory, edit.work)
      const receipt = edit.ticket + '.json'
      const patch = (path: string, fields: object) =>
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...fields }))
      switch (change) {
        case 'journal': unlinkSync(edit.journal); break
        case 'pointer': unlinkSync(pointer); break
        case 'intent': patch(edit.ticket + '.intent', { match: 'f'.repeat(64) }); break
        case 'receipt': unlinkSync(receipt); break
        case 'version': patch(edit.journal, { version: '3'.repeat(66) }); break
        case 'holder': patch(edit.journal, { holder: '4'.repeat(64) }); break
        case 'pending': patch(edit.journal, { pending: { sent: true } }); break
        case 'authority': patch(join(directory, 'team.json'), { cache: digest('other') }); break
        case 'closed': patch(receipt, { closed: false }); break
      }
      const before = world.calls.length
      expect(await observe()).toEqual({ entries: [], incomplete: true })
      expect(world.calls).toHaveLength(before)
    })

  it('rejects a different closed checkout index even on the same team, member and version', async () => {
    const first = await checkout()
    expect(await first.close()).toMatchObject({ ok: true, closed: true })
    const second = await checkout()
    expect(await second.close()).toMatchObject({ ok: true, closed: true })
    expect(await observe()).toEqual({ entries: [], incomplete: false })
    writeFileSync(copyCloseIndex(directory, second.work), readFileSync(copyCloseIndex(directory, first.work)))
    expect(await observe()).toEqual({ entries: [], incomplete: true })
  })

  it('keeps a confirmed release and leaves observation incomplete if the index cannot be stored', async () => {
    const edit = await checkout()
    const target = copyCloseIndex(directory, edit.work)
    writeFileSync(target, '{', { flag: 'wx' })
    expect(await edit.close()).toMatchObject({ ok: true, closed: true })
    expect(JSON.parse(readFileSync(edit.ticket + '.json', 'utf8'))).toMatchObject({ ok: true, closed: true })
    expect(readFileSync(target, 'utf8')).toBe('{')
    expect(world.spaces.size).toBe(0)
    expect(await observe()).toEqual({ entries: [], incomplete: true })
  })
})

describe('team main publication', () => {
  it('keeps the opening main version on a different member’s frozen handoff', async () => {
    const initial = await accept((await publish(a, await write(a, 'base/base', 'original'))).proposal)
    const opened = await open(a, 'session')
    const lease = await node.attachTerminal(team, a, opened.work)
    const address = addressOf(team, randomUUID())
    let grant
    try {
      lease.bindTerminal(address)
      writeFileSync(join(opened.path, 'mine'), 'handoff')
      grant = await lease.stopped({ address, requestId: randomUUID(), opener: a.handle, work: opened.work,
        by: b, hand: b, via: 'named', nominee: b.handle, epoch: 2, reason: 'closed' })
    } finally { lease.release() }
    if (!grant.ok) throw Error(grant.code)
    if (typeof grant.work !== 'string') throw Error('missing handoff')
    const later = await accept((await publish(a, await write(a, 'other/base', 'advanced'))).proposal)
    const personal = await save(b, grant.work)
    const p = await publish(b, personal)
    expect(p).toMatchObject({ baseMain: initial.version, changeCount: 1, proposedBy: b.handle })
    expect(await accept(p.proposal)).toMatchObject({ previous: later.version, state: 'accepted' })
    const reader = await open(c)
    expect(contents(reader.path, 'base')).toBe('advanced')
    expect(contents(reader.path, 'mine')).toBe('handoff')
    expect(contents(opened.path, 'base')).toBe('original')
    await ok(c, 'close', { work: reader.work })
    await save(a, opened.work)
    expect(world.spaces.size).toBe(0)
  })

  it('keeps the original authoritative base on a remote save after main advances', async () => {
    const initial = await accept((await publish(a, await write(a, 'base/shared', 'one'))).proposal)
    const replica = new Replica()
    // Two independent CLI worlds: each side creates its own main and seed.
    const guest = new World(mkdtempSync(join(tmpdir(), 'main-guest-')))
    const root = join(guest.base, 'guest')
    const config = { directory: root, executable: join(root, 'layerfs.exe'), authority: digest('authority'), admitted: () => true }
    const site = digest('guest')
    const remote = { ...b, home: 'http://127.0.0.1:58002', site }
    members[1] = remote
    try {
      const send = async (input: Record<string, unknown>) => {
        const action = parseAction({ team, requestId: randomUUID(), ...input })!
        io.world = guest
        try {
          const result = await replica.request(config, b, action, async transfer => {
            io.world = world
            try {
              return await node.request(remote, action,
                !transfer ? { site } : 'inspect' in transfer ? { site, inspect: true, fingerprint: transfer.inspect }
                  : { site, shipment: transfer.shipment, fingerprint: digest(transfer.shipment) })
            } finally { io.world = guest }
          })
          if (!result.ok) throw Error(JSON.stringify(result))
          return result
        } finally { io.world = world }
      }
      const opened = await send({ act: 'open', piece: 'remote' })
      expect(opened.baseMain).toBe(initial.version)
      writeFileSync(join(String(opened.path), 'guest'), 'two')
      const later = await accept((await publish(a, await write(a, 'second/shared', 'three'))).proposal)
      const saved = await send({ act: 'save', work: opened.work })
      await send({ act: 'close', work: opened.work })
      const p = await publish(remote, saved)
      expect(p).toMatchObject({ baseMain: initial.version, changeCount: 1, proposedBy: b.handle })
      expect(await accept(p.proposal)).toMatchObject({ previous: later.version, state: 'accepted' })
      const reader = await open(c)
      expect(contents(reader.path, 'shared')).toBe('three')
      expect(contents(reader.path, 'guest')).toBe('two')
      await ok(c, 'close', { work: reader.work })
      expect(world.spaces.size).toBe(0)
      expect(guest.spaces.size).toBe(0)
    } finally { members[1] = b }
  })

  it('retires a waiting restore if main advances even along a disjoint path', async () => {
    const initial = await accept((await publish(a, await write(a, 'one/a', '1'))).proposal)
    const next = await accept((await publish(b, await write(b, 'two/b', '2'))).proposal)
    const restore = await ok(c, 'restore', { version: initial.version, ifVersion: next.version })
    await confirm(restore, next.version)
    const current = await accept((await publish(a, await write(a, 'three/c', '3'))).proposal)
    const before = count()
    expect(await accept(restore.proposal)).toMatchObject({ state: 'rejected' })
    expect((await ok(c, 'review', { view: 'history' })).currentMain).toBe(current.version)
    expect(count()).toBe(before)
  })

  it.each(['left', 'replacement'] as const)('requires the original author at acceptance (%s)', async change => {
    const p = await publish(a, await write(a, 'edit/f', 'draft'))
    expect(await ask(b, 'review', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    const before = count()
    const prior = members.slice()
    try {
      if (change === 'left') members.splice(0, 1)
      else members[0] = { ...a, publicKey: 'new-key' }
      expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
      expect((await ok(c, 'review', { view: 'history' })).revision).toBe(0)
      expect(count()).toBe(before)
    } finally { members.splice(0, members.length, ...prior) }
  })

  it('will not give a replaced member the old publication or holder seat', async () => {
    const original = await write(a, 'edit/note', 'draft')
    const replacement = { ...a, publicKey: 'replacement' }
    const holder = { ...c, publicKey: 'new-holder' }
    members[0] = replacement
    try {
      expect(await ask(replacement, 'publish', { piece: original.piece, version: original.version })).toMatchObject({ code: 'not-found' })
    } finally { members[0] = a }
    const p = await publish(a, original)
    members[2] = holder
    try {
      expect(await ask(holder, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    } finally { members[2] = c }
    const stale: OwnerAction = { team, act: 'set-holder', expectedHolder: seat(c), revision: 2, holder: seat(b) }
    approved = stale
    await expect(node.decideMain(stale, approved)).rejects.toMatchObject({ code: 'conflict' })
    expect((await accept(p.proposal)).acceptedBy).toBe(c.handle)
  })

  it('keeps a proposal pending if the selected source no longer matches its recorded tree', async () => {
    const draft = await write(a, 'edit/item', 'frozen')
    const p = await publish(a, draft)
    const before = count()
    writeFileSync(join(world.commits.get(draft.version)!.dir, 'files', 'item'), 'different')
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'unresolved' })
    expect(await ok(c, 'review', { proposal: p.proposal })).toMatchObject({ state: 'pending', revision: 0 })
    expect(count()).toBe(before)
    expect(world.spaces.size).toBe(0)
  })

  it('does not borrow a prior acceptance when a different request loses its own receipt', async () => {
    const p = await publish(a, await write(a, 'item/note', 'final'))
    const original = randomUUID(), other = randomUUID()
    const decision = await accept(p.proposal, original)
    expect(await ask(c, 'accept', { proposal: p.proposal }, other)).toMatchObject({ code: 'conflict' })
    for (const id of [original, other]) unlinkSync(join(directory, 'requests', digest([team, c.handle, id]) + '.json'))
    const before = world.calls.length
    expect(await ask(c, 'accept', { proposal: p.proposal }, other)).toMatchObject({ ok: false, code: 'unresolved' })
    expect(await accept(p.proposal, original)).toEqual(decision)
    expect(world.calls).toHaveLength(before)
  })

  it('preserves pending evidence if staging did not close after a rejection', async () => {
    const p = await publish(a, await write(a, 'edit/new', 'draft'))
    let refused = false
    world.before = args => {
      if (args[0] !== 'workspace') return
      if (args[1] === 'commit') {
        refused = true
        throw Object.assign(Error('no space'), { code: 125, stdout: '', stderr: JSON.stringify({ error: 'Capacity', message: 'full' }) })
      }
      if (args[1] === 'unmount' && refused) World.fail('Busy')
    }
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'unresolved' })
    expect(refused).toBe(true)
    expect(readdirSync(join(directory, 'main', 'pending'))).toHaveLength(1)
    expect(world.spaces.size).toBeGreaterThan(0)
    world.kill()
  })

  it.each(['write', 'open from'] as const)('keeps the original base when continuing a personal draft by %s', async route => {
    const initial = await accept((await publish(b, await write(b, 'start/shared', 'original'))).proposal)
    const own = await write(a, 'draft/mine', 'v1')
    const later = await accept((await publish(b, await write(b, 'next/shared', 'colleague'))).proposal)
    node = start()
    let revised
    if (route === 'write') {
      revised = await write(a, 'draft/mine', 'v2', own.version)
    } else {
      const opened = await ok(a, 'open', { piece: 'draft', from: 'draft@' + own.version, ifVersion: own.version })
      expect(opened).toMatchObject({ openedFrom: own.version, baseMain: initial.version })
      expect(contents(opened.path, 'shared')).toBe('original')
      writeFileSync(join(opened.path, 'mine'), 'v2')
      revised = await save(a, opened.work)
    }
    const p = await publish(a, revised)
    expect(p).toMatchObject({ baseMain: initial.version, changeCount: 1 })
    expect((await ok(c, 'review', { proposal: p.proposal })).items).toEqual([{ path: 'mine', type: 'file', kind: 'added' }])
    expect(await accept(p.proposal)).toMatchObject({ state: 'accepted', previous: later.version })
    const latest = await open(c)
    expect(contents(latest.path, 'shared')).toBe('colleague')
    expect(contents(latest.path, 'mine')).toBe('v2')
    await ok(c, 'close', { work: latest.work })
    expect(world.spaces.size).toBe(0)
  })

  it('recovers on the next mutation after a failed startup repair without restarting or replaying', async () => {
    const p = await publish(a, await write(a, 'edit/note', 'remember'))
    const record = join(directory, 'main', 'proposals', p.proposal + '.json')
    const part = record + '.' + 'a'.repeat(32) + '.part'
    const original = readFileSync(record)
    linkSync(record, part)
    node = start()
    const remove = vi.spyOn(fsPromises, 'unlink').mockRejectedValueOnce(Object.assign(Error('test lock'), { code: 'EBUSY' }))
    try {
      const failed = await ask(b, 'write', { at: 'other/unpublished', text: 'blocked', ifVersion: null })
      expect(failed).toMatchObject({ ok: false, code: 'unresolved' })
      expect(remove.mock.calls).toEqual([[part]])
      expect(statSync(record).nlink).toBe(2)
      expect(count()).toBe(1)
      expect(await ask(c, 'review')).toMatchObject({ ok: false, code: 'unavailable' })
      expect(remove).toHaveBeenCalledTimes(1)
    } finally { remove.mockRestore() }
    expect(await accept(p.proposal)).toMatchObject({ state: 'accepted', proposal: p.proposal })
    expect(existsSync(part)).toBe(false)
    expect(readFileSync(record)).toEqual(original)
    expect(statSync(record).nlink).toBe(1)
    expect(count()).toBe(2)
    expect((await ok(c, 'review', { view: 'history' })).revision).toBe(1)
    await expect(write(b, 'other/unpublished', 'new request')).resolves.toMatchObject({ ok: true })
    expect(count()).toBe(3)
  })

  it('repairs an interrupted record installation on restart without touching unrelated partial records', async () => {
    const p = await publish(a, await write(a, 'edit/note', 'remember'))
    const record = join(directory, 'main', 'proposals', p.proposal + '.json')
    const part = record + '.' + 'a'.repeat(32) + '.part'
    const incomplete = record + '.' + 'b'.repeat(32) + '.part'
    const original = readFileSync(record)
    linkSync(record, part)
    writeFileSync(incomplete, 'incomplete')
    expect(statSync(record).nlink).toBe(2)
    node = start()
    expect(await ask(c, 'review')).toMatchObject({ code: 'unavailable' })
    expect(existsSync(part)).toBe(true)
    const stop = node.startCleanup(() => [team])
    try {
      expect((await ok(c, 'review')).items).toMatchObject([{ proposal: p.proposal }])
      expect(existsSync(part)).toBe(false)
    } finally { stop() }
    const read = await open(b)
    await ok(b, 'close', { work: read.work })
    expect(existsSync(part)).toBe(false)
    expect(readFileSync(incomplete, 'utf8')).toBe('incomplete')
    expect(readFileSync(record)).toEqual(original)
    expect(statSync(record).nlink).toBe(1)
    expect((await ok(c, 'review')).items).toMatchObject([{ proposal: p.proposal }])
    expect(await accept(p.proposal)).toMatchObject({ state: 'accepted' })
    expect(count()).toBe(2)
  })

  it.each(['external', 'third link', 'unrecognised'] as const)('keeps the hard link guard for %s', async kind => {
    const p = await publish(a, await write(a, 'edit/note', 'remember'))
    const record = join(directory, 'main', 'proposals', p.proposal + '.json')
    const other = kind === 'external' ? join(world.base, 'other') : record + '.' + (kind === 'unrecognised' ? 'bogus' : 'f'.repeat(32)) + '.part'
    linkSync(record, other)
    if (kind === 'third link') linkSync(record, join(world.base, 'third'))
    node = start()
    expect(await ask(b, 'open', { piece: 'independent' })).toMatchObject({ ok: false, code: 'unavailable' })
    expect(readFileSync(record)).toEqual(readFileSync(other))
    expect(statSync(record).nlink).toBe(kind === 'third link' ? 3 : 2)
    expect(count()).toBe(1)
  })

  it.each([
    ['Capacity', 'no space', 'quota'],
    ['Busy', 'disk busy', 'busy'],
    ['Unavailable', 'WinFsp service declined the requested operation', 'unavailable'],
  ])('settles an explicit %s refusal without publishing or blocking the team', async (error, message, code) => {
    const p = await publish(a, await write(a, 'patch/left', 'one'))
    const q = await publish(b, await write(b, 'edit/right', 'two'))
    const id = randomUUID()
    world.before = args => {
      if (args[0] === 'workspace' && args[1] === 'commit') {
        throw Object.assign(Error('declined'), { code: 125, stderr: JSON.stringify({ error, message }), stdout: '' })
      }
    }
    expect(await ask(c, 'accept', { proposal: p.proposal }, id)).toMatchObject({ ok: false, code })
    world.before = undefined
    expect(readdirSync(join(directory, 'main', 'pending'))).toEqual([])
    const before = count()
    node = start()
    expect(await ask(c, 'accept', { proposal: p.proposal }, id)).toMatchObject({ ok: false, code })
    expect(count()).toBe(before)
    expect((await ok(c, 'review', { view: 'history' })).revision).toBe(0)
    expect(await accept(q.proposal)).toMatchObject({ state: 'accepted', previous: q.baseMain })
    expect(await ok(c, 'reject', { proposal: p.proposal, reason: 'hold this draft' })).toMatchObject({ state: 'rejected' })
    expect(count()).toBe(before + 1)
    expect(world.spaces.size).toBe(0)
  })

  it.each(['Unknown', 'NotFound', 'Unavailable', 'truncated', 'signalled', 'lookup'] as const)(
    'keeps ambiguous %s pending across restart without another Commit', async fault => {
      const p = await publish(a, await write(a, 'piece/file', 'preserve'))
      world.before = args => {
        if (args[0] === 'workspace' && args[1] === 'commit') {
          if (fault === 'lookup') return
          throw Object.assign(Error('not proven'), {
            code: 125, stdout: '', signal: fault === 'signalled' ? 'SIGTERM' : undefined,
            stderr: fault === 'truncated' ? '{"error":"Busy"' : JSON.stringify({
              error: fault === 'signalled' ? 'Capacity' : fault, message: 'unconfirmed',
            }),
          })
        }
        if (fault === 'lookup' && args[0] === 'commit' && args[1] === 'get') World.fail('Busy')
      }
      expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'unresolved' })
      expect(readdirSync(join(directory, 'main', 'pending'))).toHaveLength(1)
      const before = count()
      node = start()
      expect(await ask(c, 'reject', { proposal: p.proposal, reason: 'later' })).toMatchObject({ code: 'unresolved' })
      expect(readdirSync(join(directory, 'main', 'pending'))).toHaveLength(1)
      expect(count()).toBe(before)
    })

  it('accepts disjoint edits, preserves the other commit on a fresh open and replays only the receipt', async () => {
    const aa = await open(a), bb = await open(b)
    expect(aa.baseMain).toBe(bb.openedFrom)
    writeFileSync(join(aa.path, 'left'), 'L')
    writeFileSync(join(bb.path, 'right'), 'R')
    const x = await publish(a, await save(a, aa.work)), y = await publish(b, await save(b, bb.work))
    expect(x).toMatchObject({ proposedBy: 'a', state: 'pending', changeCount: 1 })
    expect((await ok(c, 'review')).items).toHaveLength(2)
    expect((await ok(c, 'review', { proposal: y.proposal })).items).toEqual([{ path: 'right', kind: 'added', type: 'file' }])
    expect(await ask(a, 'accept', { proposal: x.proposal })).toMatchObject({ code: 'not-found' })
    const id = randomUUID(), first = await accept(x.proposal, id)
    expect(await accept(x.proposal, id)).toEqual(first)
    const second = await accept(y.proposal)
    expect(second).toMatchObject({ previous: first.version, acceptedBy: 'c', proposedBy: 'b', source: y.source })
    expect(count()).toBe(4)
    const both = await open(c)
    expect(both.baseMain).toBe(second.version)
    expect(contents(both.path, 'left')).toBe('L')
    expect(contents(both.path, 'right')).toBe('R')
    await ok(c, 'close', { work: both.work })
    const own = await open(a)
    expect(own.version).toBe(x.source.version)
    expect(own.openedFrom).toBe(second.version)
    expect(contents(own.path, 'right')).toBe('R')
    await ok(a, 'close', { work: own.work })
    expect(world.spaces.size).toBe(0)
  })

  it('freezes the selected version and rejects an overlapping edit made before the later proposal', async () => {
    const one = await write(a, 'edit/file', 'first')
    const two = await write(b, 'edit/file', 'original')
    const first = await publish(a, one)
    await write(a, 'edit/file', 'later draft', one.version)
    const included = await accept(first.proposal)
    const other = await publish(b, two)
    const rejected = await accept(other.proposal)
    expect(rejected).toMatchObject({ state: 'rejected', paths: ['file'], currentMain: included.version })
    expect((await ok(b, 'look', { at: two.at })).text).toBe('original')
    const declined = await ok(b, 'review', { proposal: other.proposal })
    expect(declined.items).toContainEqual(expect.objectContaining({ path: 'file', conflict: true }))
    expect(declined.rejectedAtMain).toBe(declined.currentMain)
    expect(declined).not.toHaveProperty('request')
    const current = await open(c)
    expect(contents(current.path, 'file')).toBe('first')
    await ok(c, 'close', { work: current.work })
    expect(await ask(c, 'accept', { proposal: other.proposal })).toMatchObject({ code: 'conflict' })
  })

  it('can resubmit the exact rejected bytes from a fresh main without rebinding the original draft', async () => {
    const alice = await write(a, 'edit/file', 'accepted text')
    const bob = await write(b, 'edit/file', '原封不动')
    const first = await accept((await publish(a, alice)).proposal)
    const declined = await publish(b, bob)
    expect(await accept(declined.proposal)).toMatchObject({ state: 'rejected', paths: ['file'] })

    const fresh = await open(b, 'edit')
    expect(fresh).toMatchObject({ version: bob.version, openedFrom: first.version, baseMain: first.version })
    expect(contents(fresh.path, 'file')).toBe('accepted text')
    writeFileSync(join(fresh.path, 'file'), '原封不动')
    const savedOnce = await ok(b, 'save', { work: fresh.work })
    const revised = await save(b, fresh.work)
    expect(revised.version).toBe(savedOnce.version)
    expect(revised.version).not.toBe(bob.version)
    node = start()
    const next = await publish(b, revised)
    expect(next).toMatchObject({ baseMain: first.version, state: 'pending', changeCount: 1 })
    expect((await ok(c, 'review', { proposal: next.proposal })).items)
      .toContainEqual(expect.objectContaining({ path: 'file', kind: 'modified' }))
    expect(await accept(next.proposal)).toMatchObject({ state: 'accepted', previous: first.version })
    expect((await ok(b, 'look', { at: bob.at })).text).toBe('原封不动')
    expect(await ok(b, 'review', { proposal: declined.proposal }))
      .toMatchObject({ state: 'rejected', baseMain: declined.baseMain })
    const stale = await publish(b, bob)
    expect(stale.baseMain).toBe(declined.baseMain)
    expect(await accept(stale.proposal)).toMatchObject({ state: 'rejected', paths: ['file'] })
    const seen = await open(c)
    expect(contents(seen.path, 'file')).toBe('原封不动')
    await ok(c, 'close', { work: seen.work })
    expect(world.spaces.size).toBe(0)
  })

  it('keeps the personal version precondition when an editor starts from team main', async () => {
    const original = await write(b, 'edit/file', 'personal')
    const accepted = await accept((await publish(a, await write(a, 'new/file', 'team'))).proposal)
    const fresh = await open(b, 'edit')
    expect(fresh.baseMain).toBe(accepted.version)
    const later = await write(b, 'edit/file', 'later', original.version)
    writeFileSync(join(fresh.path, 'file'), 'personal')
    const before = count()
    expect(await ask(b, 'save', { work: fresh.work })).toMatchObject({ ok: false, code: 'conflict' })
    expect(count()).toBe(before)
    expect((await ok(b, 'look', { at: later.at })).text).toBe('later')
    expect(contents(fresh.path, 'file')).toBe('personal')
    writeFileSync(join(fresh.path, 'file'), 'team')
    await ok(b, 'close', { work: fresh.work })
    expect(world.spaces.size).toBe(0)
  })

  it('requires the person named by the team for deletions, including a restore that would delete', async () => {
    const x = await accept((await publish(a, await write(a, 'one/a', '1'))).proposal)
    const y = await accept((await publish(b, await write(b, 'two/b', '2'))).proposal)
    const restore = await ok(c, 'restore', { version: x.version, ifVersion: y.version })
    expect(restore).toMatchObject({ needsApproval: true, state: 'pending' })
    roster.projectOwner = undefined
    expect(await ask(c, 'accept', { proposal: restore.proposal })).toMatchObject({ code: 'approval-required' })
    await expect(confirm(restore, y.version)).rejects.toMatchObject({ code: 'not-found' })
    roster.projectOwner = person
    await expect(node.decideMain({ team, act: 'approve-delete', proposal: restore.proposal,
      expectedMain: y.version, changeDigest: restore.changeDigest }, c)).rejects.toMatchObject({ code: 'not-found' })
    await confirm(restore, y.version)
    const restored = await accept(restore.proposal)
    expect(restored).toMatchObject({ restoredFrom: x.version, previous: y.version, approvedBy: person })
    expect(restored.version).not.toBe(x.version)
    const third = await open(c)
    expect(readdirSync(third.path)).toEqual(['a'])
    expect(contents(third.path, 'a')).toBe('1')
    await ok(c, 'close', { work: third.work })
    const history = await ok(c, 'review', { view: 'history' })
    expect(history.items.map((x: any) => x.version)).toEqual([restored.version, y.version, x.version, x.previous])
    expect((await ok(c, 'review')).items.every((item: any) => item.state !== 'pending')).toBe(true)
  })

  it('does not carry approval to a new main version even when the extra file is disjoint', async () => {
    const initial = await accept((await publish(a, await write(a, 'one/a', '1'))).proposal)
    const x = await open(a, 'remove')
    unlinkSync(join(x.path, 'a'))
    const p = await publish(a, await save(a, x.work))
    expect(p.needsApproval).toBe(true)
    await confirm(p, initial.version)
    const changed = await accept((await publish(b, await write(b, 'two/b', '2'))).proposal)
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'approval-required' })
    await confirm(p, changed.version)
    expect(await accept(p.proposal)).toMatchObject({ approvedBy: person })
    const last = await open(c)
    expect(readdirSync(last.path)).toEqual(['b'])
    await ok(c, 'close', { work: last.work })
  })

  it('keeps proposals offline, pins the first holder and allows only a confirmed replacement', async () => {
    const p = await publish(a, await write(a, 'one/a', '1'))
    node = start()
    roster.lead = seat(b)
    expect(await ask(b, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    expect((await ok(c, 'review')).items[0].proposal).toBe(p.proposal)
    const change: OwnerAction = { team, act: 'set-holder', expectedHolder: seat(c), revision: 1, holder: seat(b) }
    await expect(node.decideMain(change, b)).rejects.toMatchObject({ code: 'not-found' })
    approved = change
    expect(await node.decideMain(change, approved)).toMatchObject({ holder: 'b', revision: 2 })
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    expect(await ok(b, 'reject', { proposal: p.proposal, reason: 'Please update' })).toMatchObject({ state: 'rejected' })
    expect(await ok(a, 'review', { proposal: p.proposal })).toMatchObject({ reason: 'Please update', decidedBy: 'b' })
    approved = change
    await expect(node.decideMain(change, approved)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('does not let the holder publish uncommitted work, forge ownership or skip review', async () => {
    const opened = await open(c)
    writeFileSync(join(opened.path, 'in-progress'), 'draft')
    expect(await ask(c, 'publish', { piece: 'patch', version: opened.baseMain })).toMatchObject({ code: 'not-found' })
    const row = await save(c, opened.work)
    expect(await ask(a, 'publish', { piece: row.piece, version: row.version })).toMatchObject({ code: 'not-found' })
    const p = await publish(c, row)
    expect((await ok(c, 'review', { view: 'history' })).items).toHaveLength(1)
    for (const extra of [{ member: 'c' }, { approvedBy: person }, { projectOwner: person }, { author: 'c' }]) {
      expect(parseAction({ team, requestId: randomUUID(), act: 'accept', proposal: p.proposal, ...extra })).toBeUndefined()
    }
    expect(parseAction({ team, requestId: randomUUID(), act: 'reject', proposal: p.proposal, reason: '  ' })).toBeUndefined()
    expect(parseAction({ team, requestId: randomUUID(), act: 'approve-delete', proposal: p.proposal })).toBeUndefined()
    expect(await accept(p.proposal)).toMatchObject({ state: 'accepted', proposedBy: 'c', acceptedBy: 'c' })
  })

  it('uses only decisions bound to the exact actor and request when a reply file is missing', async () => {
    const saved = await write(a, 'piece/new', 'content')
    const publishId = randomUUID(), id = randomUUID()
    const input = { piece: saved.piece, version: saved.version }
    const p = await ok(a, 'publish', input, publishId)
    const reason = { proposal: p.proposal, reason: 'not ready' }
    const no = await ok(c, 'reject', reason, id)
    for (const name of readdirSync(join(directory, 'requests')).filter(k => k.endsWith('.json'))) {
      const file = join(directory, 'requests', name)
      if ([id, publishId].includes(JSON.parse(readFileSync(file, 'utf8')).requestId)) unlinkSync(file)
    }
    const before = world.calls.length
    expect(await ok(a, 'publish', input, publishId)).toEqual(p)
    expect(await ok(c, 'reject', reason, id)).toEqual(no)
    expect(await ask(c, 'reject', { ...reason, reason: 'swapped' }, id)).toMatchObject({ code: 'duplicate' })
    expect(await ask(b, 'reject', reason, id)).toMatchObject({ code: 'not-found' })
    expect(world.calls).toHaveLength(before)
  })

  it('settles the original main commit once after an interrupted reply, even after restart', async () => {
    const p = await publish(a, await write(a, 'w/f', '1'))
    const id = randomUUID()
    world.after = args => {
      if (args[0] === 'workspace' && args[1] === 'commit') throw new Error('lost reply')
    }
    expect(await ask(c, 'accept', { proposal: p.proposal }, id)).toMatchObject({ code: 'unresolved' })
    world.after = undefined
    const observed = world.calls.length
    expect(await ok(a, 'review', { proposal: p.proposal })).toMatchObject({ state: 'unresolved', unsettled: true })
    expect(await ask(c, 'accept', { proposal: p.proposal }, id)).toMatchObject({ code: 'unresolved' })
    expect(world.calls).toHaveLength(observed)
    expect(await ask(c, 'reject', { proposal: p.proposal, reason: 'pending' })).toMatchObject({ code: 'unresolved' })
    node = start()
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'conflict' })
    const known = await ok(a, 'review', { proposal: p.proposal })
    expect(known).toMatchObject({ state: 'accepted', proposedBy: 'a' })
    const before = world.calls.length
    expect(await accept(p.proposal, id)).toMatchObject({ requestId: id, state: 'accepted', version: known.version })
    expect(await ask(c, 'reject', { proposal: p.proposal, reason: 'different' }, id)).toMatchObject({ code: 'duplicate' })
    expect(world.calls).toHaveLength(before)
    expect(count()).toBe(2)
    expect((await ok(c, 'review', { view: 'history' })).items).toHaveLength(2)
  })
})

describe('host owner decisions over the existing canvas control', () => {
  const local = localOwnerId('host-public-key')
  const request = () => ({ method: 'POST', headers: { 'content-type': 'application/json' } } as IncomingMessage)
  let live: boolean, login: string, owner: string | undefined, lead: string | undefined
  let control: DiskOwnerAction
  const call = (fields: object, req = request()) => control(req, { action: 'disk-main', team, ...fields })

  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'role-test-'))
    mkdirSync(join(home, 'a2a'))
    writeFileSync(join(home, 'a2a', 'shared-disks.json'), JSON.stringify({ on: true, teams: { [team]: { directory } } }))
    live = true
    login = 'browser'
    lead = c.handle
    owner = local
    const host = { browserPeer: { id: 'browser' },
      admit: () => live ? { peer: { id: login } } : { rejection: 401 } }
    const adapter = diskMainOwner({
      home, canvas: id => id === team ? 'trial' : undefined,
      members: {
        rolesOf: () => ({ lead, projectOwner: owner }),
        membersOf: () => members.map(m => m.handle), seatKeyOf: () => undefined, cliHomeOf: () => undefined,
      },
      deposits: { heldKey: h => members.find(m => m.handle === h)?.publicKey },
    }, 'host-public-key', req => browserOwnerProof(host, req, { delegate: false, probe: true }).ok)
    node = new DiskNode({
      main: adapter.authority, binding: id => id === team ? { directory, executable: join(directory, 'layerfs.exe') } : undefined,
      members: (id, who) => id === team && members.some(m => seat(m).binding === seat(who).binding) ? members.map(m => m.handle) : undefined,
    })
    control = adapter.control(node)
  })

  it('waits without a lead and never infers a project owner from the machine', async () => {
    lead = undefined
    owner = undefined
    const p = await publish(a, await write(a, 'one/a', '1'))
    expect(await ask(a, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    expect((await ok(c, 'review')).items).toHaveLength(0)
    expect((await ok(a, 'review')).items[0].proposal).toBe(p.proposal)
    expect(await call({ act: 'inspect' })).toMatchObject({ ok: false, code: 'approval-required', localOwner: local })
    owner = 'market:somebody-else'
    expect(await call({ act: 'inspect' })).toEqual({ ok: false, code: 'owner-unverified', error: '这位现在还核不了' })
    lead = c.handle
    expect((await ok(c, 'review')).items[0].proposal).toBe(p.proposal)
    expect(await accept(p.proposal)).toMatchObject({ state: 'accepted' })
  })

  it('requires fresh human consent tied to an inspected deletion, never an API key or delegate', async () => {
    const first = await accept((await publish(a, await write(a, 'one/x', '1'))).proposal)
    const second = await accept((await publish(b, await write(b, 'two/y', '2'))).proposal)
    const p = await ok(c, 'restore', { version: first.version, ifVersion: second.version })
    const inspect = { act: 'inspect', proposal: p.proposal }
    const decide = { act: 'approve-delete', proposal: p.proposal, confirm: true, expectedMain: second.version, changeDigest: p.changeDigest }
    login = 'api'
    expect(await call(decide)).toMatchObject({ code: 'owner-proof' })
    login = 'browser'
    const delegated = request()
    delegated.headers['x-dsh-owner-delegate'] = 'test'
    expect(await call(decide, delegated)).toMatchObject({ code: 'owner-proof' })
    expect(await call({ ...decide, confirm: false })).toMatchObject({ code: 'invalid' })
    expect(await call({ ...decide, owner: local })).toMatchObject({ code: 'invalid' })
    expect(await call({ ...decide, changeDigest: '0'.repeat(64) })).toMatchObject({ code: 'conflict' })
    expect(await call(inspect)).toMatchObject({ ok: true, expectedMain: second.version,
      items: [{ kind: 'deleted', path: 'y' }], changeDigest: p.changeDigest, holder: seat(c), revision: 1 })
    owner = 'market:another'
    expect(await call(decide)).toMatchObject({ code: 'owner-unverified' })
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'owner-unverified' })
    owner = local
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'approval-required' })
    expect(await call(decide)).toMatchObject({ ok: true, state: 'approved' })
    expect(await accept(p.proposal)).toMatchObject({ approvedBy: local })
    expect(await call(decide)).toMatchObject({ code: 'conflict' })
    expect(count()).toBe(5)
  })

  it('revokes a queued browser command on logout, checks the old and new seats and accepts a fresh transfer only once', async () => {
    const p = await publish(a, await write(a, 'one/a', '1'))
    const decision = { act: 'set-holder', holder: seat(b), expectedHolder: seat(c), revision: 1, confirm: true }
    const pending = call(decision)
    live = false
    expect(await pending).toMatchObject({ ok: false })
    live = true
    expect(await call({ ...decision, holder: seat({ ...b, publicKey: 'changed' }) })).toMatchObject({ code: 'not-found' })
    expect(await call({ ...decision, expectedHolder: seat(b) })).toMatchObject({ code: 'conflict' })
    expect(await call({ act: 'inspect' })).toMatchObject({ holder: seat(c), revision: 1, candidates: members.map(seat) })
    expect(await call(decision)).toMatchObject({ ok: true, holder: 'b', revision: 2 })
    expect(await call(decision)).toMatchObject({ code: 'conflict' })
    expect(await ask(c, 'accept', { proposal: p.proposal })).toMatchObject({ code: 'not-found' })
    expect(await ok(b, 'accept', { proposal: p.proposal })).toMatchObject({ acceptedBy: 'b' })
  })
})
