#!/usr/bin/env node
/** A display limit must never hide an unlisted file from the current index, and a byte ceiling applies per part. */
import assert from 'node:assert/strict'
import { writeFile, truncate, rename, readFile, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { reader } from './disk-owner-client.mjs'
import { withTeam } from './verify-disk-members.mjs'
import { BYTES_MOST } from '../lib/workspace-files.js'

const [executable, parent] = process.argv.slice(2)
const ok = row => { assert.equal(row.ok, true, row.code); return row }
await withTeam(executable, parent, async ({ team, dir, home, directory, alice, restart }) => {
  const where = join(dir, 'home')
  const file = join(where, 'a2a', 'shared-disks.json')
  await writeFile(file, JSON.stringify({ on: true, executable, teams: { [team]: { directory, ownerRead: true } } }))
  const view = reader(where, home, team)
  const opened = ok(await alice.send('open', { piece: 'many' }))
  const work = { work: opened.work }
  const root = opened.path
  for (let i = 0; i < 260; i++) await writeFile(join(root, String(i).padStart(3, '0') + '.md'), '# ' + i)
  const name = 'z-last.png'
  const large = join(root, name)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  await writeFile(large, png)
  await truncate(large, BYTES_MOST + 1)
  const first = ok(await alice.send('save', work))
  const changes = (await view.section('versions')).items[0]
  assert.equal(changes.changes.length, 256)
  assert.equal(changes.changesTotal, 261)
  assert.equal(changes.changesTruncated, true)
  const inventory = async () => {
    const items = []
    let cursor
    do {
      const page = await view.section('files', { limit: 100, ...(cursor && { cursor }) })
      assert.equal(page.incomplete, false)
      assert.ok(page.items.length > 0 && page.items.length <= 100)
      items.push(...page.items)
      assert.ok(items.length <= 261)
      cursor = page.nextCursor
    } while (cursor)
    assert.equal(new Set(items.map(row => row.path)).size, items.length)
    return items
  }
  const all = await inventory()
  assert.equal(all.length, 261)
  const image = all.find(row => row.path === name)
  assert.equal(image.sizeBytes, BYTES_MOST + 1)
  assert.equal(image.kind, 'image')
  const fields = { team, at: image.at }
  const over = await view.request('disk/file', fields)
  assert.equal(over.status, 413)
  assert.equal(over.body.most, BYTES_MOST)
  assert.equal(over.body.bytes, BYTES_MOST + 1)
  const start = await view.request('disk/file', fields, { ...view.headers, range: 'bytes=0-' + (BYTES_MOST - 1) })
  assert.equal(start.status, 206)
  assert.equal(start.buffer.length, BYTES_MOST)
  assert.deepEqual(start.buffer.subarray(0, png.length), png)
  assert.equal(start.buffer.subarray(png.length).some(Boolean), false)
  const tail = await view.request('disk/file', fields, { ...view.headers, range: 'bytes=-1', 'if-range': start.etag })
  assert.equal(tail.status, 206)
  assert.deepEqual(tail.buffer, Buffer.alloc(1))
  assert.equal(tail.contentRange, 'bytes ' + BYTES_MOST + '-' + BYTES_MOST + '/' + (BYTES_MOST + 1))
  await unlink(large)
  await rename(join(root, '259.md'), join(root, 'other.md'))
  await writeFile(join(root, '000.md'), '〔已遮住〕\npassword=testing1234\nsecret=testing2222')
  const second = ok(await alice.send('save', work))
  ok(await alice.send('close', work))
  await restart()
  const current = await inventory()
  assert.equal(current.length, 260)
  assert.ok(current.every(one => one.at.endsWith('@' + second.version)))
  assert.equal(current.some(one => one.path === name || one.path === '259.md'), false)
  assert.equal((await view.file(current.find(one => one.path === 'other.md').at)).text, '# 259')
  const hidden = await view.file(current.find(one => one.path === '000.md').at)
  assert.equal(hidden.hidden, 2)
  assert.equal(hidden.text.split('〔已遮住〕').length - 1, 3)
  assert.equal((await view.file(first.at.replace('@', '/259.md@'))).text, '# 259')
  assert.deepEqual(await readdir(join(directory, 'open')), [])
  assert.equal(JSON.parse(await readFile(file, 'utf8')).teams[team].ownerRead, true)
  console.log(JSON.stringify({ event: 'owner-limits', changesTotal: 261, shown: 256, newestFiles: 260, pages: 3,
    restart: true, hidden: 2, size: image.sizeBytes, over: 413, part: start.buffer.length, tail: tail.buffer.length }))
})
