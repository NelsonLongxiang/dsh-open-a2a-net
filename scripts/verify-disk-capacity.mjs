#!/usr/bin/env node
/** Opt-in. Exercise the signed CLI against a new, private WinFsp team. No existing team path is accepted. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { lstat, readFile, readdir, truncate, writeFile } from 'node:fs/promises'
import { Capacity, thresholds } from '../lib/disk/capacity.js'
import { settledStore, withTeam } from './verify-disk-members.mjs'

const MiB = 2 ** 20
const hosts = []
assert.deepEqual(thresholds(), { limitBytes: 256 * MiB, warningBytes: 192 * MiB, pauseBytes: 224 * MiB })

await withTeam(process.argv[2], process.argv[3], async ({ team, alice, bob, outside, configure, directory, restart }) => {
  const quotaMiB = 8
  const { warningBytes, pauseBytes, limitBytes } = thresholds(quotaMiB)
  const notes = []
  const meter = new Capacity((_, sample) => notes.push(sample.quotaState))
  const measure = () => meter.inspect(team, { directory, quotaMiB })
  const pad = join(directory, 'synthetic-usage.bin')
  const ledger = () => readdir(join(directory, 'requests'))
  let padding = 0
  const fill = async (target, expected) => {
    await settledStore(directory)
    const before = await measure()
    assert.ok(before.usedBytes > 0 && before.usedBytes < target, 'require a smaller isolated fixture')
    padding += target - before.usedBytes
    await truncate(pad, padding)
    const now = await measure()
    assert.equal(now.quotaState, expected)
    assert.equal(now.usedBytes, target)
    assert.equal(now.breakdown.other, padding)
    assert.equal(now.growthBytes.other, target - before.usedBytes)
    assert.equal(Object.values(now.breakdown).reduce((sum, bytes) => sum + bytes), target)
    assert.ok(now.breakdown.workspaces > 0 && now.breakdown.receipts > 0 && now.breakdown.versions > 0)
    console.log(JSON.stringify({ event: 'quota', expected, target, breakdown: now.breakdown }))
  }
  await configure(true, quotaMiB)
  const first = { requestId: randomUUID(), at: 'sample/data.txt', text: 'base', ifVersion: null }
  const base = await alice.send('write', first)
  assert.equal(base.ok, true, base.code)
  const [{ at }] = (await bob.send('look', {})).pieces
  const dirty = await bob.send('open', { piece: 'mine', from: at })
  assert.equal(dirty.ok, true, dirty.code)
  const note = join(dirty.path, 'data.txt')
  await writeFile(note, 'unsaved by beta')
  await writeFile(pad, '', { flag: 'wx' })
  await fill(warningBytes, 'warning')
  const opened = await alice.send('open', { piece: 'sample', from: base.at.replace('/data.txt@', '@'), ifVersion: base.version })
  assert.equal(opened.ok, true, opened.code)
  await fill(pauseBytes, 'paused')
  assert.equal((await alice.send('open', { piece: 'extra' })).code, 'quota')
  assert.equal((await bob.send('open', { piece: 'import', from: at })).code, 'quota')
  await fill(limitBytes - 1, 'paused')
  const projected = await ledger()
  assert.equal((await alice.send('write', { at: 'other/b.txt', text: '€', ifVersion: null })).code, 'quota')
  assert.deepEqual(await ledger(), projected)
  await fill(limitBytes, 'full')
  await restart()
  console.log(JSON.stringify({ event: 'capacity-restarted', portReused: true }))
  const prior = await ledger()
  assert.deepEqual(await alice.send('write', first), base)
  assert.equal((await alice.send('look', {})).pieces.length, 1)
  assert.equal((await outside.send('look', {})).code, 'not-found')
  assert.equal((await alice.signed({ team, requestId: randomUUID(), act: 'open', piece: 'fake', quotaMiB: 99 })).status, 400)
  const ask = { work: dirty.work, requestId: randomUUID() }
  assert.equal((await bob.send('save', ask)).code, 'quota')
  assert.equal((await alice.send('look', { at: base.at })).code, 'quota')
  assert.equal((await alice.send('write', { ...first, requestId: randomUUID() })).code, 'quota')
  assert.equal((await alice.send('open', { piece: 'sample' })).code, 'quota')
  assert.equal((await bob.send('close', { work: opened.work })).code, 'not-found')
  assert.equal((await alice.send('close', { work: 'a'.repeat(32) })).code, 'not-found')
  assert.deepEqual(await ledger(), prior)
  assert.equal((await measure()).usedBytes, limitBytes)
  const refused = await bob.send('close', { work: dirty.work })
  assert.equal(refused.code, 'dirty')
  assert.deepEqual(await ledger(), prior)
  assert.equal(await readFile(note, 'utf8'), 'unsaved by beta')
  const full = await measure()
  const calls = join(directory, 'root', 'home', 'trace', 'calls.jsonl')
  const logged = (await lstat(calls)).size
  const deniedAgain = await bob.send('close', { work: dirty.work })
  assert.equal(deniedAgain.code, 'dirty')
  assert.deepEqual(deniedAgain.paths, ['data.txt'])
  assert.deepEqual(await ledger(), prior)
  const repeated = await measure()
  assert.equal(repeated.breakdown.receipts, full.breakdown.receipts)
  assert.equal(repeated.breakdown.versions, full.breakdown.versions)
  assert.equal(repeated.breakdown.records, full.breakdown.records)
  const extraLog = (await lstat(calls)).size - logged
  assert.ok(extraLog > 0)
  assert.equal(repeated.breakdown.traces - full.breakdown.traces, extraLog)
  assert.equal(repeated.usedBytes - full.usedBytes,
    extraLog + repeated.breakdown.temporary - full.breakdown.temporary)
  const release = { work: opened.work, requestId: randomUUID() }
  const closed = await alice.send('close', release)
  assert.equal(closed.closed, true, closed.code)
  assert.deepEqual(await alice.send('close', release), closed)
  const after = await measure()
  assert.ok(after.usedBytes < limitBytes)
  assert.ok(after.breakdown.workspaces < full.breakdown.workspaces)
  console.log(JSON.stringify({ event: 'refusal', addedLedgerEntries: 0, refusedGrowthBytes: 0,
    dirtyCheckBytes: full.usedBytes - limitBytes, repeatedReceiptBytes: repeated.breakdown.receipts - full.breakdown.receipts,
    repeatedTraceBytes: extraLog, cleanReleasedNetBytes: repeated.usedBytes - after.usedBytes }))
  assert.equal(after.quotaState, 'paused')
  const small = await alice.send('write', { at: 'other/tiny.txt', text: 'a', ifVersion: null })
  assert.equal(small.ok, true, small.code)
  await configure(true, quotaMiB * 2)
  const saved = await bob.send('save', ask)
  assert.equal(saved.ok, true, saved.code)
  assert.equal(saved.member, bob.handle)
  assert.equal((await bob.send('close', { work: dirty.work })).closed, true)
  assert.equal((await alice.send('look', { at: saved.at, find: 'unsaved by beta' })).matches.length, 1)
  assert.equal((await bob.send('look', { at: base.at })).text, 'base')
  const last = await meter.inspect(team, { directory, quotaMiB: quotaMiB * 2 })
  assert.equal(last.quotaState, 'normal')
  assert.equal(last.breakdown.workspaces, 0)
  assert.deepEqual(notes, ['warning', 'paused', 'full', 'paused', 'normal'])
  const messages = hosts.flatMap(buffer => buffer.filter(msg => msg.args[0] === 'a2a: team disk capacity %s'))
  const notifications = messages.map(m => JSON.parse(m.args[1]))
  const levels = notifications.map(n => n.quotaState)
  assert.deepEqual(levels.slice(0, 4), ['warning', 'paused', 'full', 'paused'])
  assert.equal(levels.at(-1), 'normal')
  for (const n of notifications) {
    assert.equal(n.team, team)
    assert.equal(Object.values(n.breakdown).reduce((sum, size) => sum + size), n.usedBytes)
    assert.ok(!JSON.stringify(n).includes(dirty.work) && !JSON.stringify(n).includes('unsaved by beta'))
    assert.ok(!JSON.stringify(n).includes('synthetic-usage.bin'))
  }
  assert.equal(notifications[0].growthBytes.other, notifications[0].breakdown.other)
  assert.equal(notifications[2].usedBytes, limitBytes)
  console.log(JSON.stringify({ event: 'owner-notices', levels }))
  assert.deepEqual(await readdir(join(directory, 'open')), [])
  console.log(JSON.stringify({ event: 'quota-verified', notes, versions: 3, active: 0, original: 'intact', draft: 'saved' }))
}, undefined, { onHost: ctx => hosts.push(ctx.logger.buffer) })
