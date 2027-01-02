// @vitest-environment node
/** #1789. No installed filesystem driver or existing team is needed for these counterexamples. */
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { address, isCommit, pieceName, uri } from '../../src/disk/address.ts'
import { differences, look, put, scan, stage } from '../../src/disk/files.ts'
import { History, nonce, type Intent } from '../../src/disk/history.ts'
import { volume } from '../../src/disk/layerfs.ts'

const home = () => mkdtempSync(join(tmpdir(), 'disk-'))
const root = '32' + '1'.repeat(64), first = '12' + '2'.repeat(64), next = '12' + '3'.repeat(64)
const piece = { member: 'alice', piece: 'note' }

function proposal(n: number, previous: string | null): Intent {
  const attempt = nonce()
  return {
    ...piece, order: n, previous, message: 'message', attempt, branch: 'v-' + attempt, base: previous ?? root,
    workspace: 'host:' + '4'.repeat(64),
  }
}

describe('disk addresses and mount replies', () => {
  it('round trips the whole team and member and keeps the file and version separate', () => {
    const team = 'east/canvas/图纸@1b02abcd', key = { ...piece, member: 'alice@host' }
    const path = '一层/100% @todo.txt'
    const at = uri(team, key, first, path)
    expect(at.split('/')).toHaveLength(7)
    expect(address(team, 'bob', at)).toEqual({ ...key, path, version: first })
    expect(address(team, 'bob', 'draft/demo')).toEqual({ member: 'bob', piece: 'draft', path: 'demo' })
    expect(() => address('west', 'alice', at)).toThrow('not-found')
    expect(isCommit(first)).toBe(true)
    expect(isCommit(first.slice(0, 64))).toBe(false)
    expect(() => address(team, 'alice', 'draft/demo@' + first.slice(0, 8))).toThrow('invalid')
  })

  it('rejects raw and escaped traversal, streams, device names and ambiguous names before I/O', () => {
    for (const name of ['.', '..', '.../', 'a/../b', '%2e%2e', '%2F', '%5c', 'NUL', 'a/Com1.x', 'a/con .doc',
      'x%00', 'x%3afoo', 'x ', 'a%2e', '//srv', '%', 'D:%5cdir', 'a\\b', 'a//b', 'a@b@c']) {
      expect(() => address('t', 'me', 'draft/' + name), name).toThrow('invalid')
    }
    expect(pieceName('a-1')).toBe('a-1')
    for (const name of ['x'.repeat(21), 'D', 'x-', '-x', '.', '']) expect(() => pieceName(name)).toThrow('invalid')
  })

  it('keeps private WinFsp device paths out of interactive folders and validates staging roots exactly', () => {
    const pin = { branch: 'v-test', commit: first }
    const path = '\\\\?\\GLOBALROOT\\Device\\Volume{ABcd1122-1345-abcD-aBcD-0123456789AE}\\'
    const reply = { ...pin, read_only: true, project: 'team/disk', outcome: 'mounted', path,
      workspace: 'host:' + '7'.repeat(64) }
    expect(volume(reply, pin, true, 'internal').path).toBe(path)
    expect(volume(reply, pin, true, 'recovery').path).toBe(path)
    expect(volume({ ...reply, path: 'Y:\\' }, pin, true, 'recovery').path).toBe('Y:\\')
    expect(() => volume(reply, pin, true)).toThrow('unresolved')
    for (const wrong of ['Y:\\', path + 'files', path.slice(0, -1), path.replace('1345', '134X'),
      path.replace('Volume', 'Disk'), path.replace('GLOBALROOT', 'other'), '\\\\remote\\share\\', path + '\n']) {
      expect(() => volume({ ...reply, path: wrong }, pin, true, 'internal')).toThrow('unresolved')
    }
    for (const change of [{ commit: next }, { branch: 'other' }, { workspace: 'host:bad' }, { read_only: false }]) {
      expect(() => volume({ ...reply, ...change }, pin, true, 'internal')).toThrow('unresolved')
    }
  })

  it('never treats an unrelated drive, a stale version or a host path as the requested volume', () => {
    const pin = { branch: 'v-test', commit: first }
    const value = { ...pin, read_only: true, project: 'team/disk', outcome: 'mounted',
      workspace: 'host:' + '7'.repeat(64), path: 'Z:\\' }
    expect(volume(value, pin, true).path).toBe(value.path)
    for (const change of [{ commit: next }, { branch: 'main' }, { workspace: 'host:xyz' }, { read_only: false },
      { path: 'Z:\\other' }, { path: '\\\\other\\share' }, { project: 'other/disk' }]) {
      expect(() => volume({ ...value, ...change }, pin, true)).toThrow('unresolved')
    }
  })
})

describe('one saved successor, even in different processes', () => {
  it('rejects a second successor and retains the old and winning addresses after restart', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const other = new History(dir), original = proposal(1, null), a = proposal(2, first), b = proposal(2, first)
    await store.publish(original, first)
    await store.begin(a)
    await other.begin(b)
    const candidates = await Promise.allSettled([store.publish(a, next), other.publish(b, '12' + '4'.repeat(64))])
    expect(candidates.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(candidates.find(x => x.status === 'rejected')).toMatchObject({ reason: { code: 'conflict' } })
    const restarted = new History(dir)
    expect(await restarted.pending()).toHaveLength(2)
    const winner = await restarted.at(piece)
    expect(winner.order).toBe(2)
    expect((await restarted.at(piece, first)).commit).toBe(first)
    await expect(restarted.expect(piece, first)).rejects.toMatchObject({ code: 'conflict', last: winner.commit })
    await expect(restarted.at({ ...piece, member: 'bob' }, winner.commit)).rejects.toMatchObject({ code: 'not-found' })
    await expect(restarted.expect(piece, null)).rejects.toMatchObject({ code: 'conflict' })
    const intent = winner.attempt === a.attempt ? a : b
    expect(await restarted.publish(intent, winner.commit)).toEqual(winner)
    await restarted.finish(intent)
    expect(await restarted.pending()).toHaveLength(1)
    expect(await restarted.list()).toEqual([winner])
  })

  it('keeps the losing commit once and refuses a different result for the same attempt', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const intent = proposal(2, first)
    await store.begin(intent)
    await store.retain(intent, next)
    expect(await store.pending()).toEqual([])
    await store.retain(intent, next)
    await expect(store.retain(intent, first)).rejects.toMatchObject({ code: 'EEXIST' })
    const retained = join(dir, 'conflicts', intent.attempt + '.json')
    expect(JSON.parse(await readFile(retained, 'utf8'))).toEqual({ ...intent, commit: next })
    expect(await store.list()).toEqual([])
  })

  it('skips torn JSON only while assigning a new sequence, never during recovery', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const torn = proposal(1, null), valid = proposal(1, null)
    const path = join(dir, 'pending', torn.attempt + '.json')
    await writeFile(path, '{"attempt":')
    await store.begin(valid)
    const record = JSON.parse(await readFile(join(dir, 'pending', valid.attempt + '.json'), 'utf8'))
    expect(record.sequence).toBe(1)
    await expect(new History(dir).pending()).rejects.toBeInstanceOf(SyntaxError)
    expect(await readFile(path, 'utf8')).toBe('{"attempt":')
  })

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, null])('rejects an invalid pending sequence %s', async sequence => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const corrupt = proposal(1, null)
    const file = corrupt.attempt + '.json'
    await writeFile(join(dir, 'pending', file), JSON.stringify({ ...corrupt, sequence }))
    await expect(store.begin(proposal(1, null))).rejects.toMatchObject({ code: 'unresolved' })
    await expect(store.pending()).rejects.toMatchObject({ code: 'unresolved' })
    expect(await readdir(join(dir, 'pending'))).toEqual([file])
  })

  it('orders pending saves across restarts, including an older record without a sequence', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const legacy = proposal(1, null), newer = proposal(1, null), laterSlot = proposal(2, first)
    await writeFile(join(dir, 'pending', legacy.attempt + '.json'), JSON.stringify(legacy))
    await store.begin(laterSlot)
    await new History(dir).begin(newer)
    expect(await new History(dir).pending()).toEqual([newer, legacy, laterSlot])
  })

  it('does not use an unrelated malformed row to rank a save or hide it during recovery', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    const unrelated = { ...proposal(1, null), member: 'bob', branch: 'wrong' }
    await writeFile(join(dir, 'pending', unrelated.attempt + '.json'), JSON.stringify(unrelated))
    await store.begin(proposal(1, null))
    await expect(store.pending()).rejects.toMatchObject({ code: 'unresolved' })
  })

  it('never goes back to an old head when a predecessor went missing', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    await store.publish(proposal(1, null), first)
    await store.publish(proposal(2, first), next)
    await store.publish(proposal(3, next), '12' + '4'.repeat(64))
    const key = (await readdir(join(dir, 'versions')))[0]!
    await unlink(join(dir, 'versions', key, '1.json'))
    await expect(store.latest(piece)).rejects.toMatchObject({ code: 'unresolved' })
    await expect(store.list()).rejects.toMatchObject({ code: 'unresolved' })
  })

  it('never publishes a partial journal record or skips a missing predecessor', async () => {
    const dir = home(), store = new History(dir)
    await store.initialize()
    await writeFile(join(dir, 'pending', 'incomplete.part'), '{')
    expect(await store.pending()).toEqual([])
    await expect(store.publish(proposal(3, next), first)).rejects.toMatchObject({ code: 'unresolved' })
    expect(await store.list()).toEqual([])
    await store.publish(proposal(1, null), first)
    await expect(store.publish(proposal(2, next), root)).rejects.toMatchObject({ code: 'conflict' })
    expect((await store.at(piece)).commit).toBe(first)
  })
})

describe('what can enter a disk', () => {
  it('mirrors exact bytes, file/directory swaps, removals, names and empty folders into staging only', async () => {
    const live = home(), target = home()
    await put(live, 'one/two', 'before')
    await put(live, 'third', 'before')
    await stage(live, target)
    await unlink(join(live, 'third'))
    await mkdir(join(live, 'third'))
    await rename(join(live, 'one'), join(live, 'renamed'))
    await writeFile(join(live, 'one'), Buffer.from([0, 255, 42]))
    await put(live, 'renamed/two', 'after\nnote')
    const contents = await scan(live)
    expect(differences(contents, await scan(target))).toEqual(['one', 'one/two', 'renamed', 'renamed/two', 'third'])
    await stage(live, target)
    expect(await scan(live)).toEqual(contents)
    expect(await scan(target)).toEqual(contents)
    expect(await readFile(join(target, 'one'))).toEqual(Buffer.from([0, 255, 42]))
    expect(await look(target, '', 'note')).toEqual({ kind: 'matches', matches: [{ path: 'renamed/two', line: 2, text: 'note' }] })
  })

  it('names the refused path without touching staging, including keys split across reads', async () => {
    const live = home(), target = home()
    await put(target, 'note', 'safe')
    for (const name of ['.ENV.local', 'id_ed25519', 'id_ecdsa_sk', 'test.jks', 'private.key', 'node_modules']) {
      await writeFile(join(live, name), 'never copied')
      await expect(stage(live, target)).rejects.toMatchObject({ code: 'blocked', paths: [name] })
      await unlink(join(live, name))
    }
    await writeFile(join(live, 'note'), ' '.repeat(131061) + ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' '))
    await expect(stage(live, target)).rejects.toMatchObject({ code: 'blocked', paths: ['note'] })
    const marker = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ')
    const wide = Buffer.from(' '.repeat(65531) + marker, 'utf16le')
    await writeFile(join(live, 'note'), wide)
    await expect(stage(live, target)).rejects.toMatchObject({ code: 'blocked', paths: ['note'] })
    await expect(put(live, 'note', wide.toString('latin1'))).rejects.toMatchObject({ code: 'blocked', paths: ['note'] })
    await expect(put(live, '../out', 'no')).rejects.toMatchObject({ code: 'invalid' })
    expect(await readFile(join(target, 'note'), 'utf8')).toBe('safe')
  })

  it('does not follow a hard link into another folder', async () => {
    const outside = home(), live = home()
    await writeFile(join(outside, 'unrelated'), 'outside')
    await link(join(outside, 'unrelated'), join(live, 'file'))
    await expect(scan(live)).rejects.toMatchObject({ code: 'blocked', paths: ['file'] })
    await expect(put(live, 'file', 'changed')).rejects.toMatchObject({ code: 'blocked', paths: ['file'] })
    expect(await readFile(join(outside, 'unrelated'), 'utf8')).toBe('outside')
  })
})
