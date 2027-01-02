// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { DiskError } from '../../src/disk/address.ts'
import { parseAction, refused, type Action, type Principal, type Response } from '../../src/disk/protocol.ts'
import { once } from '../../src/disk/requests.ts'
import { DiskNode } from '../../src/disk/node.ts'
import { roster } from '../../src/faces/disk.ts'

const home = () => mkdtempSync(join(tmpdir(), 'disk-requests-'))
const user = { handle: 'alice/1234567890abcdef', publicKey: 'held-alice' }
const team = 'dsh/canvas/trial'
const save = (): Action => ({ act: 'write', team, requestId: randomUUID(), at: 'demo/a', text: 'unrecorded payload', ifVersion: null })
const ok = ({ act, team, requestId }: Action, who: Principal = user): Response =>
  ({ ok: true, act, team, requestId, caller: who.handle })
const check = () => Promise.reject(Error('only repeated open calls check the drive'))

describe('shared disk signed envelopes', () => {
  it('accepts the five actions and no authority or host controls', () => {
    const requestId = randomUUID()
    const head = { requestId, team }
    for (const action of [
      { act: 'look' }, { act: 'open', piece: 'a' }, { act: 'write', at: 'demo/b', text: '', ifVersion: null },
      { act: 'close', work: '2'.repeat(32) }, { act: 'save', work: '1'.repeat(32) },
    ]) {
      const good = { ...head, ...action }
      expect(parseAction(good)).toEqual(good)
      for (const field of ['member', 'handle', 'caller', 'key', 'path', 'directory', 'executable', 'force']) {
        expect(parseAction({ ...good, [field]: 'me' })).toBeUndefined()
      }
    }
    for (const fields of [
      { act: 'compact' }, { act: 'publish' }, { act: 'constructor' }, { act: 'look', requestId: '../' },
      { act: 'look', find: 'missing path' }, { act: 'open', piece: 'X' }, { act: 'write', at: 'demo/a', text: 'no base' },
      { act: 'open', piece: 'demo', ifVersion: 'short' }, { act: 'close', work: '../' },
    ]) expect(parseAction({ ...head, ...fields })).toBeUndefined()
  })

  it('requires the full live handle, published key and optional seat pin, not a display name', () => {
    const peer = 'alice/abcdef0123456789'
    const deposit = (handle: string) => ({ handle, name: 'alice', cardJson: '{}', depositedAt: 1, expiresAt: 1000 })
    const api: Parameters<typeof roster>[0] = {
      canvas: () => 'trial',
      members: { membersOf: () => [user.handle, peer], seatKeyOf: (id: string) => id === peer ? 'old-key' : undefined },
      deposits: { get: deposit, heldKey: (id: string) => id === peer ? 'replacement' : user.publicKey },
    }
    expect(roster(api, team, user)).toEqual([user.handle])
    expect(roster(api, team, { ...user, home: 'http://127.0.0.1:58002' })).toBeUndefined()
    expect(roster(api, team, { handle: peer, publicKey: 'old-key' })).toBeUndefined()
    expect(roster(api, team, { ...user, publicKey: 'changed' })).toBeUndefined()
    expect(roster(api, team, { ...user, handle: 'alice' })).toBeUndefined()
    expect(roster(api, team, { handle: peer, publicKey: 'replacement' })).toBeUndefined()
    api.members.seatKeyOf = () => undefined
    api.deposits.get = id => id === peer ? undefined : deposit(id)
    expect(roster(api, team, user)).toEqual([user.handle, peer])
    expect(roster(api, team, { handle: peer, publicKey: 'replacement' })).toBeUndefined()
    api.deposits.get = () => undefined
    expect(roster(api, team, user)).toBeUndefined()
  })

  it('checks membership before resolving storage and never creates an empty store on look', async () => {
    const dir = home()
    const binding = vi.fn(() => ({ directory: join(dir, 'absent'), executable: join(dir, 'absent.exe') }))
    let admitted = false
    const node = new DiskNode({ binding, members: () => admitted ? [user.handle] : undefined })
    const action = { act: 'look' as const, requestId: randomUUID(), team }
    expect(await node.request(user, action)).toEqual(refused('not-found', action.requestId))
    expect(binding).not.toHaveBeenCalled()
    admitted = true
    expect(await node.request(user, action)).toMatchObject({ ok: true, kind: 'pieces', pieces: [] })
    expect(await readdir(dir)).toEqual([])
  })
})

describe('one edit for one receipt', () => {
  it('preserves a completed result through a lost reply, reordering, and reuse by another member', async () => {
    const dir = home()
    const action = save()
    const perform = vi.fn(async () => ok(action))
    const result = await once(dir, user, action, perform, check)
    const reordered = Object.fromEntries(Object.entries(action).reverse()) as Action
    expect(await once(dir, user, reordered, perform, check)).toEqual(result)
    const changed = { ...action, text: 'substitute' }
    expect(await once(dir, user, changed, perform, check)).toMatchObject({ code: 'duplicate' })
    expect(await once(dir, { ...user, publicKey: 'replacement' }, action, perform, check)).toMatchObject({ code: 'duplicate' })
    expect(perform).toHaveBeenCalledTimes(1)
    const other = { handle: 'bob', publicKey: 'held-bob' }
    expect(await once(dir, other, action, async () => ok(action, other), check)).toMatchObject({ caller: 'bob' })
    for (const name of await readdir(join(dir, 'requests'))) {
      expect(await readFile(join(dir, 'requests', name), 'utf8')).not.toMatch(/unrecorded payload|held-alice|held-bob/)
    }
  })

  it('rejects a concurrent edit and never replays an interrupted operation', async () => {
    const dir = home()
    const action = save()
    const second = vi.fn(async () => ok(action))
    await expect(once(dir, user, action, async () => {
      expect(await once(dir, user, action, second, check)).toMatchObject({ code: 'unresolved' })
      throw Error('interrupted')
    }, check)).rejects.toThrow('interrupted')
    expect(await once(dir, user, action, second, check)).toMatchObject({ code: 'unresolved' })
    expect(second).not.toHaveBeenCalled()
  })

  it('requires the original live volume before disclosing an old path', async () => {
    const dir = home()
    const action: Action = { act: 'open', piece: 'demo', team, requestId: randomUUID() }
    const work = '1'.repeat(32)
    const path = 'R:\\files'
    const perform = vi.fn(async () => ({ ...ok(action), work, path }))
    const verify = vi.fn(async () => { throw new DiskError('not-found') })
    expect(await once(dir, user, action, perform, verify)).toMatchObject({ work, path })
    await expect(once(dir, user, action, perform, verify)).rejects.toThrow('not-found')
    expect(verify).toHaveBeenCalledWith(work, path)
    expect(perform).toHaveBeenCalledTimes(1)
  })
})
