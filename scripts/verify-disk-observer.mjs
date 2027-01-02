#!/usr/bin/env node
/** Opt-in. No disk command during the real observation interval. The app uses its ordinary timer. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Capacity } from '../lib/disk/capacity.js'
import { withTeam } from './verify-disk-members.mjs'

await withTeam(process.argv[2], process.argv[3], async ({ team, alice, ctx, configure, directory }) => {
  const quotaMiB = 4
  await configure(true, quotaMiB)
  const opened = await alice.send('open', { piece: 'editor' })
  assert.equal(opened.ok, true, opened.code)
  const meter = new Capacity()
  const before = await meter.inspect(team, { directory, quotaMiB })
  assert.equal(before.quotaState, 'normal')
  const log = () => ctx.logger.buffer.filter(m => m.args[0] === 'a2a: team disk capacity %s').map(m => JSON.parse(m.args[1]))
  assert.deepEqual(log(), [])
  const bytes = randomBytes(5 * 2 ** 20)
  const file = join(opened.path, 'example.bin')
  const start = Date.now()
  await writeFile(file, bytes, { flag: 'wx' })
  const after = await meter.inspect(team, { directory, quotaMiB })
  assert.equal(after.quotaState, 'full')
  assert.ok(after.breakdown.workspaces > before.breakdown.workspaces)
  while (!log().length && Date.now() - start < 68000) await delay(200)
  const events = log()
  assert.deepEqual(events.map(n => n.quotaState), ['full'])
  const [notice] = events
  assert.equal(notice.team, team)
  assert.equal(notice.breakdown.workspaces, after.breakdown.workspaces)
  assert.equal(notice.growthBytes.workspaces, after.breakdown.workspaces - before.breakdown.workspaces)
  assert.ok(notice.usedBytes >= notice.limitBytes)
  assert.ok(!JSON.stringify(notice).includes('example.bin'))
  console.log(JSON.stringify({ event: 'editor-growth', observedAfterMs: Date.now() - start, commandsWhileWaiting: 0,
    usedBytes: notice.usedBytes, limitBytes: notice.limitBytes, workspaceDelta: notice.growthBytes.workspaces }))
  assert.equal((await alice.send('save', { work: opened.work })).code, 'quota')
  assert.deepEqual(log().map(n => n.quotaState), ['full'])
  assert.ok(bytes.equals(await readFile(file)))
  await configure(true, 64)
  const saved = await alice.send('save', { work: opened.work })
  assert.equal(saved.ok, true, saved.code)
  assert.equal((await alice.send('close', { work: opened.work })).closed, true)
  const reopened = await alice.send('open', { piece: 'editor', from: saved.at, ifVersion: saved.version })
  assert.equal(reopened.ok, true, reopened.code)
  assert.ok(bytes.equals(await readFile(join(reopened.path, 'example.bin'))))
  assert.equal((await alice.send('close', { work: reopened.work })).closed, true)
  assert.deepEqual(log().map(n => n.quotaState), ['full', 'normal'])
  const final = await meter.inspect(team, { directory, quotaMiB: 64 })
  assert.equal(final.breakdown.workspaces, 0)
  console.log(JSON.stringify({ event: 'editor-restored', savedBytes: bytes.length, readEqual: true, active: 0 }))
})
