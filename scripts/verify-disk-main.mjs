#!/usr/bin/env node
/** Isolated Windows test with the real host, signed CLI, MCP stdio and LayerFS.
 * Fresh synthetic members on one computer. No model call or user profile. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTeam } from './verify-disk-members.mjs'

const emit = (event, fields) => console.log(JSON.stringify({ event, ...fields }))

async function mcp(cli, actor, dir, name, args) {
  const packets = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name, arguments: args } },
  ]
  const text = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'disk', 'mcp'],
      { env: actor.env, cwd: dir, timeout: 18000, windowsHide: true }, (err, stdout) => {
        if (err) reject(Error('MCP transport exit ' + err.code))
        else resolve(stdout)
      })
    child.stdin.on('error', reject)
    child.stdin.end(packets.map(p => JSON.stringify({ jsonrpc: '2.0', ...p })).join('\n') + '\n')
  })
  const replies = text.trim().split('\n').map(s => JSON.parse(s))
  assert.equal(replies[0].result.protocolVersion, '2025-06-18')
  assert.ok(replies[1].result.tools.some(t => t.name === name))
  const result = replies[2].result.structuredContent
  assert.equal(result.ok, true, name + ':' + result.code)
  assert.equal(result.caller, actor.handle)
  return result
}

async function verify({ alice, bob, outside: lead, canvas, post, restart, cli, team, dir, directory }) {
  const q = async (member, act, fields = {}) => {
    const r = await member.send(act, fields)
    assert.equal(r.ok, true, member.name + '/' + act + ':' + r.code)
    assert.equal(r.caller, member.handle)
    return r
  }
  const publish = (member, save) => q(member, 'publish', { piece: save.piece, version: save.version })
  const accept = p => q(lead, 'accept', { proposal: p.proposal })
  const write = (member, at, text) => q(member, 'write', { at, text, ifVersion: null })
  const readMain = async (piece, expectVersion, expected) => {
    const item = await q(lead, 'open', { piece })
    try {
      assert.equal(item.baseMain, expectVersion)
      assert.equal(item.openedFrom, expectVersion)
      assert.deepEqual((await readdir(item.path)).sort(), Object.keys(expected).sort())
      for (const [name, value] of Object.entries(expected)) assert.equal(await readFile(join(item.path, name), 'utf8'), value)
    } finally { await q(lead, 'close', { work: item.work }) }
  }

  await canvas('add-member', lead.handle)
  const sa = await write(alice, 'left/a', 'alpha')
  const sb = await write(bob, 'right/b', 'beta')
  const pa = await publish(alice, sa)
  const pb = await mcp(cli, bob, dir, 'publish', { team, piece: sb.piece, version: sb.version })
  assert.equal(pa.baseMain, pb.baseMain)
  assert.equal((await alice.send('accept', { proposal: pa.proposal })).code, 'not-found')
  assert.deepEqual((await q(lead, 'review')).items, [])
  const control = await post('/__dsh_a2a/canvas', JSON.stringify({ action: 'disk-main', act: 'inspect', team }))
  assert.equal(control.result.code, 'owner-proof')
  emit('no-inferred-holder', { apiKeyRefused: true, queued: 2 })

  // Configure this new fixture's own roster while its host is stopped.
  await restart(async () => {
    const target = join(dir, 'home', 'a2a', 'canvas.json')
    const stat = await lstat(target)
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1)
    const snapshot = JSON.parse(await readFile(target, 'utf8'))
    assert.equal(snapshot.teams.length, 1)
    const row = snapshot.teams[0]
    assert.equal(row.name, 'trial')
    assert.deepEqual(row.members, [alice.handle, bob.handle, lead.handle])
    assert.equal(row.lead, undefined)
    row.lead = lead.handle
    await writeFile(target, JSON.stringify(snapshot))
  })
  const pending = await mcp(cli, lead, dir, 'review', { team })
  assert.deepEqual(pending.items.map(r => r.proposal).sort(), [pa.proposal, pb.proposal].sort())
  const details = await q(lead, 'review', { proposal: pa.proposal })
  assert.deepEqual(details.items, [{ kind: 'added', type: 'file', path: 'a' }])
  const one = await accept(pa)
  const requestId = randomUUID()
  const two = await mcp(cli, lead, dir, 'accept', { team, proposal: pb.proposal, requestId })
  assert.equal(two.previous, one.version)
  assert.equal(two.proposedBy, bob.handle)
  assert.equal(two.acceptedBy, lead.handle)
  assert.deepEqual(await q(lead, 'accept', { proposal: pb.proposal, requestId }), two)
  await readMain('joint', two.version, { a: 'alpha', b: 'beta' })
  emit('published', { signed: 3, versions: 2, mcp: ['publish', 'review', 'accept'], reopened: true, repeatReceipt: true })

  const first = await publish(alice, await write(alice, 'next/a', 'new'))
  const own = await write(bob, 'keep/a', 'keep-原稿')
  const second = await publish(bob, own)
  const three = await accept(first)
  const conflict = await accept(second)
  assert.equal(conflict.state, 'rejected')
  assert.deepEqual(conflict.paths, ['a'])
  assert.equal(conflict.currentMain, three.version)
  assert.equal((await q(bob, 'look', { at: own.at })).text, 'keep-原稿')
  await readMain('after', three.version, { a: 'new', b: 'beta' })
  emit('same-path', { reason: !!conflict.reason, refused: true, originalIntact: true })

  const back = await q(lead, 'restore', { version: two.version, ifVersion: three.version })
  assert.equal(back.previous, three.version)
  assert.equal(back.restoredFrom, two.version)
  assert.notEqual(back.version, two.version)
  const deletion = await q(lead, 'restore', { version: one.version, ifVersion: back.version })
  assert.equal(deletion.needsApproval, true)
  assert.equal((await lead.send('accept', { proposal: deletion.proposal })).code, 'approval-required')
  const decline = await q(lead, 'reject', { proposal: deletion.proposal, reason: 'Keep both files.' })
  assert.equal(decline.reason, 'Keep both files.')
  await restart()
  await readMain('restored', back.version, { a: 'alpha', b: 'beta' })
  const history = await q(lead, 'review', { view: 'history' })
  assert.deepEqual(history.items.map(v => v.version), [back.version, three.version, two.version, one.version, pa.baseMain])
  assert.deepEqual(await readdir(join(directory, 'main', 'pending')), [])
  emit('restored', { accepted: history.revision, versionsWithSeed: history.items.length, blockedDeletion: true,
    manualRefusal: true, afterRestart: true, pendingMainCommit: false })

  // Reapply the rejected bytes after reading the restored main, on the same personal piece.
  const fresh = await q(bob, 'open', { piece: own.piece, ifVersion: own.version })
  assert.equal(fresh.baseMain, back.version)
  assert.equal(fresh.openedFrom, back.version)
  assert.equal(await readFile(join(fresh.path, 'a'), 'utf8'), 'alpha')
  const original = (await q(bob, 'look', { at: own.at })).text
  assert.equal(original, 'keep-原稿')
  await writeFile(join(fresh.path, 'a'), original)
  const revised = await q(bob, 'save', { work: fresh.work })
  await q(bob, 'close', { work: fresh.work })
  assert.notEqual(revised.version, own.version)
  const revisedProposal = await publish(bob, revised)
  assert.equal(revisedProposal.baseMain, back.version)
  const reviewed = await q(lead, 'review', { proposal: revisedProposal.proposal })
  assert.deepEqual(reviewed.items, [{ kind: 'modified', type: 'file', path: 'a' }])
  const resubmitted = await accept(revisedProposal)
  assert.equal(resubmitted.state, 'accepted')
  assert.equal(resubmitted.previous, back.version)
  await restart()
  await readMain('accepted-again', resubmitted.version, { a: original, b: 'beta' })
  assert.equal((await q(bob, 'look', { at: own.at })).text, original)
  const oldProposal = await q(bob, 'review', { proposal: second.proposal })
  assert.equal(oldProposal.state, 'rejected')
  assert.equal(oldProposal.baseMain, two.version)
  assert.deepEqual(await readdir(join(directory, 'main', 'pending')), [])
  emit('resubmitted', { exactBytes: true, samePiece: true, distinctVersion: true,
    oldDecisionPreserved: true, singleReviewedFile: true, readAfterRestart: true })
}

if (process.argv.length !== 4) throw Error('expected layerfs.exe and isolated scratch directory')
await withTeam(process.argv[2], process.argv[3], verify)
