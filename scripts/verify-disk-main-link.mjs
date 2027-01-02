#!/usr/bin/env node
/** Two isolated, signed loopback hosts on one Windows machine. This is not the two-computer gate. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { reserve, sides } from './verify-disk-link.mjs'

const [executable, parent] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(isAbsolute(executable) && isAbsolute(parent))
const dir = await mkdtemp(join(parent, 'main-link-'))
const setup = sides(executable, dir, randomUUID())
const authority = await setup('desk', await reserve())
const guest = await setup('other', await reserve())
const a = await authority.actor('alpha', 'claude-code')
const b = await guest.actor('beta', 'codex')
const third = await authority.actor('reader', 'script')
const emit = (event, fields) => console.log(JSON.stringify({ event, ...fields }))
const send = async (member, act, fields = {}) => {
  const reply = await member.call(act, fields)
  assert.equal(reply.ok, true, act + ':' + reply.code)
  assert.equal(reply.caller, member.handle)
  return reply
}
async function edit(member, draft, name, payload) {
  await writeFile(join(draft.path, name), payload)
  const saved = await send(member, 'save', { work: draft.work })
  await send(member, 'close', { work: draft.work })
  const p = await send(member, 'publish', { piece: saved.piece, version: saved.version })
  assert.equal(p.baseMain, draft.baseMain)
  return { p, saved }
}
const accept = ({ p }) => send(b, 'accept', { proposal: p.proposal })
const check = async (version, content) => {
  const w = await send(third, 'open', { piece: 'reviewed' })
  try {
    assert.equal(w.baseMain, version)
    assert.equal(w.openedFrom, version)
    assert.deepEqual((await readdir(w.path)).sort(), ['a', 'b'])
    assert.equal(await readFile(join(w.path, 'a'), 'utf8'), content)
    assert.deepEqual(await readFile(join(w.path, 'b')), Buffer.from([0, 255, 42, 0]))
  } finally { await send(third, 'close', { work: w.work }) }
}

try {
  await authority.configure({ guests: { [guest.origin]: { key: guest.key, members: { [b.handle]: b.publicKey } } } })
  await guest.configure({ authority: { origin: authority.origin, key: authority.key } })
  await authority.start(guest, false, false)
  await guest.start(authority, false, false)
  for (const member of [a, b, third]) await member.publish()
  await authority.canvas('create')
  await guest.canvas('create')
  await guest.canvas('add-member', b.handle)
  await authority.canvas('add-member', a.handle)
  await authority.canvas('add-member', third.handle)
  await authority.inspect(guest, b.handle)
  await guest.inspect(authority, a.handle)
  await authority.canvas('add-member', b.handle, guest.origin)
  // Configure only this isolated, stopped fixture. The guest, last on the authority's list, is the lead.
  await authority.stop()
  const file = join(authority.home, 'a2a', 'canvas.json')
  const meta = await lstat(file)
  assert.ok(meta.isFile() && !meta.isSymbolicLink() && meta.nlink === 1)
  const record = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(record.teams.length, 1)
  const row = record.teams[0]
  assert.equal(row.name, 'trial')
  assert.deepEqual(row.members, [a.handle, third.handle, b.handle])
  assert.equal(row.lead, undefined)
  row.lead = b.handle
  await writeFile(file, JSON.stringify(record))
  await authority.start(guest, false, false)
  await authority.inspect(guest, b.handle)
  await guest.inspect(authority, a.handle)
  const wa = await send(a, 'open', { piece: 'alpha' })
  const wb = await send(b, 'open', { piece: 'beta' })
  assert.equal(wa.baseMain, wb.baseMain)
  const left = await edit(a, wa, 'a', 'local')
  const right = await edit(b, wb, 'b', Buffer.from([0, 255, 42, 0]))
  const waiting = await send(b, 'review')
  assert.equal(waiting.items.length, 2)
  assert.equal((await a.call('accept', { proposal: left.p.proposal })).code, 'not-found')
  const one = await accept(left)
  const two = await accept(right)
  assert.equal(two.previous, one.version)
  assert.equal(one.proposedBy, a.handle)
  assert.equal(one.acceptedBy, b.handle)
  assert.equal(two.proposedBy, b.handle)
  assert.equal(two.acceptedBy, b.handle)
  await check(two.version, 'local')
  emit('linked-main', { signedMembers: 3, hosts: 2, computers: 1, holderIsRemote: true, binaryExact: true })

  const local = await send(a, 'open', { piece: 'alpha' })
  const remote = await send(b, 'open', { piece: 'beta' })
  assert.equal(remote.baseMain, two.version)
  assert.equal(await readFile(join(remote.path, 'a'), 'utf8'), 'local')
  const x = await edit(a, local, 'a', 'winner')
  const y = await edit(b, remote, 'a', '原稿 stays here')
  const three = await accept(x)
  const no = await accept(y)
  assert.equal(no.state, 'rejected')
  assert.deepEqual(no.paths, ['a'])
  assert.equal((await send(b, 'look', { at: y.saved.at.replace('@', '/a@') })).text, '原稿 stays here')
  await check(three.version, 'winner')
  const back = await send(b, 'restore', { ifVersion: three.version, version: two.version })
  assert.equal(back.previous, three.version)
  assert.equal(back.restoredFrom, two.version)
  assert.notEqual(back.version, two.version)
  await check(back.version, 'local')
  assert.equal((await send(b, 'review', { view: 'history' })).items.length, 5)
  assert.deepEqual(await readdir(join(authority.directory, 'main', 'pending')), [])
  await assert.rejects(lstat(join(guest.directory, 'main')), { code: 'ENOENT' })
  emit('linked-conflict', { retained: true, restored: true, guestMain: false, remoteLead: true })
} finally {
  try { await guest.stop() } finally { await authority.stop() }
}
