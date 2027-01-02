#!/usr/bin/env node
/** #1789 storage probe. Exercise WinFsp on two private roots before testing the signed link. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DiskNode } from '../lib/disk/node.js'
import { digest } from '../lib/disk/outbox.js'
import { Replica } from '../lib/disk/replica.js'
import { TeamDisk } from '../lib/disk/team.js'

const [executable, parent] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(isAbsolute(executable) && isAbsolute(parent))
const root = await mkdtemp(join(parent, 'disk-copy-'))
const team = 'owner/canvas/test'
const alice = { handle: 'alpha/1111111111111111', publicKey: 'test-a' }
const bob = { handle: 'beta/2222222222222222', publicKey: 'test-b' }
const directory = join(root, 'authority')
const config = { directory: join(root, 'guest'), executable, authority: 'origin-test', admitted: () => true }
const policy = { binding: () => ({ directory, executable }), members: () => [alice.handle, bob.handle] }
let host = new DiskNode(policy)
let guest = new Replica()
let online = true
let loseReply = false
const submitted = []
const missing = async path => assert.rejects(readFile(path), e => e.code === 'ENOENT')
const action = (act, args) => ({ act, team, requestId: randomUUID(), ...args })
function local(who, act, args) { return host.request(who, action(act, args)) }
async function call(request) {
  return guest.request(config, alice, request, async payload => {
    if (!online) throw Error('not connected')
    const shipment = payload?.shipment
    if (shipment) submitted.push(shipment.delta.entries.map(e => e.name))
    const answer = await host.request(alice, request, {
      site: 'guest', shipment, inspect: payload?.inspect !== undefined, fingerprint: payload?.inspect || (shipment && digest(shipment)),
    })
    if (shipment && loseReply) throw Error('lost reply')
    return answer
  })
}
const emit = (event, fields) => console.log(JSON.stringify({ event, ...fields }))
const ok = answer => { assert.equal(answer.ok, true, JSON.stringify(answer)); return answer }
const latest = async () => ok(await local(bob, 'look', {})).pieces
const textAt = async (ref, name) => ok(await local(bob, 'look', { at: ref.replace('@', '/' + name + '@') })).text
const initial = ok(await local(alice, 'write', { at: 'work/one.txt', ifVersion: null, text: 'zero' }))
const anchor = ok(await local(alice, 'write', { at: 'work/constant.txt', ifVersion: initial.version, text: 'unchanged' }))
const open = action('open', { piece: 'work', ifVersion: anchor.version })
const { work, path, version } = ok(await call(open))
assert.equal(version, anchor.version)
assert.equal(ok(await call(open)).path, path)
assert.equal(await readFile(join(path, 'one.txt'), 'utf8'), 'zero')
const hostShape = { executable, team, members: [alice.handle] }
await assert.rejects(TeamDisk.connect({ ...hostShape, directory: config.directory }), e => e.code === 'not-found')
await assert.rejects(TeamDisk.connect({ ...hostShape, directory, cache: config.authority }), e => e.code === 'not-found')
await assert.rejects(TeamDisk.connect({ ...hostShape, directory: config.directory, cache: 'different' }), e => e.code === 'not-found')
const before = await latest()
assert.equal(before.length, 1)
online = false
await writeFile(join(path, 'one.txt'), 'offline')
const queued = action('save', { work, message: 'offline' })
const waiting = await call(queued)
assert.equal(waiting.delivery, 'waiting', JSON.stringify(waiting))
assert.equal(waiting.last, anchor.version)
assert.ok(!Object.hasOwn(waiting, 'version'))
assert.equal((await call(action('close', { work }))).code, 'pending')
assert.equal((await call({ ...queued, message: 'other' })).code, 'duplicate')
assert.deepEqual(submitted, [])
const server = ok(await local(alice, 'write', { at: 'work/one.txt', ifVersion: anchor.version, text: 'on host' }))
await writeFile(join(path, 'one.txt'), 'still typing')
host = new DiskNode(policy)
guest = new Replica()
online = true
const held = await call(queued)
if (held.ok) emit('unexpected-overwrite', { sent: held.version, other: server.version,
  head: ok(await local(alice, 'look', { at: 'work/one.txt' })).text })
assert.equal(held.code, 'conflict', JSON.stringify(held))
assert.equal(held.last, server.version)
assert.notEqual(held.kept?.version, server.version)
assert.equal(await textAt(held.kept.at, 'one.txt'), 'offline')
assert.equal(await textAt(held.kept.at, 'constant.txt'), 'unchanged')
assert.equal(await textAt(before[0].at, 'one.txt'), 'zero')
assert.equal(ok(await local(alice, 'look', { at: 'work/one.txt' })).text, 'on host')
assert.equal(await readFile(join(path, 'one.txt'), 'utf8'), 'still typing')
assert.equal((await call(action('close', { work }))).code, 'dirty')
assert.equal((await latest()).length, 2)
assert.deepEqual(submitted, [['one.txt']])
emit('divergent', { server: server.version, kept: held.kept.version, sent: submitted[0], lateEditDirty: true })
await writeFile(join(path, 'one.txt'), 'offline')
ok(await call(action('close', { work })))
assert.equal((await call(open)).ok, false)
const { work: next, path: draft } = ok(await call(action('open', { piece: 'work' })))
await mkdir(join(draft, 'dir'))
const data = Buffer.from([0, 0xff, 8])
await writeFile(join(draft, 'dir', 'data.bin'), data)
await unlink(join(draft, 'one.txt'))
await writeFile(join(draft, '.env'), 'dummy')
assert.equal((await call(action('save', { work: next }))).code, 'blocked')
await unlink(join(draft, '.env'))
const attempt = action('save', { work: next })
loseReply = true
const lost = await call(attempt)
assert.equal(lost.delivery, 'uncertain', JSON.stringify(lost))
const head = (await latest()).find(x => x.piece === 'work')
assert.notEqual(head.version, server.version)
guest = new Replica()
host = new DiskNode(policy)
const receipt = ok(await call(attempt))
assert.equal(receipt.version, head.version)
assert.deepEqual(submitted, [['one.txt'], ['dir', 'dir/data.bin', 'one.txt']])
assert.equal(ok(await local(alice, 'look', { at: 'work/dir/data.bin' })).base64, data.toString('base64'))
assert.equal((await local(alice, 'look', { at: 'work/one.txt' })).code, 'not-found')
await missing(join(draft, 'one.txt'))
loseReply = false
await writeFile(join(draft, 'dir', 'data.bin'), 'new')
const second = ok(await call(action('save', { work: next })))
assert.notEqual(second.version, head.version)
assert.deepEqual(submitted[2], ['dir/data.bin'])
ok(await call(action('close', { work: next })))
assert.deepEqual(await readdir(join(config.directory, 'versions')), [])
assert.deepEqual(await readdir(join(config.directory, 'pending')), [])
assert.deepEqual(await readdir(join(directory, 'pending')), [])
emit('recovered', { version: head.version, current: second.version, repeatedSends: 0, guestVersions: 0, sent: submitted })
