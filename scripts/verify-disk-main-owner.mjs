#!/usr/bin/env node
/** Real isolated plugin and LayerFS. The host's login verdict is a test double.
 * No production identity, browser, model, or credentials are used. */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { withTeam } from './verify-disk-members.mjs'
import { reader } from './disk-owner-client.mjs'

let loggedIn = false
const test = {
  onHost(ctx) {
    const browserPeer = { id: 'test-owner' }
    ctx.provide('connection', {
      browserPeer,
      // A fixture login exists for this one owner RPC only. The general readiness check must remain anonymous.
      admit: req => loggedIn && req.method === 'POST' && req.url === '/__dsh_a2a/canvas'
        ? { peer: browserPeer } : { rejection: 401 },
    })
  },
}
const emit = (event, fields) => console.log(JSON.stringify({ event, ...fields }))

async function exercise({ alice, bob, dir, home, directory, post, team, restart }) {
  const owner = async fields => {
    const out = await post('/__dsh_a2a/canvas', JSON.stringify({ action: 'disk-main', team, ...fields }))
    assert.equal(out.status, 200)
    return out.result
  }
  const q = async (member, act, fields) => {
    const r = await member.send(act, fields)
    assert.equal(r.ok, true, act + ':' + r.code)
    assert.equal(r.caller, member.handle)
    return r
  }
  const configure = async who => restart(async () => {
    const file = join(dir, 'home', 'a2a', 'canvas.json')
    const stat = await lstat(file)
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1)
    const snapshot = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(snapshot.teams.length, 1)
    assert.equal(snapshot.teams[0].name, 'trial')
    snapshot.teams[0].lead = bob.handle
    snapshot.teams[0].projectOwner = who
    await writeFile(file, JSON.stringify(snapshot))
  })
  const check = { act: 'inspect' }
  assert.equal((await owner(check)).code, 'owner-proof')
  loggedIn = true
  const missing = await owner(check)
  assert.equal(missing.code, 'approval-required')
  assert.match(missing.localOwner, /^dsh-owner:[a-f0-9]{64}$/)
  await configure('different-human')
  assert.equal((await owner(check)).code, 'owner-unverified')
  await configure(missing.localOwner)
  const add = async (piece, file) => {
    const { version } = await q(alice, 'write', { at: piece + '/' + file, text: piece, ifVersion: null })
    const { proposal } = await q(alice, 'publish', { piece, version })
    return q(bob, 'accept', { proposal })
  }
  const x = await add('one', 'left')
  const y = await add('two', 'right')
  const pending = await q(bob, 'restore', { version: x.version, ifVersion: y.version })
  const { proposal } = pending
  const web = reader(join(dir, 'home'), home, team)
  const policy = join(dir, 'home', 'a2a', 'shared-disks.json')
  const meta = await lstat(policy)
  assert.ok(meta.isFile() && !meta.isSymbolicLink() && meta.nlink === 1)
  const config = JSON.parse(await readFile(policy, 'utf8'))
  assert.deepEqual(Object.keys(config.teams), [team])
  assert.equal(config.teams[team].directory, directory)
  for (const section of ['proposals', 'main-history'])
    assert.equal((await web.request('disk', { team, section })).status, 404)
  config.teams[team].ownerRead = true
  await writeFile(policy, JSON.stringify(config))
  const waiting = await web.section('proposals')
  assert.equal(waiting.items.length, 1)
  assert.equal(waiting.items[0].proposedBy, bob.handle)
  assert.equal(waiting.items[0].proposal, proposal)
  assert.equal(waiting.items[0].assessment, 'approval-required')
  const changes = await web.section('proposals', { proposal })
  const rollback = await web.section('main-history', { version: x.version })
  assert.equal(rollback.currentMain, y.version)
  assert.equal(rollback.needsApproval, true)
  assert.deepEqual(rollback.items, [{ path: 'right', kind: 'deleted', type: 'file' }])
  assert.deepEqual(changes.items, rollback.items)
  // The read delegate alone cannot enter a POST route. A request admitted by this
  // fixture's control key reaches the read handler, which must still refuse the method.
  for (const section of ['proposals', 'main-history']) {
    assert.equal((await web.request('disk', { team, section }, web.headers, 'POST')).status, 404)
    const admitted = { 'x-api-key': alice.env.A2A_KEY, ...web.headers }
    assert.equal((await web.request('disk', { team, section }, admitted, 'POST')).status, 405)
  }
  assert.equal((await bob.send('accept', { proposal })).code, 'approval-required')
  const detail = await owner({ ...check, proposal })
  assert.equal(detail.ok, true, detail.code)
  assert.equal(detail.expectedMain, y.version)
  assert.deepEqual(detail.items, [{ path: 'right', kind: 'deleted', type: 'file' }])
  const approve = { act: 'approve-delete', proposal, changeDigest: detail.changeDigest, expectedMain: detail.expectedMain, confirm: true }
  assert.equal((await owner({ ...approve, expectedMain: x.version })).code, 'conflict')
  loggedIn = false
  assert.equal((await owner(approve)).code, 'owner-proof')
  loggedIn = true
  assert.equal((await owner(approve)).state, 'approved')
  const restored = await q(bob, 'accept', { proposal })
  assert.equal(restored.approvedBy, missing.localOwner)
  assert.equal(restored.restoredFrom, x.version)
  assert.equal(restored.previous, y.version)
  assert.notEqual(restored.version, x.version)
  const versions = await web.section('main-history', { limit: 2 })
  assert.deepEqual(versions.items.map(r => r.version), [restored.version, y.version])
  assert.equal(versions.items[0].restoredFrom, x.version)
  assert.equal(versions.items[0].previous, y.version)
  assert.equal(versions.items[0].acceptedBy, bob.handle)
  const prior = await web.section('main-history', { cursor: versions.nextCursor })
  assert.deepEqual(prior.items.map(r => r.order), [1, 0])
  assert.deepEqual((await web.section('proposals')).items, [])
  assert.deepEqual((await web.section('main-history', { version: x.version })).items, [])
  emit('main-read', { ownerRead: 'opt-in', writeDenied: true, approvalSeparate: true, paged: true, netAfterRestore: 0 })
  emit('owner-approved', { actualControlRoute: true, login: 'test-double', stale: 'refused', signedOut: 'refused', restored: true })

  const info = await owner(check)
  assert.equal(info.holder.handle, bob.handle)
  const transfer = { act: 'set-holder', holder: info.candidates.find(s => s.handle === alice.handle),
    expectedHolder: info.holder, revision: info.revision, confirm: true }
  loggedIn = false
  assert.equal((await owner(transfer)).code, 'owner-proof')
  loggedIn = true
  assert.equal((await owner(transfer)).holder, alice.handle)
  assert.equal((await owner(transfer)).code, 'conflict')
  await restart()
  assert.equal((await owner(check)).holder.handle, alice.handle)
  const opened = await q(alice, 'open', { piece: 'proof' })
  try {
    assert.equal(opened.baseMain, restored.version)
    assert.deepEqual(await readdir(opened.path), ['left'])
    assert.equal(await readFile(join(opened.path, 'left'), 'utf8'), 'one')
  } finally { await q(alice, 'close', { work: opened.work }) }
  const draft = await q(alice, 'write', { at: 'own/next', ifVersion: null, text: 'new' })
  const own = await q(alice, 'publish', { piece: draft.piece, version: draft.version })
  assert.equal((await bob.send('accept', { proposal: own.proposal })).code, 'not-found')
  const end = await q(alice, 'accept', { proposal: own.proposal })
  assert.equal(end.acceptedBy, alice.handle)
  assert.equal(end.proposedBy, alice.handle)
  emit('owner-transfer', { previousHolderDenied: true, restart: true, ownProposalRequired: true })
}
if (process.argv.length !== 4) throw Error('expected layerfs.exe and isolated scratch directory')
await withTeam(process.argv[2], process.argv[3], exercise, undefined, test)
