// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { admit, Capacity, thresholds, type Usage } from '../../src/disk/capacity.ts'
import { once } from '../../src/disk/requests.ts'
import { Outbox } from '../../src/disk/outbox.ts'
import { CloseCheck } from '../../src/disk/team.ts'
import { DiskError } from '../../src/disk/address.ts'
import type { Action } from '../../src/disk/protocol.ts'

const MiB = 2 ** 20
const team = 'desk/canvas/trial'
async function setup(name = team) {
  const directory = mkdtempSync(join(tmpdir(), 'disk-capacity-'))
  const key = join(directory, 'team.json')
  const header = JSON.stringify({ format: 1, team: name })
  await writeFile(key, header)
  const fixed = Buffer.byteLength(header)
  const file = async (path: string, bytes: number) => {
    await mkdir(dirname(join(directory, path)), { recursive: true })
    await writeFile(join(directory, path), '')
    await truncate(join(directory, path), bytes)
  }
  return { directory, key, fixed, file, where: { directory, quotaMiB: 1 } }
}

describe('per-team soft disk admission', () => {
  it('charges main history, proposals, decisions and interrupted records to the same team', async () => {
    const { file, where, fixed } = await setup()
    await file('main/versions/one/1.json', 101)
    await file('main/proposals/one.json', 102)
    await file('main/holders/1.json', 103)
    await file('main/rejected/one.json', 104)
    await file('main/approvals/one.json', 105)
    await file('main/pending/here.json', 106)
    await file('main/pending/draft.part', 107)
    const usage = await new Capacity().inspect(team, where)
    expect(usage).toMatchObject({ usedBytes: fixed + 728,
      breakdown: { versions: 101, records: fixed + 520, temporary: 107, other: 0 } })
  })

  it('only reuses an immutable base to reject dirty closes, and always observes current file names', async () => {
    const check = new CloseCheck()
    const work = 'a'.repeat(32)
    const saved = { branch: 'seed', commit: '1'.repeat(66) }
    const lease = { member: 'alpha', piece: 'story', seen: null, saved,
      drive: { ...saved, branch: 'work-' + work, workspace: 'test', path: 'X:\\', readOnly: false } }
    const read = vi.fn(async () => new Map([['a', 'changed']]))
    check.remember(team, work, saved.commit, new Map([['a', 'base']]))
    await check.reject(team, 'different', lease, read)
    await check.reject('another', work, lease, read)
    await check.reject(team, work, { ...lease, saved: { ...saved, commit: '2'.repeat(66) } }, read)
    expect(read).not.toHaveBeenCalled()
    await expect(check.reject(team, work, lease, read)).rejects.toMatchObject({ code: 'dirty', paths: ['a'] })
    read.mockResolvedValueOnce(new Map([['b', 'changed']]))
    await expect(check.reject(team, work, lease, read)).rejects.toMatchObject({ code: 'dirty', paths: ['a', 'b'] })
    read.mockResolvedValueOnce(new Map([['a', 'base']]))
    await check.reject(team, work, lease, read)
    await check.reject(team, work, lease, read)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('uses one positive owner setting with exact thresholds', () => {
    expect(thresholds()).toEqual({ warningBytes: 192 * MiB, pauseBytes: 224 * MiB, limitBytes: 256 * MiB })
    expect(thresholds(32)).toEqual({ warningBytes: 24 * MiB, pauseBytes: 28 * MiB, limitBytes: 32 * MiB })
    for (const bad of ['1', false, null, NaN, Infinity, 1.5, 0, -1, Number.MAX_SAFE_INTEGER]) {
      expect(() => thresholds(bad)).toThrow('invalid')
    }
  })

  it('accounts for every file including the outbox, unclassified data, failed attempts and transient files', async () => {
    const { fixed, where, file } = await setup()
    const files: Record<string, number> = {
      'root/home/store/team/store.sqlite': 100, 'versions/key/1.json': 1,
      'root/home/trace/calls.jsonl': 314,
      'root/home/store/team/store.sqlite-wal': 200, 'root/home/store/team/store.sqlite-shm': 2, 'versions/key/2.json.part': 3,
      'root/windows-winfsp/id/runtime/main.sqlite': 300, 'root/windows-winfsp/id/runtime/second.sqlite': 4,
      'handoffs/h.json': 400, 'handoffs/h.json.attempt': 5, 'open/t.copy': 500,
      'requests/a.intent': 600, 'stop-receipts/x.json': 6, 'root/windows-winfsp/id/ticket.dpapi': 7,
      'open/t.json': 700, 'pending/o.json': 8, 'conflicts/z': 9, 'checkouts/r': 10, 'new-data.bin': 800,
    }
    for (const [k, v] of Object.entries(files)) await file(k, v)
    const seen = await new Capacity().inspect(team, where)
    expect(seen.usedBytes).toBe(fixed + Object.values(files).reduce((a, b) => a+b))
    expect(seen.breakdown).toEqual({ versions: 101, temporary: 205, workspaces: 304, handoffs: 400,
      outbox: 500, receipts: 613, records: 732 + fixed, traces: 314, other: 800 })
    expect(seen.quotaState).toBe('normal')
    expect(seen.growthBytes).toBeNull()
    expect(JSON.stringify(seen)).not.toContain(where.directory)
  })

  it('reports transitions once, including relief after an owner adjustment, with the sources of growth', async () => {
    const { where, fixed, file } = await setup()
    const posted: Usage[] = []
    const observed = new Capacity((owner, usage) => { expect(owner).toBe(team); posted.push(usage) })
    for (const [bytes, level] of [
      [MiB * .75 - 1, 'normal'], [MiB * .75, 'warning'], [MiB * .875 - 1, 'warning'],
      [MiB * .875, 'paused'], [MiB - 1, 'paused'], [MiB, 'full'], [MiB + 5, 'full'],
    ] as const) {
      await file('root/windows-winfsp/volume/runtime/overlay.sqlite', bytes - fixed)
      const usage = await observed.inspect(team, where)
      expect(usage.quotaState).toBe(level)
      expect(usage.usedBytes).toBe(bytes)
      if (level === 'paused' || level === 'full') expect(() => admit(usage, 'open')).toThrow('quota')
      else expect(() => admit(usage, 'open')).not.toThrow()
      if (level === 'full') expect(() => admit(usage, 'write')).toThrow('quota')
      else expect(() => admit(usage, 'write')).not.toThrow()
      expect(() => admit(usage, 'write', MiB - bytes + 16)).toThrow('quota')
    }
    await observed.inspect(team, { ...where, quotaMiB: 2 })
    expect(posted.map(p => p.quotaState)).toEqual(['warning', 'paused', 'full', 'normal'])
    expect(posted[0]?.growthBytes?.workspaces).toBe(1)
    expect(posted[1]?.growthBytes?.workspaces).toBe(1)
    expect(posted[2]?.growthBytes?.workspaces).toBe(1)
    const quiet = await observed.inspect(team, { ...where, quotaMiB: 2 })
    expect(quiet.growthBytes?.workspaces).toBe(5)
    expect(quiet.changedAt).toBe(posted[3]?.changedAt)
    expect(quiet.since).toBe(posted[3]?.since)
    expect(quiet.changedAt).toBeTruthy()
    expect(quiet.since).toBeTruthy()
  })

  it('leaves a missing team absent and reports incomplete counts as unknown', async () => {
    const { where, file } = await setup()
    const observer = new Capacity()
    const path = join(where.directory, 'absent')
    expect((await observer.inspect(team, { directory: path })).usedBytes).toBe(0)
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await observer.inspect('other', where)).usedBytes).toBeNull()
    await file('record', 50)
    await link(join(where.directory, 'record'), join(where.directory, 'alias'))
    const seen = await observer.inspect(team, where)
    expect(seen).toMatchObject({ quotaState: 'unknown', usedBytes: null, growthBytes: null, breakdown: null })
    expect(() => admit(seen, 'open')).toThrow('unavailable')
  })

  it('never follows an out-of-root directory link', async () => {
    const outside = await setup('outside')
    const { where } = await setup()
    await symlink(outside.directory, join(where.directory, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const seen = await new Capacity().inspect(team, where)
    expect(seen.quotaState).toBe('unknown')
    expect(seen.usedBytes).toBeNull()
    expect(JSON.stringify(seen)).not.toContain('outside')
    expect(JSON.parse(await readFile(outside.key, 'utf8')).team).toBe('outside')
  })

  it('serializes new growth on this root without blocking an independent team, even when the warning sink fails', async () => {
    const a = await setup()
    const b = await setup('other')
    const observer = new Capacity(() => { throw Error('delivery failed') })
    const events: string[] = []
    const first = observer.run(team, a.where, async scope => {
      await scope.allow('write')
      events.push('first')
      await a.file('new', MiB - a.fixed)
      expect((await observer.inspect('other', b.where)).quotaState).toBe('normal')
      events.push('other')
    })
    const second = observer.run(team, a.where, async scope => {
      events.push('second')
      await scope.allow('write')
    })
    const result = await Promise.allSettled([first, second])
    expect(result[0].status).toBe('fulfilled')
    expect(result[1]).toMatchObject({ status: 'rejected', reason: { code: 'quota' } })
    expect(events).toEqual(['first', 'other', 'second'])
    expect((await observer.inspect(team, a.where)).quotaState).toBe('full')
  })

  it('does not create an intent for a denied edit or charge extra to recover an accepted receipt', async () => {
    const { directory } = await setup()
    const who = { handle: 'alice', publicKey: 'fixture' }
    const action: Action = { act: 'write', team, requestId: randomUUID(), at: 'a/b', text: 'trial', ifVersion: null }
    const ok = { ok: true as const, team, caller: who.handle, act: action.act, requestId: action.requestId }
    const execute = vi.fn(async () => ok)
    const check = async () => {}
    const deny = vi.fn(async () => { throw new DiskError('quota') })
    const run = (gate: () => Promise<void>) => once(directory, who, action, execute, check, undefined, undefined, gate)
    await expect(run(deny)).rejects.toThrow('quota')
    expect(await readdir(directory)).toEqual(['team.json'])
    expect(await run(check)).toEqual(ok)
    expect(await run(deny)).toEqual(ok)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(deny).toHaveBeenCalledTimes(1)
  })

  it('only writes a close receipt after checking a real release, and before any irreversible step', async () => {
    const { directory } = await setup()
    const who = { handle: 'alice', publicKey: 'fixture' }
    const action: Action = { act: 'close', work: 'd'.repeat(32), requestId: randomUUID(), team }
    const deny = async () => ({ ok: false as const, code: 'not-found' as const, next: 'check' })
    const release = async () => 'release-only' as const
    const run = (perform: Parameters<typeof once>[3]) =>
      once(directory, who, action, perform, async () => {}, undefined, undefined, release)
    expect(await run(deny)).toMatchObject({ code: 'not-found' })
    expect(await readdir(directory)).toEqual(['team.json'])
    const ok = { ok: true as const, act: action.act, requestId: action.requestId, team, caller: who.handle }
    const close = vi.fn(async (reserve?: () => Promise<void>) => {
      expect(reserve).toBeDefined()
      await reserve!()
      expect((await readdir(join(directory, 'requests'))).filter(x => x.endsWith('.intent'))).toHaveLength(1)
      return ok
    })
    expect(await run(close)).toEqual(ok)
    expect(await run(close)).toEqual(ok)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('distinguishes an explicit quota refusal from a lost reply and keeps the frozen edit', async () => {
    const { directory } = await setup()
    const origin = await setup()
    const who = { handle: 'alice', publicKey: 'fixture' }
    const work = 'a'.repeat(32)
    const action: Action = { act: 'save', team, work, requestId: randomUUID() }
    await mkdir(join(directory, 'open'))
    await Outbox.start(directory, team, 'host', who, work, new Map(), null)
    const read = () => Outbox.read(directory, team, 'host', who, work)
    const box = await read()
    await expect(box.reserve(action, origin.directory, async () => { throw new DiskError('quota') })).rejects.toThrow('quota')
    expect((await read()).pending).toBeUndefined()
    await box.reserve(action, origin.directory)
    await box.sending()
    const sent = await read()
    expect(sent.waiting(action.requestId)).toMatchObject({ delivery: 'uncertain' })
    await expect(sent.noSpace(randomUUID())).rejects.toThrow('unresolved')
    expect((await read()).pending?.sent).toBe(true)
    await origin.file('later', 15)
    await sent.noSpace(action.requestId)
    const waiting = await read()
    expect(waiting.waiting(action.requestId)).toMatchObject({ delivery: 'waiting' })
    expect(await waiting.reserve(action, origin.directory)).toMatchObject({ sent: false, payload: box.pending!.payload })
  })
})
