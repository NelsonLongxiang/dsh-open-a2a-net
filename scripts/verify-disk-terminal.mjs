#!/usr/bin/env node
/** #1789 step 3. Only a new in-process host. No existing sessions, credentials, or model providers. */
import assert from 'node:assert/strict'
import { verifyStop } from './verify-disk-stop.mjs'
import { volume } from '../lib/disk/layerfs.js'
import { initialDiskFolder, initialFolder } from '../lib/terminal/settings.js'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { withTeam } from './verify-disk-members.mjs'

let scope, gitBash, python, mode
const entry = name => join(scope, '@deepseek-ai', name, 'lib', 'index.js')
const lib = name => import(pathToFileURL(entry(name)))
const emit = (event, data = {}) => console.log(JSON.stringify({ event, ...data }))

let file, base, agent, family
let turns = 0
async function setup({ ctx, dshHome, dir }) {
  base = join(dir, 'agent-work')
  await mkdir(base)
  file = join(dshHome, 'a2a', 'shared-terminals.json')
  await writeFile(file, '{"on":false}', { flag: 'wx' })
  process.env.DSH_HOME = dshHome
  const plug = async (plugin, config) => {
    const fork = await ctx.plugin(plugin, config)
    if (fork.error) throw fork.error
  }
  const metadata = await readFile(join(scope, '@deepseek-ai', 'dsh-agent-loop', 'package.json'), 'utf8')
  const { version } = JSON.parse(metadata)
  const release = /^0\.([234])\./.exec(version)
  assert.ok(release, 'test requires a known DSH terminal profile')
  family = Number(release[1])
  const { LlmAdapter } = await lib('dsh-llm')
  class NoRequests extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model } }
    async *stream() { turns++; assert.fail('a shared terminal must never invoke a model') }
  }
  const sessions = family === 2 ? ['dsh-session'] : ['dsh-session-data-persisted', 'dsh-session-store']
  for (const name of ['dsh-llm', ...sessions, 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools']) {
    await plug((await lib(name)).default)
  }
  await plug(await lib(family === 2 ? 'dsh-tool-executor-native' : 'dsh-tool-registry-native'))
  await plug((await lib('dsh-agent')).default)
  ctx.provide('workingDirectory', { defaultDirectory: base, get: () => base, ensure: async () => base })
  await plug((await lib('dsh-terminal')).default)
  // Mirror the shared-terminal test's trusted synthetic host only. Never change an existing session's policy.
  await plug((await lib('dsh-sandbox-policy')).default, { mode: 'danger-full-access', workspaceRoot: base })
  await plug((await lib('dsh-subprocess-local')).default)
  await plug(await lib('dsh-tool-terminal'), { enableRunInBackground: false })
  await plug((await lib('dsh-agent-loop')).default, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], new NoRequests())
  emit('test-host', { version, node: process.version })
}

async function until(test) {
  const end = Date.now() + 5600
  while (Date.now() < end) {
    if (await test()) return
    await wait(60)
  }
  assert.fail('no confirmed terminal result before deadline')
}

async function bind({ ctx, post, team, canvas }, trusted, handIdleMs, remoteKeys) {
  const agentOptions = { provider: 'fixture', model: 'fixture' }
  agent = family === 4
    ? (await ctx.agents.create({ sessionId: 'disk-owner', agentOptions, meta: { cwd: base } })).agent
    : await ctx.agentLoop.create('disk-owner', agentOptions, { cwd: base })
  const joined = await post('/__dsh_a2a/join', JSON.stringify({ id: agent.id }))
  assert.equal(joined.status, 200)
  assert.equal(joined.result.id, agent.id)
  if (team === 'desk/canvas/trial') assert.match(joined.result.team, /^desk\//)
  else assert.match(joined.result.team, /^dsh\//)
  await canvas('add-member', agent.id)
  emit('dsh-joined')
  const config = {
    on: true, backend: entry('dsh-terminal-bash'), gitBash, python, lifetimeMs: 45000, memoryMiB: 384, handIdleMs,
    teams: { [team]: { agent: agent.id, trusted, disk: true, remoteKeys } },
  }
  await writeFile(file, JSON.stringify(config))
  return { stop: () => writeFile(file, '{"on":false}'), active: () => ctx.terminals.list(agent).length, turns: () => turns }
}

async function check({ ctx, post, alice, bob, outside, team, canvas, directory }) {
  await bind({ ctx, post, team, canvas }, [alice.handle, bob.handle])
  const version = await alice.send('write', { at: 'lab/sub/note', ifVersion: null, text: 'base\n' })
  assert.ok(version.ok, version.code)
  const opened = await alice.send('open', { piece: 'lab', from: version.at.replace('/sub/note@', '@'), ifVersion: version.version })
  assert.ok(opened.ok, opened.code)
  const note = join(opened.path, 'sub', 'note')
  const task = { work: opened.work }
  assert.equal(await readFile(note, 'utf8'), 'base\n')
  assert.equal(initialFolder(base, '.'), base)
  assert.equal(initialDiskFolder(opened.path, '.'), opened.path)
  // The shared folder resolver also supports other providers. The WinFsp adapter owns
  // the drive-root constraint. Check it against the real mount record and a directory substitution.
  const { drive } = JSON.parse(await readFile(join(directory, 'open', opened.work + '.json'), 'utf8'))
  const mounted = { ...drive, outcome: 'mounted', project: 'team/disk', read_only: false }
  assert.match(opened.path, /^[A-Z]:\\files$/)
  assert.equal(join(volume(mounted, drive, false).path, 'files'), opened.path)
  assert.throws(() => volume({ ...mounted, path: base }, drive, false), /unresolved/)
  assert.equal(initialDiskFolder(opened.path, base), undefined)
  assert.equal(initialDiskFolder(opened.path, 'sub'), join(opened.path, 'sub'))
  const send = async (actor, ...fields) => JSON.parse(await actor.invoke(['terminal', ...fields]))
  const start = ['start', '--team', team, '--folder', 'sub', '--next', bob.handle, '--work', opened.work]
  let running, didStart = false, requestedStop = false
  try {
    assert.equal((await send(outside, ...start)).code, 'not-found')
    assert.equal((await send(bob, ...start)).code, 'not-found')
    assert.equal((await send(alice, ...start.slice(0, -2))).code, 'bad-folder')
    for (const target of ['..', 'a/../b', opened.path, base, 'no-folder']) {
      const invalid = start.map(field => field === 'sub' ? target : field)
      assert.equal((await send(alice, ...invalid)).code, 'bad-folder')
    }
    const first = await send(alice, ...start)
    assert.ok(first.ok, 'start ' + first.code)
    didStart = true
    running = first.address
    assert.equal(first.running, true)
    if (mode === 'handoff') assert.equal(first.diskNotice, '接手的人能把这里的内容存成他自己的一版')
    assert.equal((await alice.send('save', task)).code, 'busy')
    assert.equal((await alice.send('close', task)).code, 'busy')
    assert.equal((await send(alice, ...start)).code, 'not-found')
    emit('protected', { duplicate: 'hidden', otherOwner: 'hidden', invalidFolders: 5, save: 'busy', close: 'busy' })
    const type = (actor, epoch, text) => send(actor, 'type', running, '--epoch', String(epoch), '--seq', '1', '--text', text)
    const alpha = await type(alice, 1, 'printf "alpha-%s\\n" "$$" >> note')
    assert.equal(alpha.outcome, 'sent')
    assert.equal((await type(alice, 1, 'printf "alpha-%s\\n" "$$" >> note')).outcome, 'sent')
    await until(async () => /^base\nalpha-\d+\n$/.test(await readFile(note, 'utf8')))
    assert.equal((await bob.send('look', { at: version.at })).text, 'base\n')
    assert.equal((await send(bob, 'read', running)).running, true)
    const hand = await send(bob, 'take', running, '--epoch', '1')
    assert.equal(hand.epoch, 2)
    assert.equal((await type(alice, 1, 'echo denied >> note')).code, 'not-your-turn')
    assert.equal((await type(bob, 2, 'printf "beta-%s\\n" "$$" >> note')).outcome, 'sent')
    await until(async () => /^base\nalpha-(\d+)\nbeta-\1\n$/.test(await readFile(note, 'utf8')))
    await canvas('remove-member', bob.handle)
    assert.equal((await send(bob, 'read', running)).code, 'not-found')
    assert.equal((await send(bob, 'type', running, '--epoch', '2', '--seq', '2', '--text', 'echo denied >> note')).code, 'not-found')
    const stoppedByNext = mode === 'next' || mode === 'handoff'
    if (stoppedByNext) await canvas('add-member', bob.handle)
    requestedStop = true
    const result = await send(stoppedByNext ? bob : alice, 'stop', running)
    assert.equal(result.reason, 'closed')
    assert.equal(ctx.terminals.list(agent).length, 0)
    const ledger = await send(alice, 'ledger', running, '--limit', '100')
    verifyStop(ledger, running, [alice.handle, bob.handle], stoppedByNext ? bob.handle : alice.handle)
    assert.ok(ledger.entries.some(r => r.outcome === 'taken' && r.actor === bob.handle))
    assert.ok(ledger.entries.some(r => r.outcome === 'closed'))
    assert.ok(ledger.entries.some(r => r.outcome === 'closed' && r.actor === (stoppedByNext ? bob : alice).handle))
    assert.equal(ledger.entries.filter(r => r.outcome === 'sent').length, 2)
    running = undefined
    emit('same-bash', { handoff: true, inputOnce: true, removedUserDenied: true, oldWriterDenied: true, active: ctx.terminals.list(agent).length, turns })
    if (!stoppedByNext) await canvas('add-member', bob.handle)
    assert.equal((await bob.send('save', task)).code, 'not-found')
    emit('holder', { stoppedByNext, savedAsOpener: 'hidden' })
    let granted
    if (mode === 'handoff') {
      const receipt = result.grant
      assert.equal(receipt?.ok, true, JSON.stringify(receipt))
      assert.equal(receipt.openedFrom, version.version)
      assert.notEqual(receipt.work, task.work)
      assert.equal((await alice.send('save', { work: receipt.work })).code, 'not-found')
      const snapshot = await readFile(note, 'utf8')
      await writeFile(note, snapshot + 'after-stop\n')
      const own = { work: receipt.work }
      assert.equal((await bob.send('close', own)).code, 'dirty')
      granted = await bob.send('save', own)
      assert.equal(granted.ok, true, JSON.stringify(granted))
      assert.equal(granted.member, bob.handle)
      assert.equal(granted.piece, receipt.piece)
      assert.equal((await bob.send('close', own)).closed, true)
      assert.equal((await alice.send('look', { at: granted.at.replace('@', '/sub/note@') })).text, snapshot)
      assert.equal(await readFile(note, 'utf8'), snapshot + 'after-stop\n')
      emit('confirmed-stop', { signedCli: true, verifiedLedger: true, laterExcluded: true, hook: 'host',
        openedFrom: receipt.openedFrom, saved: granted.version })
    }
    const dirty = await alice.send('close', task)
    assert.equal(dirty.code, 'dirty')
    assert.deepEqual(dirty.paths, ['sub/note'])
    const saved = await alice.send('save', task)
    assert.ok(saved.ok, saved.code)
    assert.equal(saved.member, alice.handle)
    assert.notEqual(saved.version, version.version)
    const content = await readFile(note, 'utf8')
    assert.equal((await alice.send('close', task)).closed, true)
    assert.equal((await send(alice, ...start)).code, 'not-found')
    const latest = await bob.send('look', { at: saved.at, find: 'beta-' })
    assert.deepEqual(latest.matches, [{ path: 'sub/note', line: 3, text: content.trim().split('\n')[2] }])
    assert.equal((await bob.send('look', { at: version.at })).text, 'base\n')
    if (granted) {
      assert.notEqual(saved.version, granted.version)
      assert.equal((await bob.send('look', { at: saved.at.replace('@', '/sub/note@') })).text, content)
      assert.equal((await alice.send('look', {})).pieces.length, 2)
    }
    assert.equal(turns, 0)
    emit('saved-after-terminal', { version: saved.version, old: version.version, teamRead: true, turns })
  } finally {
    if (running && !requestedStop) await send(alice, 'stop', running).catch(() => {})
    await writeFile(file, '{"on":false}')
    if (!didStart) await alice.send('close', task).catch(() => {})
  }
}
/** Runs only in the disposable joint host. The terminal uses its product callback unchanged. */
export async function jointHost(ctx, dshHome, modules) {
  assert.equal(modules.length, 3)
  assert.ok(modules.every(isAbsolute))
  scope = modules[0]
  gitBash = modules[1]
  python = modules[2]
  await setup({ ctx, dshHome, dir: dshHome })
  return bind
}

export async function withTerminal(args, exercise = check, options) {
  const [exe, scratch, modules, shell, basePython, scenario] = args
  assert.ok([exe, scratch, modules, shell, basePython].every(isAbsolute))
  scope = modules
  gitBash = shell
  python = basePython
  mode = scenario
  await withTeam(exe, scratch, context => exercise(context, bind, until), setup, options)
}
if (import.meta.main) await withTerminal(process.argv.slice(2))
