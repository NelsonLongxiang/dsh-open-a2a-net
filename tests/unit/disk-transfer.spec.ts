// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { changes, empty, fingerprint, populate, projected, type ChangeSet } from '../../src/disk/changes.ts'
import { scan } from '../../src/disk/files.ts'
import { Outbox, digest } from '../../src/disk/outbox.ts'
import { once } from '../../src/disk/requests.ts'
import type { Action, Response } from '../../src/disk/protocol.ts'

const directory = () => mkdtempSync(join(tmpdir(), 'disk-transport-'))
const who = { handle: 'owner/0123456789abcdef', publicKey: 'test-only' }
const team = 'desk/canvas/test'
const authority = 'host-pin'
const work = '0'.repeat(32)
const version = '1'.repeat(66)
const save = () => ({ team, work, act: 'save' as const, requestId: randomUUID() })
const body = (s: string) => createHash('sha256').update(s).digest('hex')
const first = fingerprint(empty())
const add = (name: string, text = 'text'): ChangeSet => ({
  before: first, after: fingerprint(new Map([[name, body(text)]])),
  entries: [{ name, file: Buffer.from(text).toString('base64') }],
})

describe('owner staging and guest journal', () => {
  it('sends only the changed entries including removals, empty folders, binary and file-to-folder transitions', async () => {
    const src = directory()
    const dst = directory()
    const data = Buffer.from([0, 255, 128, 1])
    await writeFile(join(src, 'stay'), data)
    await writeFile(join(src, 'swap'), 'old')
    await writeFile(join(src, 'remove'), 'gone')
    const old = await populate(dst, await changes(src, empty()))
    await unlink(join(src, 'remove'))
    await unlink(join(src, 'swap'))
    await mkdir(join(src, 'swap'))
    await mkdir(join(src, 'empty'))
    await writeFile(join(src, 'swap', 'file'), data)
    const delta = await changes(src, old)
    expect(delta.entries).toEqual([
      { name: 'empty', file: null }, { name: 'remove', file: false },
      { name: 'swap', file: null }, { name: 'swap/file', file: data.toString('base64') },
    ])
    await populate(dst, delta)
    expect(await scan(dst)).toEqual(await scan(src))
    await expect(populate(dst, delta)).rejects.toThrow('invalid')
    expect(await readFile(join(dst, 'stay'))).toEqual(data)
  })

  it.each(['../other', '/absolute', 'BAD.', 'dir//child', 'file:ads', 'NUL.txt', 'D:\\outside', 'broken/leaf'])(
    'refuses a path with no valid parent before any write to staging (%s)', async name => {
      const root = directory()
      await expect(populate(root, add(name))).rejects.toThrow('invalid')
      expect(await readdir(root)).toEqual([])
    })
  it.each(['.env', 'id_ed25519', '.env.local', 'id.pem', 'node_modules'])('keeps the blocked name %s out', name => {
    expect(() => projected(empty(), add(name))).toThrow('blocked')
  })
  it('rejects a key in binary content, even on an incoming delta with a matching hash', () => {
    expect(() => projected(empty(), add('file', '-----BEGIN RSA PRIVATE KEY-----'.split('').join('\0')))).toThrow('blocked')
  })
  it('does not unlink the original file on a bad result hash or an ambiguous name', async () => {
    const target = directory()
    const old = await populate(target, add('a'))
    const change = add('A')
    change.before = fingerprint(old)
    change.after = fingerprint(new Map([['A', body('text')], ['a', body('text')]]))
    await expect(populate(target, change)).rejects.toThrow('invalid')
    const remove = { before: change.before, after: 'bad', entries: [{ name: 'a', file: false as const }] }
    await expect(populate(target, remove)).rejects.toThrow('invalid')
    expect(await readFile(join(target, 'a'), 'utf8')).toBe('text')
  })

  it('retains the exact edit through restart and only accepts a matching host receipt', async () => {
    const root = directory()
    const draft = directory()
    await mkdir(join(root, 'open'))
    await Outbox.start(root, team, authority, who, work, empty(), null)
    const read = () => Outbox.read(root, team, authority, who, work)
    await expect(Outbox.read(root, team, 'changed-pin', who, work)).rejects.toThrow('not-found')
    await expect(Outbox.read(root, team, authority, { ...who, publicKey: 'changed' }, work)).rejects.toThrow('not-found')
    const action = save()
    await writeFile(join(draft, 'piece'), 'saved')
    const intent = await (await read()).reserve(action, draft)
    expect(intent).toHaveProperty('sent', false)
    await writeFile(join(draft, 'piece'), 'later')
    const reopened = await read()
    expect(await reopened.reserve(action, draft)).toEqual(intent)
    expect(await reopened.reserve(save(), draft)).toMatchObject({ code: 'pending', pendingId: action.requestId })
    expect(await reopened.reserve({ ...action, message: 'changed' }, draft)).toMatchObject({ code: 'duplicate' })
    await reopened.sending()
    expect((await read()).waiting(action.requestId)).toMatchObject({ delivery: 'uncertain' })
    const result = { ...action, ok: true as const, caller: who.handle, version }
    await expect(reopened.complete({ ...result, requestId: randomUUID() })).rejects.toThrow('unresolved')
    await reopened.complete(result)
    const ack = await read()
    expect(ack.base.get('piece')).toBe(body('saved'))
    expect(ack.version).toBe(version)
    expect(ack.pending).toBeUndefined()
    expect(await ack.reserve(action, draft)).toEqual({ inspect: digest(reopenedPayload(intent)) })
    expect(await readFile(join(draft, 'piece'), 'utf8')).toBe('later')
  })
  it('receipt queries have no side effects on project versions, including unknown and different commands', async () => {
    const root = directory()
    const action: Action = save()
    const answer: Response = { ok: true, caller: who.handle, ...action, version }
    const run = vi.fn(async () => answer)
    const probe = (site: string, fingerprint: string, inspect: boolean) =>
      once(root, who, action, run, async () => { throw Error('unexpected open') }, { site, fingerprint, inspect })
    expect(await probe('a', 'one', true)).toMatchObject({ unseen: true })
    expect(await readdir(join(root, 'requests'))).toEqual([])
    expect(run).not.toHaveBeenCalled()
    expect(await probe('a', 'one', false)).toEqual(answer)
    expect(await probe('a', 'one', true)).toEqual(answer)
    expect(await probe('b', 'one', true)).toMatchObject({ code: 'duplicate' })
    expect(await probe('a', 'two', false)).toMatchObject({ code: 'duplicate' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})

function reopenedPayload(intent: Awaited<ReturnType<Outbox['reserve']>>) {
  if ('payload' in intent) return intent.payload
  throw Error('missing saved edit')
}
