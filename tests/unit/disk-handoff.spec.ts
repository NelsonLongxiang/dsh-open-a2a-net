// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { changes, empty, populate } from '../../src/disk/changes.ts'
import { diskNotice, Handoffs, stopHandler, type StopResult } from '../../src/disk/handoff.ts'
import { addressOf } from '../../src/terminal/protocol.ts'
import { nonce } from '../../src/disk/history.ts'
import { parseAction } from '../../src/disk/protocol.ts'
import { Replica } from '../../src/disk/replica.ts'

const team = 'desk/canvas/test', original = nonce()
const opener = 'alpha/1111111111111111'
const by = { handle: 'beta/2222222222222222', publicKey: 'public-b' }
const other = { handle: 'charlie/3333333333333333', publicKey: 'public-c' }
const saved = { branch: 'seed', commit: '12' + '1'.repeat(64) }
const address = addressOf(team, randomUUID())
const event = { address, requestId: randomUUID(), opener, work: original, by, hand: by, epoch: 2, reason: 'closed' }
const clean: StopResult = { ...event, via: 'named', nominee: by.handle }
const idle: StopResult = { ...event, via: 'idle', idleMs: 4100, requiredMs: 4100 }
const work = 'h-' + nonce()
const source = { work, openedFrom: saved.commit, piece: 'held-0123456789abcde' }
const home = () => mkdtempSync(join(tmpdir(), 'disk-handoff-'))

function onOpen(verify: Parameters<typeof stopHandler>[3], capture: Parameters<typeof stopHandler>[4]) {
  const callback = stopHandler(team, opener, original, verify, capture, async () => {})
  callback.bindTerminal(address)
  return callback.stopped
}

describe('a private callback belongs to one lease and to the last verified keyboard hand', () => {
  it('never grants the original opener a handoff even when named as the last holder', async () => {
    const capture = vi.fn(async () => source)
    const self = { handle: opener, publicKey: 'fixture-opener' }
    const stopped = onOpen(async () => true, capture)
    expect(await stopped({ ...clean, by: self, hand: self, via: 'named', nominee: opener })).toMatchObject({ code: 'not-found' })
    expect(capture).not.toHaveBeenCalled()
  })

  it('requires the specific start, even when the same opener reuses the same mounted work', async () => {
    const capture = vi.fn(async () => source)
    const remember = vi.fn(async () => {})
    const callback = stopHandler(team, opener, original, async () => true, capture, remember)
    expect(await callback.stopped(clean)).toMatchObject({ code: 'not-found' })
    for (const invalid of ['T:', original, addressOf('other', randomUUID()), addressOf(team, 'old')]) {
      expect(() => callback.bindTerminal(invalid)).toThrow('not-found')
    }
    const current = addressOf(team, randomUUID())
    callback.bindTerminal(current)
    expect(() => callback.bindTerminal(address)).toThrow('not-found')
    expect(await callback.stopped(clean)).toMatchObject({ code: 'not-found' })
    expect(capture).not.toHaveBeenCalled()
    expect(remember).not.toHaveBeenCalled()
    expect(await callback.stopped({ ...clean, address: current })).toEqual({ ok: true, ...source })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(remember).toHaveBeenCalledExactlyOnceWith(by, { address: current, requestId: clean.requestId }, source.work)
  })

  it('requires an exact nominee or an observed full interval, including after an offline departure', async () => {
    const capture = vi.fn(async () => source)
    const verify = vi.fn(async () => true)
    const invalid = [
      { ...clean, nominee: other.handle }, { ...clean, nominee: undefined },
      { ...event, via: 'owner' }, { ...event, via: 'absent' }, { ...event, via: 'idle' },
      { ...idle, idleMs: 4099 }, { ...idle, idleMs: Infinity }, { ...idle, idleMs: NaN },
      { ...idle, requiredMs: 0 }, { ...idle, requiredMs: -1 }, { ...idle, requiredMs: 0.1 },
    ]
    for (const stop of invalid) {
      expect(await onOpen(verify, capture)(stop as StopResult)).toMatchObject({ code: 'not-found' })
    }
    expect(verify).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(await onOpen(verify, capture)({ ...idle, idleMs: 4101 })).toMatchObject({ ok: true })
  })

  it('keeps a nomination, a previous hand or a drive letter from becoming a grant', async () => {
    const verify = vi.fn(async () => true)
    const capture = vi.fn(async () => source)
    const wrong = [
      { requestId: original }, { requestId: undefined }, { epoch: 1 }, { epoch: NaN }, { via: undefined }, { via: 'invited' }, { work: nonce() }, { work: 'T:' },
      { opener: other.handle }, { by: other }, { hand: other, epoch: 3 }, { hand: { ...by, publicKey: 'changed' } },
      { hand: { ...by, site: 'elsewhere' } }, { hand: { handle: opener, publicKey: 'x' }, by: { handle: opener, publicKey: 'x' } },
    ]
    for (const delta of wrong) {
      const stop = onOpen(verify, capture)
      expect(await stop({ ...clean, ...delta } as StopResult)).toMatchObject({ code: 'not-found' })
    }
    expect(verify).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  })

  it('does not sample a running terminal, unknown cleanup, shell exit, or a stop with leftovers', async () => {
    const capture = vi.fn(async () => source)
    const stop = onOpen(async () => true, capture)
    for (const delta of [{ reason: 'running' }, { reason: 'cleanup-unconfirmed' }, { reason: 'host-gone' },
      { reason: 'shell-exit' }, { reason: 'deadline' }, { leftovers: [123] }, { leftovers: null },
      { leftovers: '' }, { leftovers: { length: 0 } }]) {
      expect(await stop({ ...clean, ...delta } as StopResult)).toEqual({ ok: false, code: 'cleanup-unconfirmed', next: '终端还没停干净' })
    }
    expect(capture).not.toHaveBeenCalled()
    expect(await stop(clean)).toEqual({ ok: true, ...source })
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it.each(['named', 'idle'] as const)('issues at most one work for a clean %s transfer', async via => {
    expect(diskNotice).toBe('接手的人能把这里的内容存成他自己的一版')
    const capture = vi.fn(async () => source)
    const stop = onOpen(async () => true, capture)
    const proof = via === 'named' ? clean : idle
    const current = vi.fn(() => true)
    const answers = await Promise.all([stop(proof, current), stop(proof, current)])
    expect(answers.filter(x => x.ok)).toEqual([{ ok: true, ...source }])
    expect(answers.filter(x => !x.ok)).toMatchObject([{ code: 'not-found' }])
    expect(capture).toHaveBeenCalledExactlyOnceWith(by, current)
    expect(current).toHaveBeenCalled()
  })

  it('retains no receipt if the terminal withdraws its decision during the async capture', async () => {
    let valid = true
    const current = () => valid
    const capture = vi.fn(async (signer: typeof by, live: () => boolean) => {
      expect(signer).toEqual(by)
      expect(live).toBe(current)
      expect(live()).toBe(true)
      await Promise.resolve()
      valid = false
      return source
    })
    const remember = vi.fn(async () => {})
    const lease = stopHandler(team, opener, original, async () => true, capture, remember)
    lease.bindTerminal(address)
    expect(await lease.stopped(clean, current)).toMatchObject({ ok: false, code: 'not-found' })
    expect(capture).toHaveBeenCalledExactlyOnceWith(by, current)
    expect(remember).not.toHaveBeenCalled()
    valid = true
    expect(await lease.stopped(clean, current)).toMatchObject({ code: 'not-found' })
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it.each([0, 1, 2])('rechecks revocation before delivery (checks allowed %i)', async allowed => {
    let count = 0
    const capture = vi.fn(async () => source)
    const stop = onOpen(async () => count++ < allowed, capture)
    const denied = await stop(clean)
    expect(denied).toMatchObject({ ok: false, code: 'not-found' })
    expect(denied).not.toHaveProperty('work')
    expect(capture).toHaveBeenCalledTimes(Math.min(allowed, 1))
  })
})

describe('a save uses a private frozen work, never an inherited local path', () => {
  const action = { team, requestId: randomUUID(), act: 'save' as const, work }
  it('accepts only the opaque ID as a save or close field and never accepts a client stop assertion', () => {
    expect(parseAction(action)).toEqual(action)
    expect(parseAction({ ...action, act: 'close' })?.act).toBe('close')
    for (const extra of [clean, { actor: by }, { stop: clean }, { hand: by }, { work: 'h-../' }, { work: 'h-' + work }]) {
      expect(parseAction({ ...action, ...extra })).toBeUndefined()
    }
  })

  it('retains frozen bytes across a restart, fencing by key, site and team even with the work ID', async () => {
    const folder = home(), privateRoot = home(), target = home()
    const actor = { ...by, site: 'host-a', home: 'host-a' }
    const store = new Handoffs(privateRoot, team)
    await writeFile(join(folder, 'file'), Buffer.from([0, 255, 1]))
    const delta = await changes(folder, empty())
    await expect(store.issue(actor, saved, delta, () => false)).rejects.toMatchObject({ code: 'not-found' })
    expect(await readdir(join(privateRoot, 'handoffs'))).toEqual([])
    const ticket = await store.issue(actor, saved, delta, () => true)
    expect(ticket.openedFrom).toBe(saved.commit)
    await writeFile(join(folder, 'file'), 'later')
    const next = new Handoffs(privateRoot, team)
    for (const wrong of [other, by, { ...actor, site: 'host-b' }, { ...actor, publicKey: 'new' }]) {
      await expect(next.open(wrong, ticket.work)).rejects.toMatchObject({ code: 'not-found' })
    }
    await expect(new Handoffs(privateRoot, 'other').open(actor, ticket.work)).rejects.toMatchObject({ code: 'not-found' })
    const left = await store.open(actor, ticket.work)
    const right = await next.open(actor, ticket.work)
    await populate(target, left.record.delta)
    expect(await readFile(join(target, 'file'))).toEqual(Buffer.from([0, 255, 1]))
    expect(await readFile(join(folder, 'file'), 'utf8')).toBe('later')
    const results = await Promise.allSettled([left.reserve(nonce()), right.reserve(nonce())])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'unresolved' } }])
    const file = join(privateRoot, 'handoffs', ticket.work + '.json')
    const data = await readFile(file, 'utf8')
    expect(data).not.toContain(by.publicKey)
    await writeFile(file, data.replace(saved.commit, '1'.repeat(66)))
    await expect(store.open(actor, ticket.work)).rejects.toMatchObject({ code: 'unresolved' })
  })

  it('reuses only a live receipt from that signer, request, address and host without a second capture', async () => {
    const folder = home()
    const dir = home()
    const actor = { ...by, site: 'host', home: 'origin' }
    const store = new Handoffs(dir, team)
    const ref = { address, requestId: randomUUID() }
    const ticket = await store.issue(actor, saved, await changes(folder, empty()), () => true)
    await expect(store.receipt(actor, ref)).rejects.toMatchObject({ code: 'not-found' })
    await store.remember(actor, ref, ticket.work)
    await expect(store.remember(actor, ref, work)).rejects.toMatchObject({ code: 'EEXIST' })
    const reloaded = new Handoffs(dir, team)
    for (const wrong of [{ ...ref, address: addressOf(team, randomUUID()) },
      { ...ref, requestId: randomUUID() }, { ...ref, requestId: '../' }]) {
      await expect(reloaded.receipt(actor, wrong)).rejects.toMatchObject({ code: 'not-found' })
    }
    for (const wrong of [other, by, { ...actor, publicKey: 'new' }, { ...actor, site: 'other' }]) {
      await expect(reloaded.receipt(wrong, ref)).rejects.toMatchObject({ code: 'not-found' })
    }
    await expect(new Handoffs(dir, 'another').receipt(actor, ref)).rejects.toMatchObject({ code: 'not-found' })
    expect(await reloaded.receipt(actor, ref)).toEqual(ticket)
    const pending = await reloaded.open(actor, ticket.work)
    await pending.reserve(nonce())
    await expect(reloaded.receipt(actor, ref)).rejects.toMatchObject({ code: 'not-found' })
    await pending.close()
    await expect(reloaded.receipt(actor, ref)).rejects.toMatchObject({ code: 'not-found' })
  })

  it('routes a sealed work with no upload and no guest worktree', async () => {
    const directory = home()
    const send = vi.fn(async () => ({ ok: false as const, code: 'not-found' as const, next: 'absent' }))
    const replica = new Replica()
    const opts = { directory, executable: '', authority: 'remote', admitted: () => true }
    for (const act of ['save', 'close'] as const) {
      const reply = await replica.request(opts, by, { ...action, act }, send)
      expect(reply).toMatchObject({ code: 'not-found' })
    }
    expect(send.mock.calls).toEqual([[], []])
    expect(await readdir(directory)).toEqual([])
  })
})
