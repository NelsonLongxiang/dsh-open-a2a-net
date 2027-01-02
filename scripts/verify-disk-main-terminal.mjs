#!/usr/bin/env node
/** CLI default starting folder -> confirmed terminal stop -> recipient save -> team review. */
import assert from 'node:assert/strict'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTerminal } from './verify-disk-terminal.mjs'
import { verifyStop } from './verify-disk-stop.mjs'

function ok(value) {
  assert.equal(value.ok, true, value.code)
  return value
}

await withTerminal([...process.argv.slice(2), 'handoff'], async (fixture, bind, until) => {
  const { alice, bob, outside: lead, canvas, team, dir, restart } = fixture
  await canvas('add-member', lead.handle)
  const host = await bind(fixture, [alice.handle, bob.handle], 600000)
  const run = async (actor, ...args) => ok(JSON.parse(await actor.invoke(['terminal', ...args])))
  const base = ok(await alice.send('write', { at: 'trial/note', ifVersion: null, text: 'first\n' }))
  const draft = ok(await alice.send('open', {
    piece: 'trial', from: base.at.replace('/note@', '@'), ifVersion: base.version,
  }))
  const note = join(draft.path, 'note')
  assert.equal(await readFile(note, 'utf8'), 'first\n')
  let current, stopping = false
  let saved, proposal
  try {
    const start = await run(alice, 'start', '--team', team, '--work', draft.work, '--next', bob.handle)
    current = start.address
    assert.equal(start.hand, alice.handle)
    const type = async (actor, epoch, line) => {
      const result = await run(actor, 'type', current, '--epoch', String(epoch), '--seq', '1', '--text', line)
      assert.equal(result.outcome, 'sent')
    }
    await type(alice, 1, 'printf "alpha-%s\\n" "$$" >> note')
    await until(async () => /^first\nalpha-\d+\n$/.test(await readFile(note, 'utf8')))
    assert.equal((await run(bob, 'take', current, '--epoch', '1')).epoch, 2)
    await type(bob, 2, 'printf "beta-%s\\n" "$$" >> note')
    await until(async () => /^first\nalpha-(\d+)\nbeta-\1\n$/.test(await readFile(note, 'utf8')))
    stopping = true
    const stop = await run(bob, 'stop', current)
    assert.equal(stop.reason, 'closed')
    assert.equal(host.active(), 0)
    assert.equal(host.turns(), 0)
    verifyStop(await run(alice, 'ledger', current), current, [alice.handle, bob.handle], bob.handle)
    const frozen = await readFile(note, 'utf8')
    const received = { work: ok(stop.grant).work }
    assert.notEqual(received.work, draft.work)
    await writeFile(note, frozen + 'private-after-stop\n')
    saved = ok(await bob.send('save', received))
    assert.equal(saved.member, bob.handle)
    assert.equal(ok(await bob.send('close', received)).closed, true)
    assert.equal(ok(await bob.send('look', { at: saved.at.replace('@', '/note@') })).text, frozen)
    const own = ok(await alice.send('save', { work: draft.work }))
    const released = ok(await alice.send('close', { work: draft.work }))
    assert.equal(released.closed, true)
    assert.equal(ok(await alice.send('look', { at: own.at.replace('@', '/note@') })).text, frozen + 'private-after-stop\n')
    assert.equal(ok(await alice.send('look', { at: base.at })).text, 'first\n')
    proposal = ok(await bob.send('publish', { piece: saved.piece, version: saved.version }))
    assert.equal(proposal.baseMain, draft.baseMain)
    assert.equal(proposal.state, 'pending')
    assert.equal((await alice.send('accept', { proposal: proposal.proposal })).code, 'not-found')
    console.log(JSON.stringify({ event: 'default-root-handoff', sameBash: true, omittedFolder: true,
      stopLedger: true, ownVersion: true, afterStopExcluded: true, originalClosed: true }))
  } finally {
    if (current && !stopping) await run(alice, 'stop', current)
    await host.stop()
  }

  await restart(async () => {
    const file = join(dir, 'home', 'a2a', 'canvas.json')
    const stat = await lstat(file)
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1)
    const snapshot = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(snapshot.teams.length, 1)
    const row = snapshot.teams[0]
    assert.ok(row.name === 'trial' && row.members.includes(lead.handle))
    assert.equal(row.lead, undefined)
    row.lead = lead.handle
    await writeFile(file, JSON.stringify(snapshot))
  })
  const request = { proposal: proposal.proposal }
  const review = ok(await lead.send('review', request))
  assert.equal(review.source.version, saved.version)
  assert.deepEqual(review.items, [{ path: 'note', kind: 'added', type: 'file' }])
  const admitted = ok(await lead.send('accept', request))
  assert.equal(admitted.acceptedBy, lead.handle)
  assert.equal(admitted.proposedBy, bob.handle)
  assert.equal(admitted.state, 'accepted')
  const latest = ok(await lead.send('open', { piece: 'result' }))
  try {
    assert.equal(latest.openedFrom, admitted.version)
    const expected = ok(await bob.send('look', { at: saved.at.replace('@', '/note@') })).text
    assert.equal(await readFile(join(latest.path, 'note'), 'utf8'), expected)
  } finally { assert.equal(ok(await lead.send('close', { work: latest.work })).closed, true) }
  console.log(JSON.stringify({ event: 'handoff-to-main', signedMembers: 3, accepted: true, restart: true, exactRead: true }))
})
