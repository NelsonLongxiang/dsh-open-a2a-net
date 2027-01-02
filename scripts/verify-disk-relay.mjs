#!/usr/bin/env node
/** One real DSH host, three signed CLIs, two terminals opened from the same WinFsp work. */
import assert from 'node:assert/strict'
import { verifyStop } from './verify-disk-stop.mjs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withTerminal } from './verify-disk-terminal.mjs'

function good(result) {
  assert.equal(result.ok, true, result.code)
  return result
}

await withTerminal([...process.argv.slice(2), 'handoff'], async (fixture, bind, until) => {
  const { alice, bob, outside: third, canvas, team, directory } = fixture
  await canvas('add-member', third.handle)
  const host = await bind(fixture, [alice.handle, bob.handle, third.handle], 600000)
  const base = good(await alice.send('write', { at: 'case/sub/note', text: 'base\n', ifVersion: null }))
  const original = good(await alice.send('open', { piece: 'case', from: base.at.replace('/sub/note@', '@'), ifVersion: base.version }))
  const own = { work: original.work }
  const note = join(original.path, 'sub', 'note')
  const sibling = join(original.path, 'sibling')
  const terminal = async (caller, ...args) => JSON.parse(await caller.invoke(['terminal', ...args]))
  const start = async () => {
    const opened = good(await terminal(alice, 'start', '--team', team, '--folder', 'sub',
      '--work', original.work, '--next', bob.handle))
    assert.equal(opened.diskNotice, '接手的人能把这里的内容存成他自己的一版')
    assert.equal(opened.hand, alice.handle)
    return opened.address
  }
  const take = async (caller, address, epoch) => {
    const now = good(await terminal(caller, 'take', address, '--epoch', String(epoch)))
    assert.equal(now.hand, caller.handle)
    assert.equal(now.epoch, epoch + 1)
    assert.equal(now.grant, undefined)
  }
  const read = async (who, at, path) => good(await who.send('look', { at: at.replace('@', '/' + path + '@') })).text
  let active, stopping = false
  try {
    await writeFile(sibling, 'unsaved by opener\n')
    const previous = active = await start()
    assert.equal((await terminal(third, 'stop', previous)).code, 'not-your-turn')
    await take(bob, previous, 1)
    await canvas('remove-member', bob.handle)
    assert.equal((await terminal(bob, 'stop', previous)).code, 'not-found')
    // The terminal permits replacing a missing member before the ten minutes elapse.
    // This take is real but it cannot authorize a snapshot.
    await take(third, previous, 2)
    stopping = true
    const early = good(await terminal(third, 'stop', previous))
    active = undefined
    assert.equal(early.reason, 'closed')
    // A departed holder does not confer transfer rights. There must not even be a private grant.
    assert.equal(Object.hasOwn(early, 'grant'), false)
    assert.equal(Object.hasOwn(early, 'work'), false)
    assert.doesNotMatch(JSON.stringify(early), /h-[a-f0-9]{32}/)
    verifyStop(good(await terminal(alice, 'ledger', previous)), previous, [alice.handle, bob.handle, third.handle])
    assert.equal(host.active(), 0)
    const pending = join(directory, 'handoffs')
    await assert.rejects(readdir(pending), { code: 'ENOENT' })
    console.log(JSON.stringify({ event: 'absent', hand: 3, idleMsRequired: 600000, grant: false, copies: 0 }))

    await canvas('add-member', bob.handle)
    stopping = false
    const current = active = await start()
    assert.notEqual(current, previous)
    assert.equal((await terminal(third, 'stop', previous)).code, 'over')
    assert.equal((await alice.send('save', own)).code, 'busy')
    await take(bob, current, 1)
    const pass = good(await terminal(bob, 'type', current, '--epoch', '2', '--seq', '1',
      '--text', 'printf "second\\n" >> note', '--next', third.handle))
    assert.equal(pass.next, third.handle)
    await until(async () => await readFile(note, 'utf8') === 'base\nsecond\n')
    await take(third, current, 2)
    assert.equal((await terminal(bob, 'stop', current)).code, 'not-your-turn')
    assert.equal((await bob.send('save', own)).code, 'not-found')
    good(await terminal(third, 'type', current, '--epoch', '3', '--seq', '1', '--text', 'printf "third\\n" >> note'))
    const frozen = 'base\nsecond\nthird\n'
    await until(async () => await readFile(note, 'utf8') === frozen)
    stopping = true
    const stop = good(await terminal(third, 'stop', current))
    active = undefined
    assert.equal(stop.reason, 'closed')
    assert.equal(host.active(), 0)
    const grant = good(stop.grant)
    assert.equal(grant.openedFrom, base.version)
    assert.notEqual(grant.work, original.work)
    const handed = { work: grant.work }
    assert.deepEqual(await readdir(pending), [grant.work + '.json'])
    const ledger = good(await terminal(bob, 'ledger', current))
    verifyStop(ledger, current, [alice.handle, bob.handle, third.handle])
    assert.equal(JSON.stringify(ledger).includes(grant.work), false)
    assert.equal(JSON.stringify(good(await terminal(alice, 'read', current))).includes(grant.work), false)
    assert.deepEqual(ledger.entries.filter(e => e.outcome === 'taken').map(e => e.epoch), [3, 2])
    assert.equal((await bob.send('save', handed)).code, 'not-found')
    assert.equal((await alice.send('save', handed)).code, 'not-found')
    await writeFile(note, frozen + 'later\n')
    await writeFile(sibling, 'private follow-up\n')
    const saved = good(await third.send('save', handed))
    assert.equal(saved.member, third.handle)
    assert.equal(saved.piece, grant.piece)
    assert.equal(await read(bob, saved.at, 'sub/note'), frozen)
    assert.equal(await read(bob, saved.at, 'sibling'), 'unsaved by opener\n')
    assert.equal(good(await third.send('look', { at: base.at })).text, 'base\n')
    assert.equal(await readFile(note, 'utf8'), frozen + 'later\n')
    assert.equal((await third.send('save', handed)).code, 'not-found')
    assert.equal(good(await third.send('close', handed)).closed, true)
    assert.equal((await third.send('save', handed)).code, 'not-found')
    const next = good(await alice.send('save', own))
    assert.equal(next.member, alice.handle)
    assert.notEqual(next.version, saved.version)
    assert.equal(good(await alice.send('close', own)).closed, true)
    assert.equal(await read(bob, next.at, 'sub/note'), frozen + 'later\n')
    assert.equal(await read(third, next.at, 'sibling'), 'private follow-up\n')
    assert.equal(await read(bob, saved.at, 'sub/note'), frozen)
    assert.equal(await read(bob, saved.at, 'sibling'), 'unsaved by opener\n')
    assert.equal(host.turns(), 0)
    console.log(JSON.stringify({ event: 'relay', cli: 3, terminals: 2, callback: 'host', lastHand: 3,
      oldStopDenied: true, previousHandDenied: true, privateReceipt: true, wholeWork: true,
      original: base.version, other: saved.version, opener: next.version, active: host.active(), turns: host.turns() }))
  } finally {
    if (active && !stopping) await terminal(alice, 'stop', active).catch(() => {})
    await host.stop()
  }
})
