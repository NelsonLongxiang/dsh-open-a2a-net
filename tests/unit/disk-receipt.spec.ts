// @vitest-environment node
/** A confirmed LayerFS Commit with no published address must never invite a second edit. */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { World } from '../fixtures/disk-cli.ts'
import { History } from '../../src/disk/history.ts'
import { inspectCleanup, pendingCleanup, transition } from '../../src/disk/cleanup.ts'
import { TeamDisk } from '../../src/disk/team.ts'
import { drafts } from '../../src/disk/drafts.ts'
import { LayerFS } from '../../src/disk/layerfs.ts'
import { DiskNode } from '../../src/disk/node.ts'
import { parseAction, type Action } from '../../src/disk/protocol.ts'

const io = vi.hoisted(() => ({ world: undefined as World | undefined }))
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
  return { ...real, default: real, readdir: (p: string, ...rest: never[]) => real.readdir(io.world?.local(p) ?? p, ...rest) }
})

const original = Object.getOwnPropertyDescriptor(process, 'platform')!
const who = { handle: 'alice', publicKey: 'do-not-store' }
const team = 'dsh/canvas/desk'
const edit = () => ({ act: 'write' as const, team, at: 'report/log.json', text: 'private-contents', ifVersion: null, requestId: randomUUID() })
const inspect = (check: string) => ({ act: 'look' as const, team, requestId: randomUUID(), check })
let directory: string, world: World, node: DiskNode, members: string[]
const restart = () => new DiskNode({
  members: () => members,
  binding: () => ({ directory, executable: join(world.base, 'layerfs.exe') }),
})
const calls = (cmd: string) => world.calls.filter(a => a.slice(0, 2).join(' ') === cmd).length
const pending = () => readdirSync(join(directory, 'pending'))
const busy = () => {
  world.before = args => {
    if (args[1] === 'unmount') {
      world.before = undefined
      World.fail('Busy')
    }
  }
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'disk-receipt-'))
  directory = join(root, 'team')
  members = ['alice', 'bob']
  io.world = world = new World(root)
  node = restart()
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' })
})
afterEach(() => { Object.defineProperty(process, 'platform', original) })

describe('checking an edit after a lost or unresolved reply', () => {
  it('prevents a new ID from resubmitting a pending piece without blocking another member or piece', async () => {
    const original = edit()
    busy()
    const first = await node.request(who, original)
    expect(first).toMatchObject({ ok: false, code: 'unresolved', attempt: expect.stringMatching(/^[a-f0-9]{32}$/) })
    expect(pending()).toHaveLength(1)
    const before = world.calls.length
    const again = await node.request(who, edit())
    expect(again).toMatchObject({ ok: false, code: 'unresolved', next: expect.stringContaining('original') })
    expect(await node.request(who, { ...edit(), at: 'report/different' })).toMatchObject({ ok: false, code: 'unresolved' })
    expect(world.calls).toHaveLength(before)
    expect(await node.request(who, { ...edit(), at: 'other/new' })).toMatchObject({ ok: true })
    expect(await node.request({ handle: 'bob', publicKey: 'b' }, edit())).toMatchObject({ ok: true })
    expect(calls('workspace commit')).toBe(3)
    expect(pending()).toHaveLength(1)
  })

  it('checks the original attempt without a drive, follows startup recovery and pins the exact version', async () => {
    const original = edit()
    busy()
    const first = await node.request(who, original)
    if (first.ok || !first.attempt) throw Error('expected an interrupted unmount')
    const { attempt } = first
    const old = world.attempts.get('v-' + attempt + ' ' + attempt)!.commit
    const check = inspect(original.requestId)
    const before = world.calls.length
    const restarted = restart()
    expect(await restarted.request(who, check)).toMatchObject({
      ok: false, code: 'unresolved', requestId: check.requestId, check: original.requestId, attempt, pending: true,
    })
    expect(pending()).toEqual([attempt + '.json'])
    expect(world.calls).toHaveLength(before)
    const other = await restarted.request(who, { ...edit(), at: 'other/note' })
    expect(other).toMatchObject({ ok: true })
    expect(pending()).toEqual([])
    const next = await restarted.request(who, { ...edit(), text: 'later', ifVersion: old })
    expect(next).toMatchObject({ ok: true })
    const count = world.calls.length
    const result = await restarted.request(who, inspect(original.requestId))
    expect(result).toMatchObject({ ok: true, act: 'look', kind: 'receipt', check: original.requestId, attempt,
      version: old, at: 'a2a://dsh%2Fcanvas%2Fdesk/alice/report/log.json@' + old })
    expect(await restarted.request(who, original)).toMatchObject({ ok: true, act: 'write', requestId: original.requestId, version: old })
    expect(await restarted.request(who, { ...original, text: 'changed' })).toMatchObject({ code: 'duplicate' })
    expect(world.calls).toHaveLength(count)
    expect(calls('workspace commit')).toBe(3)
  })

  it('requires the same author, current roster, signing key and peer on each lookup', async () => {
    const original = edit()
    const site = 'https://peer.example'
    const actor = { ...who, site }
    const value = await node.request(actor, original, { site })
    expect(value).toMatchObject({ ok: true })
    const query = inspect(original.requestId)
    const before = world.calls.length
    expect(await node.request(actor, query, { site })).toMatchObject({ ok: true, kind: 'receipt', check: original.requestId })
    const absent = { ok: false, code: 'not-found' }
    expect(await node.request(who, query)).toMatchObject(absent)
    expect(await node.request({ ...actor, handle: 'bob' }, query, { site })).toMatchObject(absent)
    expect(await node.request({ ...actor, publicKey: 'changed' }, query, { site })).toMatchObject(absent)
    expect(await node.request({ ...actor, site: 'elsewhere' }, query, { site: 'elsewhere' })).toMatchObject(absent)
    expect(await node.request(actor, inspect(randomUUID()), { site })).toMatchObject(absent)
    members = ['bob']
    expect(await node.request(actor, query, { site })).toMatchObject(absent)
    expect(world.calls).toHaveLength(before)
    for (const file of readdirSync(join(directory, 'requests'))) {
      expect(readFileSync(join(directory, 'requests', file), 'utf8')).not.toMatch(/private-contents|do-not-store/)
    }
  })


  it('can prove a recovered publication even if the final receipt file was never created', async () => {
    const action = edit()
    busy()
    const answer = await node.request(who, action)
    if (answer.ok || !answer.attempt) throw Error('expected unresolved attempt')
    const records = join(directory, 'requests')
    const file = readdirSync(records).find(f => f.endsWith('.json'))!
    unlinkSync(join(records, file))
    const restarted = restart()
    const before = world.calls.length
    expect(await restarted.request(who, inspect(action.requestId)))
      .toMatchObject({ ok: false, code: 'unresolved', pending: true, attempt: answer.attempt })
    expect(world.calls).toHaveLength(before)
    expect(await restarted.request(who, action)).toMatchObject({ ok: true, act: 'write', attempt: answer.attempt })
    expect(calls('workspace commit')).toBe(1)
    expect(pending()).toEqual([])
    expect(readdirSync(records)).not.toContain(file)
  })

  it('does not mistake another winner for the interrupted attempt or return its address', async () => {
    const action = edit()
    busy()
    const answer = await node.request(who, action)
    if (answer.ok || !answer.attempt) throw Error('expected unresolved attempt')
    const history = new History(directory)
    const [intent] = await history.pending()
    const second = 'b'.repeat(32)
    const winner = { ...intent!, attempt: second, branch: 'v-' + second }
    const version = '12' + 'c'.repeat(64)
    await history.publish(winner, version)
    const q = inspect(action.requestId)
    const before = world.calls.length
    expect(await node.request(who, q)).toMatchObject({ code: 'unresolved', attempt: answer.attempt, pending: true })
    expect(world.calls).toHaveLength(before)
    const restarted = restart()
    const conflict = { ok: false, code: 'conflict', attempt: answer.attempt, last: version }
    expect(await restarted.request(who, action)).toMatchObject(conflict)
    const result = await restarted.request(who, inspect(action.requestId))
    expect(result).toMatchObject(conflict)
    expect(result).not.toHaveProperty('at')
    expect(result).not.toHaveProperty('kept')
    expect(calls('workspace commit')).toBe(1)
    expect(pending()).toEqual([])
    expect(readdirSync(join(directory, 'conflicts'))).toEqual([answer.attempt + '.json'])
  })

  it('does not confirm a different attempt, close receipt or newly unreadable result', async () => {
    const original = edit()
    busy()
    const reply = await node.request(who, original)
    if (reply.ok || !reply.attempt) throw Error('expected unresolved attempt')
    const q = inspect(original.requestId)
    const path = join(directory, 'requests')
    const target = join(path, readdirSync(path).find(file => file.endsWith('.attempt'))!)
    const pointer = JSON.parse(readFileSync(target, 'utf8'))
    const before = world.calls.length
    writeFileSync(target, JSON.stringify({ ...pointer, attempt: 'e'.repeat(32) }))
    expect(await node.request(who, q)).toMatchObject({ ok: false, code: 'unresolved' })
    expect(world.calls).toHaveLength(before)
    const close: Action = { act: 'close', team, requestId: randomUUID(), work: 'b'.repeat(32) }
    expect(await node.request(who, close)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await node.request(who, inspect(close.requestId))).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('never starts a disk to check a receipt and never mixes a receipt with a content lookup', async () => {
    const good = inspect(randomUUID())
    expect(parseAction(good)).toEqual(good)
    for (const bad of [{ ...good, check: 'x' }, { ...good, at: 'report' }, { ...good, find: 'x' }, { ...edit(), check: good.check }]) {
      expect(parseAction(bad)).toBeUndefined()
    }
    expect(await node.request(who, good)).toMatchObject({ ok: false, code: 'not-found' })
    expect(world.calls).toHaveLength(0)
  })
})

describe('host custody after a confirmed save', () => {
  const executable = () => join(world.base, 'layerfs.exe')
  const disk = () => TeamDisk.connect({ directory, executable: executable(), team, members })
  const current = async (work: string) => (await pendingCleanup(directory, team, work))!
  const guardedCalls = () => world.calls.filter(a => a.includes('--if-unchanged'))

  async function editor(saved = true) {
    const opened = await node.request(who, { team, act: 'open', piece: 'draft', requestId: randomUUID() })
    if (!opened.ok || typeof opened.path !== 'string' || typeof opened.work !== 'string') throw Error('missing editor')
    const { work, path } = opened
    const file = join(path, 'note.md')
    let version: string | undefined
    if (saved) {
      writeFileSync(file, 'protected')
      const result = await node.request(who, { team, act: 'save', work, requestId: randomUUID() })
      if (!result.ok || typeof result.version !== 'string') throw Error('missing version')
      version = result.version
    }
    const control = { stamp: 'a'.repeat(168), heldBy: 'root-directory', answer: 'Busy' }
    const id = (await new History(directory).resume(who.handle, work)).drive.workspace
    world.before = a => {
      if (a[1] !== 'unmount' || a[2] !== id) return
      if (a[3] === '--if-unchanged' && a[4] !== control.stamp) World.fail('Conflict')
      if (control.answer !== 'ack' && control.answer !== 'no-ack') World.fail(control.answer)
    }
    world.after = (a, result) => {
      if (a[1] === 'status' && a.includes('--close-check')) return { ...result, close_stamp: control.stamp, held_by: control.heldBy }
      if (a[1] === 'unmount' && a[2] === id) return control.answer === 'ack' ? { ...result, outcome: 'unmounted' } : { ok: true }
    }
    const close = { team, act: 'close' as const, work, requestId: randomUUID() }
    return { file, work, id, version, close, control }
  }


  it('missing status after first Busy leaves an open lease and unknown draft, no cleanup receipt', async () => {
    const d = await editor()
    const first = world.before
    let sawBusy = false
    world.before = args => {
      if (args[2] === d.id && args[1] === 'status' && sawBusy) World.fail('NotFound')
      if (args[2] === d.id && args[1] === 'unmount') sawBusy = true
      return first?.(args)
    }
    const stop = node.startCleanup(() => [team])
    let reply
    try { reply = await node.request(who, d.close) } finally { stop() }
    expect(sawBusy).toBe(true)
    expect(reply).toMatchObject({ ok: false, code: 'not-found' })
    expect(guardedCalls()).toHaveLength(1)
    expect(await inspectCleanup(directory)).toEqual([])
    expect(await pendingCleanup(directory, team, d.work)).toBeUndefined()
    expect((await new History(directory).resume(who.handle, d.work)).seen).toBe(d.version)
    const list = await drafts(directory, null, false, new LayerFS(executable(), join(directory, 'root')))
    expect(list.incomplete).toBe(true)
    expect(list.entries).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ source: 'workspace', state: 'unknown' }) }))
    expect(readFileSync(d.file, 'utf8')).toBe('protected')
    expect(guardedCalls()).toHaveLength(1)
  })

  it('missing status in custody stays queued and never detaches, later a changed stamp blocks a stale request', async () => {
    const d = await queue()
    const host = await disk()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(d.job.nextAt)
    try {
      world.before = a => { if (a[2] === d.id && a[1] === 'status') World.fail('NotFound') }
      await host.collect(d.job)
      const next = await current(d.work)
      expect(next).toMatchObject({ state: 'queued', heldBy: 'unknown', delay: 4000, confirmedAt: null })
      clock.mockReturnValue(d.job.requestedAt + 600_002)
      await (await disk()).collect(next)
      expect(await inspectCleanup(directory)).toMatchObject([{ state: 'queued', overdue: true, confirmedAt: null, heldBy: 'unknown' }])
      const again = await current(d.work)
      clock.mockReturnValue(again.nextAt)
      world.before = undefined
      d.control.stamp = 'e'.repeat(168)
      d.control.heldBy = 'none'
      await host.collect(again)
      expect(await inspectCleanup(directory)).toMatchObject([{ state: 'changed', confirmedAt: null }])
      expect(readFileSync(d.file, 'utf8')).toBe('protected')
      expect(guardedCalls()).toHaveLength(1)
    } finally { clock.mockRestore() }
  })

  it('missing status in custody can close only after the same position is again proven and the original drive acknowledges', async () => {
    const d = await queue()
    const host = await disk()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(d.job.nextAt)
    try {
      world.before = a => { if (a[2] === d.id && a[1] === 'status') World.fail('NotFound') }
      await host.collect(d.job)
      const next = await current(d.work)
      expect(next).toMatchObject({ state: 'queued', confirmedAt: null, heldBy: 'unknown' })
      expect(guardedCalls()).toHaveLength(1)
      clock.mockReturnValue(next.nextAt)
      world.before = undefined
      d.control.heldBy = 'none'
      d.control.answer = 'ack'
      await host.collect(next)
      expect(guardedCalls()).toEqual(Array(2).fill(['workspace', 'unmount', d.id, '--if-unchanged', d.control.stamp]))
      expect(await inspectCleanup(directory)).toMatchObject([{ state: 'closed', confirmedAt: next.nextAt, version: d.version }])
      expect(await pendingCleanup(directory, team, d.work)).toBeUndefined()
    } finally { clock.mockRestore() }
  })

  it('NotFound from a claimed unmount leaves an unknown receipt even after a host restart', async () => {
    const d = await queue()
    const host = await disk()
    d.control.heldBy = 'none'
    d.control.answer = 'NotFound'
    const clock = vi.spyOn(Date, 'now').mockReturnValue(d.job.nextAt)
    try {
      await host.collect(d.job)
      const after = await current(d.work)
      expect(after).toMatchObject({ state: 'unknown', confirmedAt: null })
      clock.mockReturnValue(d.job.requestedAt + 600_001)
      d.control.answer = 'ack'
      await (await disk()).collect(after)
      expect(await inspectCleanup(directory)).toMatchObject([{ state: 'unknown', confirmedAt: null }])
      expect(guardedCalls()).toHaveLength(2)
      expect(readFileSync(d.file, 'utf8')).toBe('protected')
      expect((await new History(directory).resume(who.handle, d.work)).seen).toBe(d.version)
    } finally { clock.mockRestore() }
  })

  async function queue() {
    const draft = await editor()
    const stop = node.startCleanup(() => [team])
    let answer
    try { answer = await node.request(who, draft.close) } finally { stop() }
    expect(answer).toMatchObject({
      ok: true, act: 'close', closed: false, requestId: draft.close.requestId, version: draft.version,
      cleanup: { state: 'queued', requestId: draft.close.requestId, heldBy: 'root-directory' },
    })
    return { ...draft, answer, job: await current(draft.work) }
  }

  it('requires an actual host and distinguishes unsaved, dirty, leased, and uncertain work', async () => {
    const d = await editor()
    expect(await node.request(who, d.close)).toMatchObject({ code: 'busy' })
    expect(await inspectCleanup(directory)).toEqual([])
    const stop = node.startCleanup(() => [team])
    try {
      const close = () => node.request(who, { ...d.close, requestId: randomUUID() })
      const token = await node.attachTerminal(team, who, d.work)
      try { expect(await close()).toMatchObject({ code: 'busy' }) } finally { token.release() }
      writeFileSync(d.file, 'unsaved')
      expect(await close()).toMatchObject({ code: 'dirty' })
      writeFileSync(d.file, 'protected')
      d.control.answer = 'Unknown'
      expect(await close()).toMatchObject({ code: 'unresolved' })
      expect(guardedCalls()).toHaveLength(1)
      const fresh = await editor(false)
      expect(await node.request(who, fresh.close)).toMatchObject({ code: 'busy' })
      expect(await inspectCleanup(directory)).toEqual([])
    } finally { stop() }
  })

  it('holds real roots without another release, increases the interval, and lists the volume at ten minutes', async () => {
    const { work, close, answer, version, job, control, id } = await queue()
    const host = await disk()
    expect(guardedCalls()).toEqual([['workspace', 'unmount', id, '--if-unchanged', control.stamp]])
    const clock = vi.spyOn(Date, 'now').mockReturnValue(job.nextAt - 1)
    try {
      const count = world.calls.length
      await host.collect(job)
      expect(world.calls).toHaveLength(count)
      clock.mockReturnValue(job.nextAt)
      await host.collect(job)
      const next = await current(work)
      expect(next.delay).toBe(4000)
      expect(next.nextAt).toBe(job.nextAt + 4000)
      expect(guardedCalls()).toHaveLength(1)
      const store = new LayerFS(executable(), join(directory, 'root'))
      clock.mockReturnValue(job.requestedAt + 599_999)
      expect((await drafts(directory, null, false, store)).entries).toHaveLength(0)
      clock.mockReturnValue(job.requestedAt + 600_000)
      const listed = await drafts(directory, null, false, store)
      expect(listed.entries).toHaveLength(1)
      const row = listed.entries[0]!.item
      expect(row).toMatchObject({ member: who.handle, piece: 'draft', source: 'workspace', state: 'pending',
        cleanup: { requestId: close.requestId, version, elapsedMs: 600_000, confirmedAt: null, overdue: true } })
      for (const secret of [work, directory, id, control.stamp, who.publicKey, 'protected']) {
        expect(JSON.stringify(row)).not.toContain(secret)
      }
      expect(await restart().request(who, close)).toEqual(answer)
      expect(guardedCalls()).toHaveLength(1)
      control.heldBy = 'none'
      control.answer = 'ack'
      await host.collect(next)
      expect(await inspectCleanup(directory)).toMatchObject([{ requestId: close.requestId, version, state: 'closed',
        elapsedMs: 600_000, confirmedAt: job.requestedAt + 600_000, overdue: false }])
      expect(await pendingCleanup(directory, team, work)).toBeUndefined()
      expect(readdirSync(join(directory, 'open'))).toEqual([])
      expect(await restart().request(who, close)).toEqual(answer)
      expect(guardedCalls()).toHaveLength(2)
      expect(calls('workspace commit')).toBe(1)
    } finally { clock.mockRestore() }
  })

  it('records an explicit unchanged save on its own editor only and leaves the original publication intact', async () => {
    const first = await node.request(who, { ...edit(), at: 'draft/note.md' })
    if (!first.ok || typeof first.version !== 'string') throw Error('missing base')
    const owner = new History(directory)
    const piece = { member: who.handle, piece: 'draft' }
    const before = await owner.latest(piece)
    const a = await editor(false)
    const b = await editor(false)
    const save = { team, act: 'save' as const, work: a.work, requestId: randomUUID() }
    expect(await node.request(who, save)).toMatchObject({ ok: true, version: first.version })
    expect(await node.request(who, inspect(save.requestId))).toMatchObject({ ok: true, version: first.version })
    expect(await owner.latest(piece)).toEqual(before)
    expect((await owner.resume(who.handle, a.work)).unchanged).toEqual({ work: a.work, workspace: a.id, version: first.version })
    expect((await owner.resume(who.handle, b.work)).unchanged).toBeUndefined()
    world.before = args => { if (args.includes('--if-unchanged')) World.fail('Busy') }
    const other = restart()
    const done = other.startCleanup(() => [team])
    try {
      expect(await other.request(who, b.close)).toMatchObject({ ok: false, code: 'busy' })
      expect(await inspectCleanup(directory)).toEqual([])
      expect(await other.request(who, a.close)).toMatchObject({ ok: true, version: first.version, closed: false,
        cleanup: { state: 'queued', requestId: a.close.requestId } })
      expect(await pendingCleanup(directory, team, b.work)).toBeUndefined()
      expect((await current(a.work)).workspace).toBe(a.id)
      expect(await owner.latest(piece)).toEqual(before)
    } finally { done() }
  })

  it('applies the same explicit save rule when restoring an old version without new content', async () => {
    const first = await node.request(who, { ...edit(), at: 'draft/note.md', text: 'first' })
    if (!first.ok || typeof first.version !== 'string') throw Error('base')
    const second = await node.request(who, { ...edit(), at: 'draft/note.md', text: 'head', ifVersion: first.version })
    if (!second.ok || typeof second.version !== 'string') throw Error('head')
    const thawed = await node.request(who, { act: 'open', piece: 'draft', from: 'draft@' + first.version,
      team, requestId: randomUUID(), ifVersion: second.version })
    if (!thawed.ok || typeof thawed.path !== 'string' || typeof thawed.work !== 'string') throw Error('open')
    const { work, path } = thawed
    const file = join(path, 'note.md')
    expect(readFileSync(file, 'utf8')).toBe('first')
    writeFileSync(file, 'head')
    expect(await node.request(who, { team, act: 'save', work, requestId: randomUUID() }))
      .toMatchObject({ ok: true, version: second.version })
    const lease = await new History(directory).resume(who.handle, work)
    expect(lease.unchanged?.version).toBe(second.version)
    expect(lease.saved.commit).toBe(second.version)
    expect(lease.drive.commit).toBe(first.version)
    expect(await node.request(who, { act: 'close', work, team, requestId: randomUUID() }))
      .toMatchObject({ ok: true, closed: true, version: second.version })
  })

  it('bounds observations while a status is unavailable and never sends an unverified unmount', async () => {
    const { work, job, control } = await queue()
    const diskHost = await disk()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(job.nextAt)
    try {
      const before = world.calls.length
      world.before = args => { if (args.includes('--close-check')) World.fail('Unavailable') }
      await diskHost.collect(job)
      const next = await current(work)
      expect(next).toMatchObject({ state: 'queued', heldBy: 'unknown', delay: 4000, nextAt: job.nextAt + 4000 })
      clock.mockReturnValue(next.nextAt - 1)
      await diskHost.collect(next)
      expect(world.calls).toHaveLength(before + 1)
      expect(guardedCalls()).toHaveLength(1)
      clock.mockReturnValue(next.nextAt)
      world.before = undefined
      control.heldBy = 'none'
      control.answer = 'ack'
      await diskHost.collect(next)
      expect(guardedCalls()).toHaveLength(2)
      expect(await inspectCleanup(directory)).toMatchObject([{ state: 'closed', confirmedAt: next.nextAt }])
    } finally { clock.mockRestore() }
  })

  it('restores duty on startup while the original member is offline, with no disk request', async () => {
    const { job, work, control } = await queue()
    members = []
    control.heldBy = 'none'
    control.answer = 'ack'
    const clock = vi.spyOn(Date, 'now').mockReturnValue(job.nextAt)
    const stop = restart().startCleanup(() => [team])
    try {
      await vi.waitFor(async () => {
        expect(await pendingCleanup(directory, team, work)).toBeUndefined()
        expect(await inspectCleanup(directory)).toMatchObject([{ state: 'closed', confirmedAt: job.nextAt }])
      }, { timeout: 3000 })
      expect(guardedCalls()).toHaveLength(2)
      expect(calls('workspace commit')).toBe(1)
    } finally { stop(); clock.mockRestore() }
  })

  it.each(['changed', 'race', 'no-ack', 'unknown', 'crash'] as const)('protects the lease on %s', async failure => {
    const { job, work, control, file } = await queue()
    const host = await disk()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(job.nextAt)
    try {
      control.heldBy = 'none'
      if (failure === 'changed') {
        writeFileSync(file, 'after receipt')
        control.stamp = 'b'.repeat(168)
      }
      if (failure === 'race') control.answer = 'Conflict'
      if (failure === 'no-ack') control.answer = 'no-ack'
      if (failure === 'unknown') control.answer = 'Unknown'
      const row = failure === 'crash' ? await transition(directory, job, 'closing') : job
      await host.collect(row)
      const state = failure === 'changed' || failure === 'race' ? 'changed' : 'unknown'
      expect(await inspectCleanup(directory)).toMatchObject([{ state, confirmedAt: null }])
      if (failure === 'changed') expect(readFileSync(file, 'utf8')).toBe('after receipt')
      const n = guardedCalls().length
      expect(n).toBe(failure === 'changed' || failure === 'crash' ? 1 : 2)
      clock.mockReturnValue(job.requestedAt + 600_001)
      const pending = await pendingCleanup(directory, team, work)
      if (pending) await (await disk()).collect(pending)
      expect(guardedCalls()).toHaveLength(n)
      expect(readdirSync(join(directory, 'open'))).toEqual([work + '.json'])
    } finally { clock.mockRestore() }
  })

  it('cannot accept a forged holder or release someone else’s work through a changed job', async () => {
    const d = await editor()
    const stop = node.startCleanup(() => [team])
    try {
      d.control.heldBy = 'process-name'
      expect(await node.request(who, d.close)).toMatchObject({ code: 'unresolved' })
      expect(guardedCalls()).toHaveLength(0)
      expect(await inspectCleanup(directory)).toEqual([])
      d.control.heldBy = 'directory'
      const reply = await node.request(who, { ...d.close, requestId: randomUUID() })
      expect(reply).toMatchObject({ ok: true, closed: false, cleanup: { heldBy: 'directory' } })
    } finally { stop() }
    const job = await current(d.work)
    const path = join(directory, 'cleanup', d.work + '.json')
    const original = JSON.parse(readFileSync(path, 'utf8'))
    original.row.workspace = 'host:' + '1'.repeat(64)
    writeFileSync(path, JSON.stringify(original))
    await expect((await disk()).collect(job)).rejects.toThrow('unavailable')
    expect(guardedCalls()).toHaveLength(1)
    expect(readFileSync(d.file, 'utf8')).toBe('protected')
  })
})
