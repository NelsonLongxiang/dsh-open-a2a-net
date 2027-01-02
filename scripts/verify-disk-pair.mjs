#!/usr/bin/env node
/** #1789. One test-only driver on each Windows machine. Bind every port to loopback.
 * An external authenticated connection forwards these three per-run ports. Exchange only
 * fixture identities and test receipts on the coordination socket. All disk operations
 * go through the real signed CLI and peer API, including both reads after reconnecting. */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { reserve, sides } from './verify-disk-link.mjs'

const [role, executable, parent, ...numbers] = process.argv.slice(2)
const [portA, portB, coordinator, pause] = numbers.map(Number)
assert.equal(process.platform, 'win32')
assert.ok(['authority', 'guest'].includes(role) && isAbsolute(executable) && isAbsolute(parent))
assert.ok([portA, portB, coordinator].every(p => Number.isInteger(p) && p > 1024 && p < 65536))
assert.equal(new Set([portA, portB, coordinator]).size, 3)
assert.ok(Number.isInteger(pause) && pause >= 0 && pause <= 60000)
const owner = role === 'authority'
const loop = '127.0.0.1'
const proof = process.env.DISK_PAIR_EXPECT
const token = owner ? randomBytes(32).toString('hex') : process.env.DISK_PAIR_LINK
delete process.env.DISK_PAIR_EXPECT
delete process.env.DISK_PAIR_LINK
assert.ok([proof, token].every(v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)))
const sum = t => createHash('sha256').update(t).digest('hex')
const log = (event, item = {}) => console.log(JSON.stringify({ event, role, ...item }))
const good = reply => { assert.equal(reply.ok, true, reply.code); return reply }
const file = r => r.at.replace('@', '/one.txt@')
const dir = await mkdtemp(join(parent, 'pair-'))
const port = await reserve(owner ? portA : portB)
const control = owner ? await reserve(coordinator) : undefined
let socket, side
try {
  if (owner) {
    const incoming = once(control, 'connection', { signal: AbortSignal.timeout(22500) })
    await writeFile(join(parent, 'pair-ready.json'), JSON.stringify({ nonceHash: sum(token) }), { flag: 'wx' })
    ;[socket] = await incoming
    control.close()
  } else {
    socket = connect(coordinator, loop)
    await once(socket, 'connect', { signal: AbortSignal.timeout(4000) })
  }
  assert.equal(socket.remoteAddress, loop)
  socket.setTimeout(pause + 15000, () => socket.destroy())
  socket.setNoDelay()
  let received = 0
  socket.on('data', chunk => { if ((received += chunk.length) > 16384) socket.destroy() })
  // A locally destroyed coordinator may close without an end event.
  const lines = createInterface({ input: socket })
  socket.once('close', () => lines.close())
  const messages = lines[Symbol.asyncIterator]()
  function send(step, fields = {}) { socket.write(JSON.stringify({ step, ...fields }) + '\n') }
  async function read(step) {
    const row = await messages.next()
    assert.ok(!row.done && row.value.length < 4096, 'test coordination ended at ' + step)
    const msg = JSON.parse(row.value)
    assert.equal(msg.step, step)
    return msg
  }
  if (owner) send('nonce', { token })
  const partner = (await read(owner ? 'link' : 'nonce')).token
  assert.ok(typeof partner === 'string' && sum(partner) === proof, 'wrong test pair')
  if (!owner) send('link', { token })
  const kind = numbers[4] ?? 'peer'
  assert.ok(['peer', 'named', 'idle', 'joint-named', 'joint-idle', 'joint-lost', 'joint-quota', 'joint-reader'].includes(kind))
  if (kind.startsWith('joint-')) {
    const { joint } = await import('./verify-disk-joint.mjs')
    side = await sides(executable, dir, owner ? partner : token)(owner ? 'desk' : 'other', port)
    await joint({ owner, side, portA, portB, pause, modules: numbers.slice(5), kind, send, read, log })
  } else if (kind !== 'peer') {
    await new Promise(resolve => port.close(resolve))
    const { startShell, joinShell } = await import('./verify-disk-shell-pair.mjs')
    const test = { executable, parent, port: portA, modules: numbers.slice(5), send, read, pause, idle: kind === 'idle',
      ephemeralKey: owner ? partner : token, log }
    if (owner) await startShell(test)
    else await joinShell(test)
  } else {
    side = await sides(executable, dir, owner ? partner : token)(owner ? 'desk' : 'other', port)
    const me = await side.actor(owner ? 'alpha' : 'beta', owner ? 'claude-code' : 'codex')
    send('card', { origin: side.origin, key: side.key, handle: me.handle, publicKey: me.publicKey })
    const peer = await read('card')
    assert.equal(peer.origin, 'http://' + loop + ':' + (owner ? portB : portA))
    assert.ok(typeof peer.key === 'string' && typeof peer.publicKey === 'string')
    assert.match(peer.handle, owner ? /^beta\/[a-f0-9]{16}$/ : /^alpha\/[a-f0-9]{16}$/)
    if (owner) await side.configure({ guests: { [peer.origin]: { key: peer.key, members: { [peer.handle]: peer.publicKey } } } })
    else await side.configure({ authority: { origin: peer.origin, key: peer.key } })
    await side.start(peer, owner)
    await me.publish()
    await side.canvas('create')
    await side.canvas('add-member', me.handle)
    send('published')
    await read('published')
    await side.inspect(peer, peer.handle)
    log('online', { node: process.version, independent: true })
    if (owner) {
      await side.canvas('add-member', peer.handle, peer.origin)
      const first = good(await me.call('write', { at: 'story/one.txt', ifVersion: null, text: 'initial' }))
      send('seed', { at: first.at, version: first.version })
      await read('has-read')
      const open = good(await me.call('open', { piece: 'story', from: first.at.replace('/one.txt@', '@'), ifVersion: first.version }))
      const original = { work: open.work }
      assert.equal((await me.call('save', original)).code, 'busy')
      const note = join(open.path, 'one.txt')
      // The terminal team owns cross-machine keyboard control. Here only the stop event is synthetic.
      await writeFile(note, 'at stop')
      const frozen = await side.stopLease()
      assert.notEqual(frozen.work, open.work)
      assert.equal(frozen.openedFrom, first.version)
      await side.stop()
      const start = Date.now()
      send('down')
      await read('seen-down')
      await writeFile(note, 'late')
      await delay(Math.max(0, pause - (Date.now() - start)))
      const downtime = Date.now() - start
      assert.ok(downtime >= pause)
      await side.start(peer)
      const later = good(await me.call('save', original))
      assert.equal(later.member, me.handle)
      good(await me.call('close', original))
      send('up', { work: frozen.work, later: later.at, version: later.version })
      const member = await read('saved')
      assert.equal(member.member, peer.handle)
      assert.equal(good(await me.call('look', { at: file(member) })).text, 'at stop')
      assert.equal(good(await me.call('look', { at: first.at })).text, 'initial')
      assert.equal(good(await me.call('look')).pieces.length, 2)
      assert.equal(new Set([first.version, member.version, later.version]).size, 3)
      assert.deepEqual(await readdir(join(side.directory, 'open')), [])
      const histories = join(side.directory, 'versions')
      const counts = []
      for (const entry of await readdir(histories)) counts.push((await readdir(join(histories, entry))).length)
      assert.deepEqual(counts.sort(), [1, 2])
      await side.canvas('remove-member', peer.handle)
      send('removed')
      await read('denied')
      log('paired-owner', { stop: 'fixture', downtime, initial: first.version, own: later.version,
        peer: member.version, counts, drivesReleased: true })
    } else {
      const first = await read('seed')
      assert.equal(good(await me.call('look', { at: first.at })).text, 'initial')
      send('has-read')
      await read('down')
      const offline = await me.call('look', { at: first.at })
      assert.equal(offline.ok, false)
      assert.ok(['unavailable', 'unresolved'].includes(offline.code))
      send('seen-down')
      const now = await read('up')
      const request = { work: now.work, requestId: randomUUID() }
      assert.match(request.work, /^h-[a-f0-9]{32}$/)
      assert.equal((await me.call('close', { work: now.work })).code, 'dirty')
      const saved = good(await me.call('save', request))
      assert.equal(saved.member, me.handle)
      good(await me.call('close', { work: now.work }))
      assert.deepEqual(await me.call('save', request), saved)
      assert.equal(good(await me.call('look', { at: file(saved) })).text, 'at stop')
      assert.equal(good(await me.call('look', { at: file({ at: now.later }) })).text, 'late')
      assert.equal(good(await me.call('look', { at: first.at })).text, 'initial')
      send('saved', { at: saved.at, version: saved.version, member: saved.member })
      await read('removed')
      assert.equal((await me.call('save', request)).code, 'not-found')
      await assert.rejects(readdir(side.directory), { code: 'ENOENT' })
      log('paired-guest', { offline: offline.code, initial: first.version, own: saved.version, peer: now.version,
        revoked: true, localStore: false, readAll: true })
      send('denied')
    }
  }
} finally {
  if (socket && !socket.destroyed) socket.end()
  if (control?.listening) control.close()
  if (port.listening) port.close()
  await side?.stop()
  socket?.destroy()
}
