// @vitest-environment node
import { link, mkdir, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { uri } from '../../src/disk/address.ts'
import { currentFiles, ledger, page } from '../../src/disk/catalog.ts'
import { empty, fingerprint } from '../../src/disk/changes.ts'
import { History, nonce, type Intent } from '../../src/disk/history.ts'
import { fileAt, OwnerDisks } from '../../src/disk/owner.ts'
import { Capacity } from '../../src/disk/capacity.ts'
import * as settings from '../../src/disk/node.ts'
import { imageMost, preview, textMost } from '../../src/disk/preview.ts'
import { compared, mostChanges } from '../../src/disk/publication.ts'
import { parseDiskQuery } from '../../src/faces/user-disks.ts'
import { BYTES_MOST } from '../../src/workspace-files.ts'

const home = () => mkdtempSync(join(tmpdir(), 'disk-owner-'))
const team = 'dsh/canvas/画稿', artist = { member: 'alice@host', piece: 'note' }
const seed = '32' + '1'.repeat(64), version = '12' + '2'.repeat(64)
const newer = '12' + '3'.repeat(64), right = '12' + '4'.repeat(64)
const base = '/__dsh_a2a/user/'
const paths = ['disks', 'disk', 'disk/file'] as const

function entry(order = 1, previous: string | null = null): Intent {
  const attempt = nonce()
  return { ...artist, order, previous, message: 'not public', attempt, branch: 'v-' + attempt,
    base: previous ?? seed, workspace: 'host:' + '5'.repeat(64), work: nonce() }
}


describe('OwnerDisks host and team consent', () => {
  it('requires a per-team boolean opt-in for both the list and direct reads, and rechecks it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'disk-consent-'))
    const file = join(root, 'shared-disks.json')
    const teams = { visible: { ownerRead: true }, untouched: {}, off: { ownerRead: false }, typo: { ownerRead: 'true' } }
    const set = (on: boolean) => writeFile(file, JSON.stringify({ on, teams }))
    const disks = new OwnerDisks(file, new Capacity())
    await set(false)
    expect(() => disks.session(undefined)).toThrow('not-found')
    await set(true)
    // Only the Windows executable binding is synthetic. These roots do not exist,
    // so no Store can be created or opened on a Unix test runner.
    const bind = vi.spyOn(settings, 'binding').mockImplementation((_, team) => ({
      directory: join(root, team), executable: join(root, 'layerfs.exe'),
    }))
    try {
      const access = disks.session(undefined)
      expect(await access.read({ view: 'disks' })).toMatchObject({ items: [{ team: 'visible', state: 'empty' }] })
      const query = { view: 'disk', section: 'versions', limit: 10 } as const
      expect(await access.read({ ...query, team: 'visible' })).toMatchObject({ team: 'visible', incomplete: false, items: [] })
      bind.mockClear()
      for (const team of ['untouched', 'off', 'typo', 'another']) {
        await expect(access.read({ ...query, team })).rejects.toThrow('not-found')
        await expect(access.read({ view: 'disk/file', team, at: uri(team, artist, version, 'a.txt') })).rejects.toThrow('not-found')
      }
      expect(bind).not.toHaveBeenCalled()
      teams.visible.ownerRead = false
      await set(true)
      expect(() => access.check()).toThrow('not-found')
      await expect(access.read({ ...query, team: 'visible' })).rejects.toThrow('not-found')
      expect(await disks.session(undefined).read({ view: 'disks' })).toMatchObject({ items: [] })
    } finally { bind.mockRestore() }
  })
})

describe('owner disk query is a closed selection', () => {
  it('accepts a doubly URL-encoded team and a file whose name includes a literal @ and %', () => {
    const path = '图纸/100% @file.txt'
    const at = uri(team, artist, version, path)
    expect(fileAt(team, at)).toEqual({ ...artist, version, path })
    expect(parseDiskQuery('disk/file', base + 'disk/file?' + new URLSearchParams({ team, at }))).toEqual({ view: 'disk/file', team, at })
    expect(parseDiskQuery('disk', base + 'disk?team=a&section=drafts')).toEqual({ view: 'disk', team: 'a', section: 'drafts', limit: 20 })
  })
  it('rejects extra selectors, duplicates, traversal, non-canonical paths and floating names', () => {
    for (const view of paths) {
      for (const extra of ['&drive=D:', '&work=secret', '&member=alice', '&host=https://away', '&team=twice', '&act=save', '#x']) {
        expect(() => parseDiskQuery(view, base + view + '?team=t&' + (view === 'disk' ? 'section=drafts' : 'at=x') + extra)).toThrow()
      }
    }
    for (const suffix of ['&limit=0', '&limit=101', '&limit=2.5', '&limit=1e1', '&cursor=', '&cursor=%xz', '&cursor=4']) {
      expect(() => parseDiskQuery('disk', base + 'disk?team=a&section=versions' + suffix)).toThrow()
    }
    const publicFile = uri(team, artist, version, 'file')
    for (const at of [publicFile.split('@')[0]!, 'note/file@' + version, uri('elsewhere', artist, version, 'file'),
      uri(team, artist, version), ...['..', '%2e%2e', '%2F', 'D%3A', '.ssh/key', 'a/.env.local', 'a/b.pem', 'NUL', 'trailing.'].map(name =>
        publicFile.replace('/file@', '/' + name + '@'))]) expect(() => fileAt(team, at), at).toThrow()
  })
})

describe('committed history only', () => {
  it('captures exact file transitions and bounds display without dropping the total or changing the tree digest', () => {
    const before = new Map([['a', '1'], ['b', '2'], ['old', 'dir'], ['c', '3'], ['d', '4'], ['same', '5']])
    const after = new Map([['a', '1'], ['b', '3'], ['old', '4'], ['c', 'dir'], ['same', '5']])
    expect(compared(before, after)).toEqual({ changes: [
      { path: 'b', kind: 'modified' }, { path: 'c', kind: 'deleted' }, { path: 'd', kind: 'deleted' }, { path: 'old', kind: 'added' },
    ], changeCount: 4, tree: fingerprint(after) })
    const large = new Map(Array.from({ length: mostChanges + 5 }, (_, i) => [String(i), 'x']))
    const seen = compared(empty(), large)
    expect(seen.changes).toHaveLength(mostChanges)
    expect(seen.changeCount).toBe(mostChanges + 5)
    expect(seen.tree).toBe(fingerprint(large))
  })
  it('rejects a files cursor if another person saves between pages and keeps prior addresses fixed', async () => {
    const dir = home(), history = new History(dir)
    await history.initialize()
    const facts = new Map([['a.md', 'first'], ['b.md', 'second']])
    const publication = { ...compared(empty(), facts), basedOn: seed,
      index: { full: true, rows: [...facts.keys()].map(name => [name, 'text', 4] as [string, 'text', number]) } }
    await history.publish({ ...entry(), publication }, version)
    const selection = { team, section: 'files' as const, limit: 1 }
    const first = page((await currentFiles(dir, team)).entries, selection)
    expect(first.items).toMatchObject([{ path: 'a.md', at: uri(team, artist, version, 'a.md') }])
    const next = { ...selection, cursor: first.nextCursor! }
    expect(page((await currentFiles(dir, team)).entries, next).items).toMatchObject([{ path: 'b.md' }])
    await history.publish({ ...entry(), member: 'bob@host', publication }, newer)
    const latest = (await currentFiles(dir, team)).entries
    expect(() => page(latest, next)).toThrow()
    expect(latest.map(row => row.item)).toContainEqual(first.items[0])
  })
  it('keeps a pin on both sides of a divergent save, not an unrelated handoff that also starts with held-', async () => {
    const dir = home(), history = new History(dir)
    await history.initialize()
    const old = entry()
    await history.publish(old, version)
    const publication = { ...compared(empty(), new Map([['note.md', 'hash']])), basedOn: version,
      index: { full: true, rows: [['note.md', 'text', 4] as [string, 'text', number]] } }
    await history.publish({ ...entry(2, version), publication }, newer)
    const copy = { ...entry(), piece: 'held-0123456789abcde' }
    await history.publish({ ...copy, publication: { ...publication, divergent: { piece: artist.piece, base: version, left: newer } } }, right)
    await history.publish({ ...entry(), piece: 'held-abcdefgh', publication }, right)
    const conflicts = await ledger(dir, team, true)
    expect(conflicts.incomplete).toBe(true)
    expect(conflicts.entries.map(row => row.item)).toEqual([{ ...artist, state: 'published', base: version, path: 'note.md',
      leftMember: artist.member, leftSavedAt: expect.any(Number), rightMember: artist.member, rightSavedAt: expect.any(Number),
      leftAt: uri(team, artist, newer, 'note.md'), rightAt: uri(team, copy, right, 'note.md'), savedAt: expect.any(Number),
      leftPieceAt: uri(team, artist, newer), rightPieceAt: uri(team, copy, right) }])
    const rows = (await ledger(dir, team, false)).entries
    const selection = { team, section: 'versions' as const, limit: 1 }
    const first = page(rows, selection)
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).toMatch(/^[0-9a-f]{64}$/)
    const next = { ...selection, limit: 10, cursor: first.nextCursor! }
    const rest = page(rows, next)
    expect(rest.nextCursor).toBeNull()
    expect(rest.items.at(-1)).toMatchObject({ version, changes: null, savedAt: null })
    expect(JSON.stringify([first, rest])).not.toMatch(/workspace|host:|not public|attempt|work"|branch|[a-f0-9]{32}\.json/)
    expect(() => page(rows, { ...next, team: 'other' })).toThrow()
    expect(() => page(rows, { ...next, section: 'drafts' })).toThrow()
    const lost = { ...entry(2, version), publication }
    await history.retain(lost, right)
    expect((await ledger(dir, team, true)).entries.map(row => row.item)).toContainEqual({ ...artist, state: 'retained', base: version,
      path: 'note.md', leftMember: artist.member, rightMember: artist.member, leftSavedAt: expect.any(Number), rightSavedAt: null,
      leftAt: uri(team, artist, newer, 'note.md'), rightAt: null, savedAt: null,
      leftPieceAt: uri(team, artist, newer), rightPieceAt: null })
  })
})

describe('limited file preview', () => {
  it('redacts before returning text and never returns raw HTML, SVG, untrusted bytes or a forbidden file', async () => {
    const dir = home()
    const show = async (path: string, data: Buffer | string) => {
      await writeFile(join(dir, path), data)
      return preview(dir, path)
    }
    for (const path of ['x.md', 'x.html', 'x.svg', 'x.jpg']) {
      const data = '<script>noop()</script>\npassword=testing1234'
      const found = await show(path, data)
      expect(found).toEqual({ kind: 'text', text: '<script>noop()</script>\npassword=〔已遮住〕', sizeBytes: data.length,
        truncated: false, redacted: true, hidden: 1 })
    }
    expect(await show('blob.webp', Buffer.from([0, 1, 255]))).toEqual({ kind: 'binary', sizeBytes: 3, type: 'application/octet-stream' })
    expect(await show('empty.txt', '')).toMatchObject({ text: '', truncated: false })
    await expect(show('.env', 'not for display')).rejects.toThrow('blocked')
    await expect(show('key.txt', '-----BEGIN PRIVATE KEY-----')).rejects.toThrow('blocked')
    await link(join(dir, 'x.md'), join(dir, 'second'))
    await expect(preview(dir, 'second')).rejects.toThrow('blocked')
    await mkdir(join(dir, 'folder'))
    await expect(preview(dir, 'folder')).rejects.toThrow('not-found')
  })
  it('cuts a text prefix on a complete line and enforces the session byte ceiling before an image payload is read', async () => {
    expect(imageMost).toBe(BYTES_MOST)
    const dir = home(), name = 'large.webp'
    await writeFile(join(dir, name), Buffer.from('RIFFxxxxWEBPVP8X'))
    await truncate(join(dir, name), imageMost + 1)
    expect(await preview(dir, name)).toEqual({ kind: 'too-large', sizeBytes: imageMost + 1, most: imageMost })
    const tail = await preview(dir, name, { range: 'bytes=-2', version: 'image' })
    expect(tail).toMatchObject({ kind: 'image', part: { part: true, from: imageMost - 1, to: imageMost + 1 }, bytes: Buffer.alloc(2) })
    const text = 'visible\npassword=' + 'a'.repeat(textMost) + '123'
    await writeFile(join(dir, 'text'), text)
    expect(await preview(dir, 'text')).toMatchObject({ text: 'visible\n', truncated: true, sizeBytes: text.length })
  })
  it.each([['.png', '89504e470d0a1a0a0000000d49484452', 'png'], ['.JPG', 'ffd8ffe00010', 'jpeg'],
    ['.jpeg', 'ffd8ffdb', 'jpeg'], ['.gif', '474946383961', 'gif'], ['.webp', '52494646000000005745425056503820', 'webp']])(
    'admits only a matching raster signature for %s', async (extension, data, type) => {
      const dir = home(), path = 'one' + extension
      const bytes = Buffer.from(data, 'hex')
      await writeFile(join(dir, path), bytes)
      expect(await preview(dir, path, { version: 'image', savedAt: 123 })).toEqual({ kind: 'image', type: 'image/' + type,
        bytes, sizeBytes: bytes.length, name: path, modified: 123, etag: 'image', part: { from: 0, to: bytes.length, part: false } })
      await writeFile(join(dir, 'other.svg'), bytes)
      expect((await preview(dir, 'other.svg')).kind).not.toBe('image')
    })
})
