#!/usr/bin/env node
/** Two isolated plugin processes, two local CLI homes, synthetic identities, one authoritative WinFsp disk. */
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { diskTestServices } from './verify-disk-members.mjs'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import { apply } from '../lib/index.js'
import { mcpClient } from './terminal-test-holder.mjs'
import { signOriginClaim } from '../lib/origin-claim.js'
import { encodePublicKey } from '../lib/card.js'

const team = 'desk/canvas/trial'
const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../cli/a2a.mjs', import.meta.url))
const emit = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }))
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result }

// Isolated owner process only. Test the disk callback with principals captured from
// two verified requests. There is no peer or HTTP operation that can mint a grant.
async function traceLease() {
  const { DiskNode } = await import('../lib/disk/node.js')
  const { addressOf } = await import('../lib/terminal/protocol.js')
  const address = addressOf(team, randomUUID())
  const request = DiskNode.prototype.request
  let opener, actor, lease, work
  DiskNode.prototype.request = async function (who, action, peer) {
    const answer = await request.call(this, who, action, peer)
    if (answer.ok && action.team === team && peer && action.act === 'look') actor = who
    if (answer.ok && action.team === team && !peer && action.act === 'open' && action.piece === 'story') {
      assert.ok(!lease && actor?.site)
      opener = who.handle
      work = answer.work
      lease = await this.attachTerminal(team, who, work)
      lease.bindTerminal(address)
    }
    return answer
  }
  return async () => {
    assert.ok(lease && actor?.site)
    DiskNode.prototype.request = request
    try {
      return await lease.stopped({ address, requestId: randomUUID(), opener, work, by: actor, hand: actor, epoch: 2,
        via: 'named', nominee: actor.handle, reason: 'closed' })
    } finally { lease.release() }
  }
}

async function serve() {
  const [{ port, home, zone, apiKey, peer, linkKey, origin, lostId, withLease, joint }] = await once(process, 'message')
  const stopLease = withLease ? await traceLease() : undefined
  if (lostId) {
    // Drop only this signed test receipt inside this child. The owner and the request stay unchanged.
    const forward = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const res = await forward(url, init)
      if (url === peer + '/a2a/disk-sync' && typeof init?.body === 'string') {
        const packet = JSON.parse(init.body)
        const action = JSON.parse(packet.command)
        const frozen = action.act === 'save' && action.work?.startsWith('h-') && packet.transfer === undefined
        if ((packet.transfer?.shipment || frozen) && action.requestId === lostId) {
          assert.equal(res.status, 200)
          await res.arrayBuffer()
          emit('receipt-dropped', { afterOwnerReply: true, frozen })
          throw new Error('test receipt lost')
        }
      }
      return res
    }
  }
  const ctx = new Context()
  let bind, status
  if (joint?.modules) {
    const { jointHost } = await import('./verify-disk-terminal.mjs')
    bind = await jointHost(ctx, home, joint.modules)
  } else await diskTestServices(ctx, home)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port })
  try {
    apply(ctx, {
      apiKey, session: 'test-' + zone, team: zone, routeTimeoutMs: 40_000, flushTimeoutMs: 300_000, announce: true,
      agentName: joint ? zone : 'test ' + zone, peers: [peer],
      ...(joint && { originClaimPinnedKeys: true, originClaimWindow: false }), delegates: [], peerAllowlist: [], referralLearning: false,
      linkKeys: { [peer]: linkKey }, teamScope: true, originClaimUrl: origin, sessionNodes: true,
      stateColdRowsTtlMs: 5000, cardCacheTtlMs: 0, cardCacheNegativeTtlMs: 3000, remoteRowsTtlMs: 15000,
      cardTtlMs: 172800000, dshHome: home,
    })
    const until = Date.now() + 6500
    while (true) {
      const ready = await fetch(origin + '/__dsh_a2a/state', { signal: AbortSignal.timeout(2200) })
      await ready.body?.cancel()
      if (ready.status === 401) break
      if (Date.now() > until) throw Error('No state route for ' + zone)
      await delay(30)
    }
    process.send('ready')
    let [signal] = await once(process, 'message')
    if (signal === 'bind-joint') {
      assert.ok(bind && joint && !withLease)
      const post = async (path, data) => {
        const reply = await fetch(origin + path, { method: 'POST', headers: {
          'Content-Type': 'application/json', 'X-API-Key': apiKey,
        }, body: data, redirect: 'error', signal: AbortSignal.timeout(6000) })
        return { status: reply.status, result: await reply.json() }
      }
      const canvas = async (action, id) => {
        const row = await post('/__dsh_a2a/canvas', JSON.stringify({ action, id, name: 'trial' }))
        assert.equal(row.result.ok, true)
      }
      status = await bind({ ctx, post, canvas, team }, [joint.opener, joint.holder], joint.idleMs,
        { [joint.holder]: joint.key })
      process.send('bound')
      ;[signal] = await once(process, 'message')
    }
    if (status && signal === 'verify-joint') {
      process.send({ active: status.active(), turns: status.turns() })
      ;[signal] = await once(process, 'message')
    }
    if (signal === 'test-clean-stop') {
      assert.ok(stopLease)
      process.send(await stopLease())
      await once(process, 'message')
    } else assert.equal(signal, 'close')
  } finally { await ctx.fiber.dispose() }
  process.disconnect()
}

export async function reserve(port = 0) {
  const server = createServer()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return server
}

export function sides(executable, dir, linkKey, lostId) {
  return async function side(zone, reservation) {
    const port = reservation.address().port
    const origin = 'http://127.0.0.1:' + port
    const apiKey = randomUUID()
    const home = join(dir, zone)
    const file = join(home, 'a2a', 'shared-disks.json')
    const directory = join(dir, zone + '-store')
    await mkdir(join(home, 'a2a'), { recursive: true })
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    await writeFile(join(home, 'a2a', 'node-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }),
      { flag: 'wx', mode: 0o600 })
    const key = encodePublicKey(publicKey)
    const configure = row => writeFile(file, JSON.stringify({ on: true, executable, teams: { [team]: { directory, ...row } } }))
    const post = async (path, payload) => {
      const res = await fetch(origin + path, { method: 'POST', headers: {
        'content-type': 'application/json', 'X-API-Key': apiKey,
      }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000), redirect: 'error' })
      return { status: res.status, result: await res.json() }
    }
    const canvas = async (action, id, home) => {
      const { result } = await post('/__dsh_a2a/canvas', { action, name: 'trial', id, home })
      if (result.ok !== true) throw Error(zone + ' canvas ' + action + ' ' + (result.error ?? result.code))
    }
    let child
    const inspect = async (other, member) => {
      const url = other.origin + '/.well-known/agent-card.json'
      const claim = signOriginClaim({ url, method: 'GET' }, { caller: zone, callerUrl: origin, privateKey, unbound: false, now: Date.now() })
      const res = await fetch(url, { headers: { ...claim, 'X-API-Key': linkKey }, signal: AbortSignal.timeout(6500) })
      assert.equal(res.status, 200, 'local peer card')
      const card = await res.json()
      assert.equal(card.publicKey, other.key)
      assert.ok(card.peers?.includes(origin))
      assert.ok(card.sessionTeams?.some(row => row.team === member && row.offline === false))
      emit('peer-card', { status: res.status, zone, pinned: true, reciprocal: true, present: true })
    }
    const stop = async () => {
      if (!child) return
      const ref = child
      child = undefined
      const done = once(ref, 'exit', { signal: AbortSignal.timeout(5500) })
      ref.send('close')
      assert.equal((await done)[0], 0)
    }
    const stopLease = async () => {
      assert.equal(zone, 'desk')
      const grant = once(child, 'message', { signal: AbortSignal.timeout(9500) })
      child.send('test-clean-stop')
      return ok((await grant)[0])
    }
    const start = async (peer, withLease = false, injectLoss = true, joint) => {
      if (reservation.listening) await new Promise(resolve => reservation.close(resolve))
      child = fork(fileURLToPath(import.meta.url), ['serve'], { cwd: dir, windowsHide: true, env: { ...process.env, DSH_HOME: home } })
      const ready = once(child, 'message', { signal: AbortSignal.timeout(9000) })
      child.send({ port, home, zone, apiKey, peer: peer.origin, linkKey, origin, withLease, joint, lostId: zone === 'other' && injectLoss ? lostId : undefined })
      assert.equal((await ready)[0], 'ready')
    }
    const actor = async (name, harness) => {
      const cliHome = join(home, 'test-' + name)
      const env = { ...process.env, A2A_HOME: origin, A2A_CLI_HOME: cliHome, A2A_KEY: apiKey }
      const invoke = async args => {
        try {
          return (await exec(process.execPath, [cli, ...args], { env, cwd: dir, windowsHide: true, timeout: 21000 })).stdout
        } catch (e) {
          if (['disk', 'terminal'].includes(args[0]) && e.code === 1 && e.stdout.startsWith('{')) return e.stdout
          throw Error('test CLI ' + args[0] + ' failed ' + e.code + ' ' + e.stderr?.replaceAll(apiKey, '...').slice(0, 175))
        }
      }
      await invoke(['init', name, '--harness', harness])
      const identity = JSON.parse(await readFile(join(cliHome, 'cli.json'), 'utf8'))
      const call = async (act, fields = {}) => JSON.parse(await invoke(['disk', act, '--data', JSON.stringify({ team, ...fields })]))
      return { handle: identity.handle, invoke, terminal: () => mcpClient(cli, env), publicKey: encodePublicKey(createPublicKey(identity.privateKeyPem)),
        publish: () => invoke(['publish']), call }
    }
    const jointStep = async signal => {
      assert.ok(child && ['bind-joint', 'verify-joint'].includes(signal))
      const ready = once(child, 'message', { signal: AbortSignal.timeout(12000) })
      child.send(signal)
      return (await ready)[0]
    }
    return { origin, key, actor, start, stop, stopLease, configure, canvas, post, directory, inspect, home, jointStep }
  }
}

async function fixture(executable, parent, pause, lose, handoff, quota) {
  const lostId = lose ? randomUUID() : undefined
  assert.equal(process.platform, 'win32')
  assert.ok(isAbsolute(executable) && isAbsolute(parent))
  const dir = await mkdtemp(join(parent, 'disk-link-'))
  const side = sides(executable, dir, randomUUID(), lostId)
  const portA = await reserve()
  const portB = await reserve()
  const owner = await side('desk', portA)
  const guest = await side('other', portB)
  const alice = await owner.actor('alpha', 'claude-code')
  const bob = await guest.actor('beta', 'codex')
  const foreign = await guest.actor('absent', 'script')
  const members = { [bob.handle]: bob.publicKey, [foreign.handle]: foreign.publicKey }
  const allow = quotaMiB => owner.configure({ guests: { [guest.origin]: { key: guest.key, members } }, quotaMiB })
  await allow()
  await guest.configure({ authority: { origin: owner.origin, key: owner.key } })
  try {
    await owner.start(guest, handoff)
    await guest.start(owner)
    await alice.publish()
    await bob.publish()
    await foreign.publish()
    // These two hosts only have CLI members. No DSH agent has been loaded.
    await owner.canvas('create')
    await guest.canvas('create')
    await guest.canvas('add-member', bob.handle)
    await guest.canvas('add-member', foreign.handle)
    await owner.canvas('add-member', alice.handle)
    await owner.inspect(guest, bob.handle)
    await guest.inspect(owner, alice.handle)
    await owner.canvas('add-member', bob.handle, guest.origin)
    emit('paired', { separateHosts: true, independentCli: true })
    const noKey = await owner.post('/a2a/disk-sync', { command: 'look' })
    assert.equal(noKey.status, 404)
    const absent = await foreign.call('look')
    assert.equal(absent.code, 'not-found', JSON.stringify(absent))
    const first = ok(await alice.call('write', { at: 'story/one.txt', ifVersion: null, text: 'initial' }))
    const entries = ok(await bob.call('look'))
    assert.equal(entries.pieces.length, 1)
    assert.equal(entries.pieces[0].version, first.version)
    const old = ok(await bob.call('look', { at: first.at }))
    assert.equal(old.text, 'initial')
    const notMine = await bob.call('write', { at: first.at, ifVersion: first.version, text: 'wrong' })
    assert.equal(notMine.code, 'not-found')
    emit('admitted', { owner: true, member: true, foreign: 'hidden', otherBranch: 'hidden', ownerKeyOnly: 'hidden' })
    if (handoff) {
      const opened = ok(await alice.call('open', { piece: 'story', from: first.at.replace('/one.txt@', '@'), ifVersion: first.version }))
      const original = { work: opened.work }
      assert.equal((await alice.call('save', original)).code, 'busy')
      const file = join(opened.path, 'one.txt')
      await writeFile(file, 'on stop')
      const frozen = await owner.stopLease()
      assert.equal(frozen.openedFrom, first.version)
      assert.notEqual(frozen.work, opened.work)
      await writeFile(file, 'after stop')
      const task = { work: frozen.work }
      await owner.stop()
      await owner.start(guest)
      assert.deepEqual(await foreign.call('save', task), absent)
      assert.deepEqual(await alice.call('save', task), absent)
      await owner.canvas('remove-member', bob.handle)
      assert.deepEqual(await bob.call('save', task), absent)
      await owner.canvas('add-member', bob.handle, guest.origin)
      assert.equal((await bob.call('close', task)).code, 'dirty')
      const submit = { ...task, requestId: lostId ?? randomUUID() }
      let visible
      if (lostId) {
        const rejected = await bob.call('save', submit)
        assert.equal(rejected.code, 'unresolved')
        assert.equal(rejected.requestId, lostId)
        const announced = ok(await alice.call('look')).pieces.filter(row => row.member === bob.handle)
        assert.equal(announced.length, 1)
        assert.equal(announced[0].piece, frozen.piece)
        visible = announced[0].version
        await guest.stop()
        await owner.stop()
        await owner.start(guest)
        await guest.start(owner, false, false)
      }
      const saved = ok(await bob.call('save', submit))
      if (lostId) {
        assert.equal(saved.version, visible)
        assert.equal((await bob.call('save', { ...submit, message: 'changed' })).code, 'duplicate')
        const dir = join(owner.directory, 'versions')
        const counts = []
        for (const key of await readdir(dir)) counts.push((await readdir(join(dir, key))).length)
        assert.deepEqual(counts.sort(), [1, 1])
        emit('grant-recovered', { restartedBoth: true, verifiedPublished: true, version: visible, counts })
      }
      assert.equal(saved.member, bob.handle)
      assert.equal(saved.piece, frozen.piece)
      assert.equal(ok(await alice.call('look', { at: saved.at.replace('@', '/one.txt@') })).text, 'on stop')
      assert.equal(ok(await bob.call('look', { at: first.at })).text, 'initial')
      assert.equal((await alice.call('close', original)).code, 'dirty')
      const later = ok(await alice.call('save', original))
      assert.notEqual(later.version, saved.version)
      assert.equal(later.member, alice.handle)
      assert.equal(ok(await bob.call('look', { at: later.at.replace('@', '/one.txt@') })).text, 'after stop')
      ok(await alice.call('close', original))
      ok(await bob.call('close', task))
      assert.deepEqual(await bob.call('save', task), absent)
      assert.deepEqual(await bob.call('save', submit), saved)
      assert.deepEqual(await bob.call('close', task), absent)
      await owner.canvas('remove-member', bob.handle)
      assert.deepEqual(await bob.call('save', submit), absent)
      await assert.rejects(readdir(guest.directory), { code: 'ENOENT' })
      assert.deepEqual(await readdir(join(owner.directory, 'open')), [])
      emit('guest-frozen', { stop: 'fixture', ownerRestarted: true, noGuestDisk: true, revoked: true, storedOnce: true,
        initial: first.version, onStop: saved.version, later: later.version })
      return
    }
    const ask = { piece: 'guest', from: entries.pieces[0].at, ifVersion: null, requestId: randomUUID() }
    const open = ok(await bob.call('open', ask))
    const { work, path } = open
    assert.match(path, /^[A-Z]:\\files$/)
    assert.equal(await readFile(join(path, 'one.txt'), 'utf8'), 'initial')
    emit('opened', { from: open.openedFrom })
    if (quota) {
      const { Capacity } = await import('../lib/disk/capacity.js')
      const { settledStore } = await import('./verify-disk-members.mjs')
      const measure = new Capacity()
      const authority = { origin: owner.origin, key: owner.key }
      const quotaMiB = 4
      const bytes = quotaMiB * 2 ** 20
      const file = join(path, 'one.txt')
      const save = { work, requestId: randomUUID() }
      const fill = async (directory, left) => {
        const pad = join(directory, 'usage.bin')
        await settledStore(directory)
        const sample = await measure.inspect(team, { directory, quotaMiB })
        assert.ok(sample.usedBytes > 0 && sample.usedBytes < bytes - left)
        await writeFile(pad, '', { flag: 'wx' })
        await truncate(pad, bytes - left - sample.usedBytes)
        assert.equal((await measure.inspect(team, { directory, quotaMiB })).usedBytes, bytes - left)
      }
      const journal = async () => JSON.parse(await readFile(join(guest.directory, 'open', work + '.copy'), 'utf8'))
      await writeFile(file, 'frozen request')
      await guest.configure({ authority, quotaMiB })
      await fill(guest.directory, 0)
      assert.equal((await bob.call('save', save)).code, 'quota')
      assert.equal((await journal()).pending, undefined)
      await guest.configure({ authority, quotaMiB: 8 })
      await allow(quotaMiB)
      await fill(owner.directory, 1)
      const ledger = () => readdir(join(owner.directory, 'requests'))
      const before = await ledger()
      assert.equal((await bob.call('save', save)).code, 'quota')
      const kept = await journal()
      assert.equal(kept.pending.id, save.requestId)
      assert.equal(kept.pending.sent, false)
      assert.deepEqual(await ledger(), before)
      await writeFile(file, 'later edit')
      assert.equal((await bob.call('save', { work })).delivery, 'waiting')
      const blocked = await bob.call('close', { work })
      assert.equal(blocked.code, 'pending')
      await owner.stop()
      await guest.stop()
      await allow(8)
      await owner.start(guest)
      await guest.start(owner)
      const published = ok(await bob.call('save', save))
      assert.equal((await journal()).pending, undefined)
      assert.equal(ok(await alice.call('look', { at: published.at.replace('@', '/one.txt@') })).text, 'frozen request')
      assert.equal(await readFile(file, 'utf8'), 'later edit')
      assert.equal((await bob.call('close', { work })).code, 'dirty')
      const later = ok(await bob.call('save', { work }))
      assert.equal(ok(await alice.call('look', { at: later.at.replace('@', '/one.txt@') })).text, 'later edit')
      assert.equal(ok(await bob.call('look', { at: first.at })).text, 'initial')
      await allow(quotaMiB)
      await guest.configure({ authority, quotaMiB })
      assert.equal((await measure.inspect(team, { directory: owner.directory, quotaMiB })).quotaState, 'full')
      assert.equal((await measure.inspect(team, { directory: guest.directory, quotaMiB })).quotaState, 'full')
      assert.deepEqual(await bob.call('save', save), published)
      const release = { work, requestId: randomUUID() }
      const done = ok(await bob.call('close', release))
      assert.equal(done.closed, true)
      assert.deepEqual(await bob.call('close', release), done)
      emit('quota-link', { localDenied: true, ownerDenied: true, bothRestarted: true,
        frozenSavedOnce: published.version, laterSaved: later.version, closeAtLimit: true })
      return
    }
    await owner.stop()
    const start = Date.now()
    await writeFile(join(path, 'one.txt'), 'offline edit')
    const save = { work, requestId: randomUUID() }
    const waiting = await bob.call('save', save)
    assert.equal(waiting.delivery, 'waiting', JSON.stringify(waiting))
    assert.equal(waiting.pendingId, save.requestId)
    assert.ok(!Object.hasOwn(waiting, 'version'))
    assert.equal((await bob.call('close', { work })).code, 'pending')
    await guest.stop()
    await guest.start(owner)
    assert.equal(await readFile(join(path, 'one.txt'), 'utf8'), 'offline edit')
    await delay(Math.max(0, pause - (Date.now() - start)))
    const downtime = Date.now() - start
    await owner.start(guest)
    const current = ok(await alice.call('write', { at: 'story/one.txt', ifVersion: first.version, text: 'on host' }))
    const saved = ok(await bob.call('save', save))
    assert.notEqual(saved.version, current.version)
    assert.equal(ok(await bob.call('save', save)).version, saved.version)
    assert.equal(ok(await bob.call('look', { at: current.at })).text, 'on host')
    assert.equal(ok(await alice.call('look', { at: saved.at.replace('@', '/one.txt@') })).text, 'offline edit')
    assert.equal(ok(await alice.call('look', { at: first.at })).text, 'initial')
    assert.equal(ok(await alice.call('look')).pieces.length, 2)
    assert.deepEqual(await readdir(join(guest.directory, 'versions')), [])
    await owner.canvas('remove-member', bob.handle)
    assert.deepEqual(await bob.call('open', ask), absent)
    assert.deepEqual(await bob.call('save', save), absent)
    assert.deepEqual(await bob.call('look'), absent)
    assert.deepEqual(await alice.call('look', { at: saved.at }), absent)
    await owner.canvas('add-member', bob.handle, guest.origin)
    assert.equal(ok(await bob.call('open', ask)).path, path)
    const close = { work, requestId: randomUUID() }
    ok(await bob.call('close', close))
    emit('offline-saved', { downtime, own: current.version, other: saved.version, initial: first.version, guestVersions: 0 })
    if (lostId) {
      const edit = ok(await bob.call('open', { piece: 'guest', from: saved.at, ifVersion: saved.version }))
      await writeFile(join(edit.path, 'after.txt'), 'delivered')
      const fields = { work: edit.work, requestId: lostId }
      const uncertain = await bob.call('save', fields)
      assert.equal(uncertain.delivery, 'uncertain', JSON.stringify(uncertain))
      assert.equal(uncertain.pendingId, lostId)
      const announced = ok(await alice.call('look')).pieces.find(row => row.member === bob.handle)
      assert.notEqual(announced.version, saved.version)
      assert.equal(ok(await alice.call('look', { at: announced.at.replace('@', '/after.txt@') })).text, 'delivered')
      await guest.stop()
      await guest.start(owner)
      const recovered = ok(await bob.call('save', fields))
      assert.equal(recovered.version, announced.version)
      assert.equal((await bob.call('save', { ...fields, message: 'different' })).code, 'duplicate')
      ok(await bob.call('close', { work: edit.work }))
      const histories = join(owner.directory, 'versions')
      const counts = []
      for (const entry of await readdir(histories)) counts.push((await readdir(join(histories, entry))).length)
      assert.deepEqual(counts.sort(), [2, 2])
      emit('checked-reply', { version: recovered.version, storedOnce: true, counts })
    }
    await owner.canvas('remove-member', bob.handle)
    assert.deepEqual(await bob.call('look'), absent)
    assert.deepEqual(await bob.call('close', close), absent)
    emit('revoked', { nextRequest: 'hidden', priorOpen: 'hidden', priorSave: 'hidden', priorClose: 'hidden' })
  } finally {
    await guest.stop()
    await owner.stop()
    if (portA.listening) portA.close()
    if (portB.listening) portB.close()
  }
}
const [first, parent, mode] = process.argv.slice(2)
if (import.meta.main) {
  if (first === 'serve') await serve()
  else await fixture(first, parent, mode === 'disconnect' ? 60000 : 0, mode === 'lost' || mode === 'handoff-lost',
    mode === 'handoff' || mode === 'handoff-lost', mode === 'quota')
}
