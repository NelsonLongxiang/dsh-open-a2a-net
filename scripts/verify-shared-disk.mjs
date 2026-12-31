#!/usr/bin/env node
/** Windows single-host acceptance. node scripts/verify-shared-disk.mjs <absolute-layerfs.exe> <private-NTFS-parent> <case> */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TeamDisk } from '../src/disk/team.ts'
import { LayerFS } from '../src/disk/layerfs.ts'
import { History } from '../src/disk/history.ts'

const [executable, parent, which] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.ok(executable && isAbsolute(executable) && /[\\/]layerfs\.exe$/i.test(executable))
assert.ok(parent && isAbsolute(parent) && (await lstat(parent)).isDirectory())
const config = directory => ({ executable, directory, team: 'trial', members: ['alice', 'bob'] })
const emit = (event, values = {}) => console.log(JSON.stringify({ event, ...values }))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const note = 'demo/notes/one.txt'
const mine = 'a2a://trial/alice/' + note
const theirs = 'a2a://trial/bob/' + note
const read = async (member, at, text) => {
  const result = await member.look({ at })
  assert.equal(result.kind, 'file')
  assert.deepEqual(result.bytes, Buffer.from(text))
  return result.version
}
const writing = (text, ifVersion, at = note) => ({ at, text, ifVersion })
const workAt = (opened, file = 'one.txt') => join(opened.path, 'notes', file)
const original = 'first version\n'

async function wal(options) {
  const { DatabaseSync } = await import('node:sqlite')
  const connect = file => {
    const db = new DatabaseSync(file)
    db.exec('pragma synchronous=normal')
    assert.equal(db.prepare('pragma synchronous').get().synchronous, 1)
    return db
  }
  const count = db => db.prepare('select count(*) as n from proof').get().n
  const check = db => {
    assert.equal(db.prepare('pragma journal_mode').get().journal_mode, 'wal')
    assert.equal(db.prepare('pragma integrity_check').get().integrity_check, 'ok')
    assert.equal(count(db), 2)
    assert.equal(db.prepare('select group_concat(label) as labels from (select label from proof order by rowid)').get().labels, 'one,two')
  }
  const exercise = async path => {
    const writer = connect(path)
    try {
      assert.equal(writer.prepare('pragma journal_mode=wal').get().journal_mode, 'wal')
      writer.exec("create table proof (label text); insert into proof values ('one')")
      for (const suffix of ['-wal', '-shm']) assert.ok((await lstat(path + suffix)).size > 0)
      const reader = connect(path)
      try {
        assert.equal(count(reader), 1)
        writer.exec("begin; insert into proof values ('two')")
        assert.equal(count(reader), 1)
        writer.exec('commit')
        check(reader)
      } finally { reader.close() }
    } finally { writer.close() }
  }
  await exercise(join(dirname(options.directory), 'ntfs.sqlite'))
  const team = await TeamDisk.create(options)
  const editor = team.forMember('alice')
  const draft = await editor.open({ piece: 'db' })
  await exercise(join(draft.path, 'demo.sqlite'))
  const saved = await editor.save({ work: draft.work })
  await editor.close({ work: draft.work })
  const second = await editor.open({ piece: 'db', ifVersion: saved.version })
  const db = connect(join(second.path, 'demo.sqlite'))
  try { check(db) } finally { db.close() }
  await editor.close({ work: second.work })
  emit('wal-after-remount', { sqlite: process.versions.sqlite, rows: 2, version: saved.version })
}

async function tree(options) {
  const team = await TeamDisk.create(options)
  const author = team.forMember('alice'), guest = team.forMember('bob')
  const draft = await author.open({ piece: 'example' })
  const before = join(draft.path, 'source')
  const name = '图纸 @3%'
  const after = join(draft.path, name)
  const payload = Buffer.from([0, 10, 128, 255, 99])
  await mkdir(before)
  await writeFile(join(before, 'page'), 'old')
  const first = await author.save({ work: draft.work })
  await rename(before, after)
  await rename(join(after, 'page'), join(after, 'notes'))
  await writeFile(join(after, 'notes'), payload)
  await writeFile(before, 'changed type')
  await mkdir(join(after, 'empty'))
  const current = await author.save({ work: draft.work })
  await author.close({ work: draft.work })
  const root = 'a2a://trial/alice/example/'
  const encoded = root + encodeURIComponent(name)
  await read(guest, root + 'source/page@' + first.version, 'old')
  await read(guest, root + 'source@' + current.version, 'changed type')
  await read(guest, encoded + '/notes@' + current.version, payload)
  assert.deepEqual((await guest.look({ at: encoded + '/empty' })).entries, [])
  assert.deepEqual((await guest.look({ at: encoded })).entries, ['empty/', 'notes'])
  await assert.rejects(guest.look({ at: encoded + '/page' }), { code: 'not-found' })
  emit('changed-tree', { before: first.version, current: current.version, sha256: digest(payload) })
}

async function empty(options) {
  const team = await TeamDisk.create(options)
  const editor = team.forMember('alice')
  const { path, work } = await editor.open({ piece: 'clean' })
  assert.ok((await lstat(path)).isDirectory())
  await rmdir(path)
  await assert.rejects(editor.save({ work }), { code: 'unavailable' })
  await assert.rejects(editor.close({ work }), { code: 'unavailable' })
  assert.deepEqual((await editor.look()).pieces, [])
  await mkdir(path)
  const sibling = join(dirname(path), 'misplaced')
  await writeFile(sibling, 'outside the returned folder')
  for (const action of [editor.save, editor.close]) await assert.rejects(action({ work }), { code: 'dirty', paths: ['/misplaced'] })
  assert.deepEqual((await editor.look()).pieces, [])
  await rm(sibling)
  await writeFile(join(path, 'note'), 'a')
  const saved = await editor.save({ work })
  await rm(join(path, 'note'))
  const cleared = await editor.save({ work })
  assert.notEqual(cleared.version, saved.version)
  await editor.close({ work })
  assert.deepEqual((await editor.look({ at: cleared.at })).entries, [])
  await read(editor, 'clean/note@' + saved.version, 'a')
}

async function workflow(options) {
  const team = await TeamDisk.create(options)
  const alice = team.forMember('alice'), bob = team.forMember('bob')
  assert.throws(() => team.forMember('charlie'), { code: 'not-found' })
  const first = await alice.write(writing(original, null))
  assert.equal(first.member, 'alice')
  assert.equal(await read(bob, first.at, original), first.version)
  const at = (await alice.look()).pieces[0].at
  await assert.rejects(bob.write(writing('not mine', first.version, mine)), { code: 'not-found' })
  await assert.rejects(alice.write({ ...writing('forged', first.version), member: 'bob' }), { code: 'invalid' })
  for (const addr of ['a2a://else/alice/demo', 'a2a://trial/charlie/demo', 'a2a://trial/alice/none']) {
    await assert.rejects(bob.look({ at: addr }), { code: 'not-found' })
  }

  const a = await alice.open({ piece: 'demo' })
  const b = await bob.open({ piece: 'demo', from: at })
  assert.notEqual(a.path, b.path)
  assert.equal(a.openedFrom, first.version)
  assert.equal(b.openedFrom, first.version)
  assert.equal(await readFile(workAt(b), 'utf8'), original)
  await writeFile(workAt(a), 'Alice')
  await writeFile(workAt(b), 'Bob')
  await assert.rejects(bob.save({ work: a.work }), { code: 'not-found' })
  await assert.rejects(bob.close({ work: a.work }), { code: 'not-found' })
  await assert.rejects(alice.close({ work: a.work }), { code: 'dirty', paths: ['notes/one.txt'] })
  await read(bob, mine, original)
  await assert.rejects(alice.look({ at: theirs }), { code: 'not-found' })
  const resumed = (await TeamDisk.connect(options)).forMember('bob')
  const savedB = await resumed.save({ work: b.work })
  const savedA = await alice.save({ work: a.work, message: '两份都留' })
  assert.notEqual(savedA.version, savedB.version)
  assert.equal(await read(bob, mine, 'Alice'), savedA.version)
  assert.equal(await read(alice, theirs, 'Bob'), savedB.version)
  await read(bob, first.at, original)
  await assert.rejects(alice.write(writing('stale', first.version)), { code: 'conflict', last: savedA.version })
  await assert.rejects(alice.write(writing('secret', savedA.version, 'demo/.env')), { code: 'blocked', paths: ['.env'] })
  await writeFile(workAt(a, 'danger.key'), 'test data only')
  await assert.rejects(alice.save({ work: a.work }), { code: 'blocked', paths: ['notes/danger.key'] })
  await assert.rejects(alice.close({ work: a.work }), { code: 'blocked', paths: ['notes/danger.key'] })
  await rm(workAt(a, 'danger.key'))
  assert.equal((await alice.save({ work: a.work })).version, savedA.version)
  assert.deepEqual((await bob.look({ at: savedA.at })).entries, ['notes/'])
  assert.deepEqual((await alice.look({ at: savedB.at, find: 'Bob' })).matches, [{ path: 'notes/one.txt', line: 1, text: 'Bob' }])
  await alice.close({ work: a.work })
  await bob.close({ work: b.work })
  await assert.rejects(resumed.save({ work: b.work }), { code: 'not-found' })
  emit('independent-saves', { first: first.version, alice: savedA.version, bob: savedB.version })

  const revert = await alice.open({ piece: 'demo', from: at, ifVersion: savedA.version })
  assert.equal(await readFile(workAt(revert), 'utf8'), original)
  await read(bob, mine, 'Alice')
  const restored = await alice.save({ work: revert.work })
  assert.notEqual(restored.version, first.version)
  assert.notEqual(restored.version, savedA.version)
  await alice.close({ work: revert.work })
  await assert.rejects(alice.write(writing('old handle', first.version)), { code: 'conflict' })
  const reopened = await TeamDisk.connect(options)
  const reader = reopened.forMember('bob')
  assert.equal(await read(reader, mine, original), restored.version)
  assert.equal(await read(reader, mine + '@' + savedA.version, 'Alice'), savedA.version)
  assert.equal(await read(reader, first.at, original), first.version)
  assert.equal(await read(reader, theirs, 'Bob'), savedB.version)
  assert.deepEqual(await reopened.recover(), [])
  emit('restored', { version: restored.version, readback: digest(original) })
}

async function conflict(options) {
  const team = await TeamDisk.create(options)
  const a = team.forMember('alice')
  const sameMember = (await TeamDisk.connect(options)).forMember('alice')
  const first = await a.write(writing(original, null))
  const editing = await a.open({ piece: 'demo' })
  await writeFile(workAt(editing), 'local draft')
  const remote = await sameMember.write(writing('new head', first.version))
  await assert.rejects(a.save({ work: editing.work }), { code: 'conflict', last: remote.version })
  assert.equal(await readFile(workAt(editing), 'utf8'), 'local draft')
  assert.equal(await read(a, note, 'new head'), remote.version)
  await assert.rejects(a.close({ work: editing.work }), { code: 'dirty', paths: ['notes/one.txt'] })
  const kept = await a.write(writing(await readFile(workAt(editing), 'utf8'), null, 'kept/one.txt'))
  await read(team.forMember('bob'), kept.at, 'local draft')
  await writeFile(workAt(editing), original)
  await a.close({ work: editing.work })
  emit('stale-preserved', { active: remote.version, kept: kept.version })

  // Both genuinely commit to separate private branches, then try the same publication slot.
  const publish = History.prototype.publish
  const waiting = Promise.withResolvers()
  const timeout = setTimeout(() => waiting.reject(Error('second publisher did not arrive')), 10_000)
  let arrived = 0
  History.prototype.publish = async function (...args) {
    if (++arrived === 2) waiting.resolve()
    await waiting.promise
    return publish.apply(this, args)
  }
  try {
    const results = await Promise.allSettled([a.write(writing('left', remote.version)), sameMember.write(writing('right', remote.version))])
    assert.equal(arrived, 2, JSON.stringify(results.map(r => r.reason?.code ?? r.status)))
    const winner = results.findIndex(x => x.status === 'fulfilled')
    assert.ok(winner >= 0)
    const lost = results[1 - winner].reason
    assert.equal(lost.code, 'conflict')
    assert.equal(lost.last, results[winner].value.version)
    assert.match(lost.attempt, /^[a-f0-9]{32}$/)
    assert.equal(await read(a, note, ['left', 'right'][winner]), results[winner].value.version)
    await read(a, remote.at, 'new head')
    const candidate = JSON.parse(await readFile(join(options.directory, 'conflicts', lost.attempt + '.json')))
    assert.equal(candidate.attempt, lost.attempt)
    assert.equal(candidate.previous, remote.version)
    assert.notEqual(candidate.commit, lost.last)
    const store = new LayerFS(executable, join(options.directory, 'root'))
    const retained = await store.mount(candidate, true)
    try {
      assert.equal(await readFile(join(retained.path, 'files', 'notes', 'one.txt'), 'utf8'), ['right', 'left'][winner])
    } finally { await store.unmount(retained) }
    const restarted = await TeamDisk.connect(options)
    assert.deepEqual(await restarted.recover(), [])
    await assert.rejects(a.look({ at: note + '@' + candidate.commit }), { code: 'not-found' })
    emit('concurrent-cas', { committed: arrived, published: results[winner].value.version, retained: candidate.commit, refused: 1 })
  } finally {
    clearTimeout(timeout)
    History.prototype.publish = publish
  }
}

async function interrupted(options, beforeRelease = false, beforeCommit = false) {
  const first = await (await TeamDisk.create(options)).forMember('alice').write(writing(original, null))
  const args = [fileURLToPath(import.meta.url), executable, options.directory, 'interrupt-child']
  const child = spawn(process.execPath, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
  child.send({ version: first.version, beforeRelease, beforeCommit })
  let out = ''
  child.stdout.setEncoding('utf8').on('data', s => { out += s })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(Error('publisher hung')) }, 25_000)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0 || (!signal && !code)) reject(Error('publisher was not interrupted'))
      else resolve()
    })
  })
  const marker = JSON.parse(out.trim())
  assert.equal(marker.event, 'before-publication')
  const team = await TeamDisk.connect(options)
  const reader = team.forMember('bob')
  await read(reader, first.at, original)
  assert.equal(await read(reader, mine, original), first.version)
  const answers = await team.recover()
  assert.equal(answers.length, 1)
  assert.equal(answers[0].attempt, marker.attempt)
  if (beforeCommit) {
    assert.equal(answers[0].state, 'unresolved')
    assert.equal(answers[0].last, first.version)
    const [intent] = await new History(options.directory).pending()
    assert.equal(intent.attempt, marker.attempt)
    assert.equal(intent.previous, first.version)
    assert.equal(await read(reader, mine, original), first.version)
    // The fault injector stopped before invoking commit. Only this test knows
    // that. Clean up its one exact staging mount after checking the refusal.
    const store = new LayerFS(executable, join(options.directory, 'root'))
    assert.equal(await store.releaseStaging(intent.workspace, { branch: intent.branch, commit: intent.base }), 'unmounted')
    emit('not-submitted', { previous: first.version, unresolved: intent.attempt })
    return
  }
  assert.equal(answers[0].state, 'saved')
  assert.equal(answers[0].staging, beforeRelease ? 'unmounted' : 'not-observed')
  assert.equal(await read(reader, mine, 'interrupted'), marker.commit)
  await read(reader, first.at, original)
  assert.deepEqual(await team.recover(), [])
  emit('recovered', { before: first.version, confirmed: marker.commit, attempt: marker.attempt })
}
if (which === 'interrupt-child') {
  assert.ok(process.connected)
  const { version, beforeRelease, beforeCommit } = await new Promise(resolve => process.once('message', resolve))
  const team = await TeamDisk.connect(config(parent))
  const stop = async (attempt, commit) => {
    process.stdout.write(JSON.stringify({ event: 'before-publication', attempt, commit }) + '\n',
      () => process.kill(process.pid, 'SIGKILL'))
    return await new Promise(() => {})
  }
  if (beforeCommit) {
    LayerFS.prototype.commit = (_drive, attempt) => stop(attempt, null)
  } else if (beforeRelease) {
    const commit = LayerFS.prototype.commit
    LayerFS.prototype.commit = async function (drive, attempt, message) {
      return stop(attempt, await commit.call(this, drive, attempt, message))
    }
  } else History.prototype.publish = (intent, commit) => stop(intent.attempt, commit)
  await team.forMember('alice').write(writing('interrupted', version))
  assert.fail('unexpected publication')
} else {
  const actions = new Map(Object.entries({
    empty, workflow, tree, wal, conflict, interrupted, retained: opts => interrupted(opts, true), pending: opts => interrupted(opts, true, true),
  }))
  const action = actions.get(which)
  assert.ok(action, 'choose empty, workflow, tree, wal, conflict, pending, interrupted or retained')
  const run = await mkdtemp(join(parent, 'shared-disk-'))
  emit('fixture', { which, run })
  await action(config(join(run, 'team')))
  emit('passed', { which })
}
