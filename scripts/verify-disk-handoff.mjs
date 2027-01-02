#!/usr/bin/env node
/** Disk side only. Local, explicit terminal events. The DSH and signed-link runs exercise other boundaries. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DiskNode } from '../lib/disk/node.js'
import { addressOf } from '../lib/terminal/protocol.js'

const [executable, parent] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(isAbsolute(executable) && isAbsolute(parent))
const root = await mkdtemp(join(parent, 'disk-stop-'))
const directory = join(root, 'private')
const team = 'alpha/canvas/work'
const a = { handle: 'a/1111111111111111', publicKey: 'fixture-a' }
const b = { handle: 'b/2222222222222222', publicKey: 'fixture-b' }
const c = { handle: 'c/3333333333333333', publicKey: 'fixture-c' }
const roster = [a, b, c]
let present = true, admitted = true
const policy = {
  binding: t => t === team ? { executable, directory } : undefined,
  members(t, who) {
    const seats = roster.filter(row => row !== b || admitted)
    if (t !== team || (!present && who.handle === a.handle)) return
    if (seats.some(row => row.handle === who.handle && row.publicKey === who.publicKey)) return seats.map(r => r.handle)
  },
}
let host = new DiskNode(policy)
const message = (act, fields) => ({ team, act, requestId: randomUUID(), ...fields })
const send = (actor, act, fields) => host.request(actor, message(act, fields))
const ok = reply => { assert.equal(reply.ok, true, JSON.stringify(reply)); return reply }
const event = (name, fields) => console.log(JSON.stringify({ event: name, ...fields }))
const open = ok(await send(a, 'open', { piece: 'story', ifVersion: null }))
const original = { work: open.work }
const file = join(open.path, 'test')
const attach = async () => {
  const lease = await host.attachTerminal(team, a, open.work)
  const address = addressOf(team, randomUUID())
  lease.bindTerminal(address)
  const event = { ...original, address, requestId: randomUUID(), opener: a.handle, by: b, hand: b, epoch: 2, reason: 'closed' }
  return { ...lease, event, stop: { ...event, via: 'named', nominee: b.handle } }
}
const no = async promise => assert.equal((await promise).code, 'not-found')
const text = (who, at) => send(who, 'look', { at: at.replace('@', '/test@') }).then(result => ok(result).text)

await writeFile(file, 'initial')
const first = ok(await send(a, 'save', original))
await writeFile(file, 'base')
const base = ok(await send(a, 'save', original))
assert.notEqual(first.version, base.version)
const own = ok(await send(b, 'write', { at: 'story/test', ifVersion: null, text: 'mine' }))
const initial = await attach()
assert.equal(initial.notice, '接手的人能把这里的内容存成他自己的一版')
await assert.rejects(host.attachTerminal(team, b, open.work), { code: 'not-found' })
await assert.rejects(host.attachTerminal(team, a, '0'.repeat(32)), { code: 'not-found' })
await no(send(b, 'save', original))
assert.equal((await send(a, 'save', original)).code, 'busy')
for (const reason of ['running', 'cleanup-unconfirmed']) {
  const denied = await initial.stopped({ ...initial.stop, reason })
  assert.equal(denied.next, '终端还没停干净')
  assert.equal(denied.work, undefined)
  assert.equal((await send(a, 'close', original)).code, 'busy')
}
initial.release()
const newer = await attach()
await no(initial.stopped(initial.stop))
await no(newer.stopped(initial.stop))
await no(newer.stopped({ ...newer.stop, by: c }))
newer.release()
const passedOn = await attach()
await no(passedOn.stopped({ ...passedOn.stop, epoch: 3, hand: c, nominee: c.handle }))
passedOn.release()
const removed = await attach()
admitted = false
await no(removed.stopped(removed.stop))
removed.release()
admitted = true
for (const invalid of [{ via: 'named', nominee: c.handle }, { via: 'idle', idleMs: 4099, requiredMs: 4100 }]) {
  const lease = await attach()
  await no(lease.stopped({ ...lease.event, ...invalid }))
  lease.release()
}
const pending = join(directory, 'handoffs')
await assert.rejects(readdir(pending), { code: 'ENOENT' })
event('denied', { oldWork: true, released: true, staleTerminal: true, wrongNominee: true, earlyIdle: true, neverHeld: true, superseded: true, revoked: true, dirtyStop: true, busy: true })

for (const [leaf, data] of [['.env', 'placeholder'], ['secret.key', 'placeholder'], ['note', ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')]]) {
  const blocked = await attach()
  await writeFile(join(open.path, leaf), data)
  const denied = await blocked.stopped(blocked.stop)
  assert.equal(denied.code, 'blocked')
  assert.deepEqual(denied.paths, [leaf])
  blocked.release()
  await unlink(join(open.path, leaf))
}
await assert.rejects(readdir(pending), { code: 'ENOENT' })
event('blocked', { files: 3, copies: 0 })
const live = await attach()
present = false
await no(send(a, 'look'))
assert.equal(await live.verify(b), true)
await writeFile(file, 'at stop')
await writeFile(join(open.path, 'binary'), Buffer.from([0, 1, 255]))
const frozen = ok(await live.stopped({ ...live.event, via: 'idle', idleMs: 4100, requiredMs: 4100 }))
assert.equal(frozen.openedFrom, base.version)
assert.notEqual(frozen.work, open.work)
assert.notEqual(frozen.piece, 'story')
assert.equal(frozen.path, undefined)
await no(live.stopped(live.stop))
live.release()
const task = { work: frozen.work }
const ref = { address: live.event.address, requestId: live.event.requestId }
await no(host.stopReceipt(team, c, ref))
await no(host.stopReceipt(team, b, initial.event))
await no(host.stopReceipt(team, b, { ...ref, requestId: randomUUID() }))
assert.deepEqual(await readdir(pending), [task.work + '.json'])
await no(send(c, 'save', task))
await no(send(b, 'save', original))
assert.equal((await send(b, 'close', task)).code, 'dirty')
assert.equal(await text(b, base.at), 'base')
assert.equal(ok(await send(b, 'look')).pieces.length, 2)
await writeFile(file, 'late')
await unlink(join(open.path, 'binary'))
admitted = false
await no(send(b, 'save', task))
await no(host.stopReceipt(team, b, ref))
admitted = true
host = new DiskNode(policy)
assert.deepEqual(await host.stopReceipt(team, b, ref), frozen)
const request = message('save', task)
const answer = ok(await host.request(b, request))
await no(host.stopReceipt(team, b, ref))
assert.equal(answer.member, b.handle)
assert.equal(answer.piece, frozen.piece)
assert.notEqual(answer.version, base.version)
assert.equal(await text(c, answer.at), 'at stop')
assert.equal(ok(await send(b, 'look', { at: own.at })).text, 'mine')
const bin = ok(await send(b, 'look', { at: answer.at.replace('@', '/binary@') }))
assert.deepEqual(Buffer.from(bin.base64, 'base64'), Buffer.from([0, 1, 255]))
assert.equal(await readFile(file, 'utf8'), 'late')
assert.equal(await text(b, base.at), 'base')
await no(send(b, 'save', task))
assert.equal(ok(await send(b, 'close', task)).version, answer.version)
await no(host.stopReceipt(team, b, ref))
await assert.rejects(readFile(join(pending, task.work + '.json')), { code: 'ENOENT' })
await no(send(b, 'close', task))
admitted = false
await no(host.request(b, request))
admitted = true
host = new DiskNode(policy)
assert.deepEqual(await host.request(b, request), answer)
event('frozen', { recoveredStop: true, inactiveReceiptDenied: true, offlineOpener: true, restart: true, binary: true, storedOnce: true, base: base.version, other: answer.version })

present = true
await no(send(a, 'save', task))
assert.equal((await send(a, 'close', original)).code, 'dirty')
const later = ok(await send(a, 'save', original))
assert.equal(later.member, a.handle)
assert.notEqual(later.version, answer.version)
assert.equal(ok(await send(a, 'close', original)).closed, true)
await assert.rejects(attach(), { code: 'not-found' })
assert.equal(await text(b, later.at), 'late')
assert.equal(await text(a, first.at), 'initial')
assert.equal(await text(a, answer.at), 'at stop')
assert.equal(await text(b, base.at), 'base')
assert.equal(ok(await send(a, 'look')).pieces.length, 3)
assert.deepEqual(await readdir(join(directory, 'open')), [])
assert.deepEqual(await readdir(join(directory, 'pending')), [])
event('both', { retained: 3, initial: first.version, self: later.version, active: 0 })
