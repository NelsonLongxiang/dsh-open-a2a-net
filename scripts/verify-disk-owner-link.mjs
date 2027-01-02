#!/usr/bin/env node
/** Two plugin processes. One person edits a checkout while their other writer advances the same published piece. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { reserve, sides } from './verify-disk-link.mjs'
import { reader } from './disk-owner-client.mjs'

const [executable, parent] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(isAbsolute(parent) && isAbsolute(executable))
const team = 'desk/canvas/trial'
const dir = await mkdtemp(join(parent, 'disk-views-'))
const portA = await reserve(), portB = await reserve()
const side = sides(executable, dir, randomUUID())
const owner = await side('desk', portA), guest = await side('other', portB)
const alice = await owner.actor('alpha', 'claude-code'), bob = await guest.actor('beta', 'codex')
const hostConfig = { ownerRead: true, guests: { [guest.origin]: {
  key: guest.key, members: { [bob.handle]: bob.publicKey },
} } }
const guestConfig = { ownerRead: true, authority: { origin: owner.origin, key: owner.key } }
const ok = result => { assert.equal(result.ok, true, result.code); return result }
await owner.configure(hostConfig)
await guest.configure(guestConfig)
try {
  await owner.start(guest)
  await guest.start(owner)
  await alice.publish()
  await bob.publish()
  await owner.canvas('create')
  await guest.canvas('create')
  await guest.canvas('add-member', bob.handle)
  await owner.canvas('add-member', alice.handle)
  await owner.inspect(guest, bob.handle)
  await guest.inspect(owner, alice.handle)
  await owner.canvas('add-member', bob.handle, guest.origin)
  const web = reader(owner.home, owner.origin, team), local = reader(guest.home, guest.origin, team)
  const base = ok(await bob.call('write', { at: 'piece/article.md', text: '# base', ifVersion: null }))
  const opened = ok(await bob.call('open', { piece: 'piece', from: base.at.replace('/article.md@', '@'), ifVersion: base.version }))
  assert.equal(opened.openedFrom, base.version)
  assert.deepEqual((await local.section('drafts')).items, [])
  assert.equal((await local.list()).items[0].state, 'cache')
  const unknown = await web.section('drafts')
  assert.equal(unknown.incomplete, true)
  assert.equal(unknown.items.length, 1)
  assert.equal(unknown.items[0].state, 'unknown')
  assert.equal(unknown.items[0].host, null)
  assert.equal(unknown.items[0].member, bob.handle)
  assert.equal((await local.request('disk', { team, section: 'versions' })).status, 404)
  assert.equal((await local.request('disk/file', { team, at: base.at })).status, 404)
  await writeFile(join(opened.path, 'article.md'), '# right')
  const dirty = await local.section('drafts')
  assert.equal(dirty.items[0].state, 'dirty')
  assert.equal(dirty.items[0].member, bob.handle)
  const left = ok(await bob.call('write', { at: 'piece/article.md', text: '# left', ifVersion: base.version }))
  const right = await bob.call('save', { work: opened.work })
  assert.equal(right.code, 'conflict')
  assert.notEqual(right.kept.version, left.version)
  assert.equal(right.last, left.version)
  const pair = await web.section('conflicts')
  assert.equal(pair.incomplete, false)
  assert.equal(pair.items.length, 1)
  const conflict = pair.items[0]
  assert.equal(conflict.member, bob.handle)
  assert.equal(conflict.state, 'published')
  assert.equal(conflict.base, base.version)
  assert.equal(conflict.path, 'article.md')
  assert.equal(conflict.leftAt, left.at)
  assert.equal(conflict.leftPieceAt, left.at.replace('/article.md@', '@'))
  assert.equal(conflict.rightPieceAt, right.kept.at)
  assert.equal(conflict.rightAt, right.kept.at.replace('@', '/article.md@'))
  assert.equal(conflict.leftMember, bob.handle)
  assert.equal(conflict.rightMember, bob.handle)
  assert.ok(Number.isSafeInteger(conflict.leftSavedAt) && Number.isSafeInteger(conflict.rightSavedAt))
  const file = at => web.file(at)
  assert.equal((await file(conflict.leftAt)).text, '# left')
  assert.equal((await file(conflict.rightAt)).text, '# right')
  assert.equal((await web.file(base.at)).text, '# base')
  const next = ok(await bob.call('write', { at: 'piece/article.md', text: '# later', ifVersion: left.version }))
  assert.equal((await web.file(next.at)).text, '# later')
  ok(await bob.call('close', { work: opened.work }))
  await owner.stop()
  await owner.start(guest)
  assert.deepEqual((await web.section('conflicts')).items, [conflict])
  assert.deepEqual((await web.section('drafts')).items, [])
  assert.deepEqual((await local.section('drafts')).items, [])
  assert.equal((await file(conflict.leftAt)).text, '# left')
  assert.equal((await file(conflict.rightAt)).text, '# right')
  const rows = await web.section('versions')
  assert.equal(rows.items.length, 4)
  assert.equal(rows.items[0].version, next.version)
  const listed = await web.section('files')
  assert.equal(listed.items.length, 2)
  assert.deepEqual(listed.items.map(r => r.at).sort(), [next.at, conflict.rightAt].sort())
  assert.equal(listed.items.every(r => r.member === bob.handle && r.path === 'article.md'), true)
  assert.deepEqual(await readdir(join(guest.directory, 'versions')), [])
  const wire = JSON.stringify([unknown, dirty, rows, pair])
  for (const item of [opened.work, opened.path, '# left', '# right', owner.origin, guest.origin]) {
    assert.ok(!wire.includes(item), 'unexpected private metadata')
  }
  console.log(JSON.stringify({ event: 'owner-conflict', separateHosts: true, versions: rows.items.length, pairs: pair.items.length,
    remoteState: 'unknown', localState: 'dirty', cacheCannotReadAuthority: true, readBothAfterRestart: true }))
} finally {
  await guest.stop()
  await owner.stop()
  if (portA.listening) portA.close()
  if (portB.listening) portB.close()
}
