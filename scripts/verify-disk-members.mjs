#!/usr/bin/env node
/** Opt-in #1789 test, a new local plugin instance with no live agent or external peers. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createPrivateKey, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import { apply } from '../lib/index.js'
import { signOriginClaim } from '../lib/origin-claim.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../cli/a2a.mjs', import.meta.url))
const team = 'dsh/canvas/trial'
const emit = (event, data = {}) => console.log(JSON.stringify({ event, ...data }))
class EmptyAgents extends Service {
  constructor(ctx) { super(ctx, 'agents') }
  requireInitiator() { throw Error('no agent in the disk fixture') }
  roots() { return [] }
  get() { return undefined }
}

// DSH 0.3/0.4 resolve the prompt through the session projection service even when the
// fixture starts no agent. Use those packages from the isolated host that provided the prompt.
export async function diskTestServices(ctx, home) {
  const use = async plugin => {
    const fork = await ctx.plugin(plugin)
    if (fork?.error) throw fork.error
  }
  if (SystemPrompt.inject?.includes('sessionProjections')) {
    assert.ok(isAbsolute(home))
    process.env.DSH_HOME = home
    for (const name of ['dsh-session-data-persisted', 'dsh-session-store', 'dsh-session-projection']) {
      await use((await import('@deepseek-ai/' + name)).default)
    }
  }
  await use(SystemPrompt)
  await use(ToolRuntime)
  await use(EmptyAgents)
  assert.ok(ctx.systemPrompt && ctx.tools && ctx.agents, 'disk host services did not start')
}

// The isolated store checkpoints asynchronously. An exact boundary fixture must not
// count a WAL about to shrink while a new CLI process starts. Never request a checkpoint.
export async function settledStore(directory) {
  const end = Date.now() + 8000
  const store = join(directory, 'root', 'home', 'store', 'team', 'store.sqlite')
  assert.ok((await lstat(store)).isFile())
  while (true) {
    const stat = await lstat(store + '-wal').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat || stat.size === 0) return
    if (Date.now() >= end) throw Error('fixture WAL still active after 8s')
    await delay(100)
  }
}

export async function withTeam(executable, parent, run, setup, test = {}) {
  assert.equal(process.platform, 'win32')
  assert.ok(isAbsolute(executable) && isAbsolute(parent))
  const dir = await mkdtemp(join(parent, 'disk-team-'))
  const dshHome = join(dir, 'home')
  const directory = join(dir, 'team')
  const file = join(dshHome, 'a2a', 'shared-disks.json')
  const configure = (on, quotaMiB) => writeFile(file, JSON.stringify({ on, executable, teams: { [team]: { directory, quotaMiB } } }))
  await mkdir(join(dshHome, 'a2a'), { recursive: true })
  await configure(true)
  const apiKey = test.ephemeralKey ?? randomUUID()
  let ctx
  let port = test.port ?? 0
  let home
  const start = async (diskOnly = false) => {
    ctx = new Context()
    test.onHost?.(ctx)
    if (setup && !diskOnly) await setup({ ctx, dir, dshHome })
    else await diskTestServices(ctx, dshHome)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port })
    apply(ctx, {
      apiKey, session: 'test', team: 'dsh', routeTimeoutMs: 60_000, flushTimeoutMs: 300_000, announce: false,
      agentName: 'isolated disk fixture', peers: [], delegates: [], peerAllowlist: [], referralLearning: false,
      sessionNodes: true, stateColdRowsTtlMs: 5000, cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30000,
      remoteRowsTtlMs: 15000, cardTtlMs: 172800000, dshHome,
    })
    if (port) assert.equal(ctx.webServer.port, port)
    port = ctx.webServer.port
    home = 'http://127.0.0.1:' + port
    const until = Date.now() + 5000
    while (true) {
      // On Windows the next plugin instance reuses the port, never the old instance's pooled socket.
      const ready = await fetch(home + '/__dsh_a2a/state', { headers: { connection: 'close' },
        signal: AbortSignal.timeout(4000), redirect: 'error' })
      await ready.arrayBuffer()
      if (ready.status === 401) break
      if (Date.now() >= until) throw Error('isolated host not ready: HTTP ' + ready.status)
      await delay(30)
    }
  }
  const restart = async duringStop => {
    await ctx.fiber.dispose()
    if (duringStop) await duringStop()
    await start(!!duringStop)
  }
  try {
    await start()
    const post = async (path, data, more = {}) => {
      const result = await fetch(home + path, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'X-API-Key': apiKey, connection: 'close', ...more,
      }, body: data, redirect: 'error', signal: AbortSignal.timeout(15000) })
      const text = await result.text()
      assert.ok(text.startsWith('{'), 'non-JSON at ' + path + ' HTTP ' + result.status)
      return { status: result.status, result: JSON.parse(text) }
    }
    const canvas = async (action, id) => {
      const { status, result } = await post('/__dsh_a2a/canvas', JSON.stringify({ action, name: 'trial', id }))
      assert.equal(result.ok, true, 'canvas ' + action + ' HTTP ' + status + ' ' + (result.code ?? ''))
    }
    await canvas('create')
    const actor = async (name, harness, joinTeam) => {
      const cliHome = join(dir, name)
      const env = { ...process.env, A2A_HOME: home, A2A_CLI_HOME: cliHome, A2A_KEY: apiKey }
      const invoke = async args => {
        test.beforeCommand?.(name)
        try { return (await exec(process.execPath, [cli, ...args], { env, cwd: dir, windowsHide: true, timeout: 18000 })).stdout }
        catch (e) {
          if (['disk', 'terminal'].includes(args[0]) && e.code === 1 && e.stdout.startsWith('{')) return e.stdout
          throw Error('fixture CLI ' + args[0] + ' failed ' + e.code + ' ' + e.stderr?.replaceAll(apiKey, '...').slice(0, 180))
        }
      }
      await invoke(['init', name, '--harness', harness])
      await invoke(['publish'])
      const identity = JSON.parse(await readFile(join(cliHome, 'cli.json'), 'utf8'))
      const handle = identity.handle
      if (joinTeam) await canvas('add-member', handle)
      const send = async (act, fields) => JSON.parse(await invoke(['disk', act, '--data', JSON.stringify({ team, ...fields })]))
      const signed = (fields, body = fields, caller = identity, extra = {}) => {
        const path = '/a2a/disk'
        const claim = signOriginClaim({ url: home + path, method: 'POST', body: JSON.stringify(fields) }, {
          caller: caller.name, callerUrl: home + '/a2a/cli/' + encodeURIComponent(caller.handle),
          privateKey: createPrivateKey(identity.privateKeyPem), unbound: false, now: Date.now(),
        })
        return post(path, JSON.stringify(body), { ...claim, ...extra })
      }
      return { name, handle, send, signed, env, invoke }
    }
    const alice = await actor('alpha', 'claude-code', true)
    const bob = await actor('beta', 'codex', true)
    const outside = await actor('outside', 'script', false)
    emit('signed-fixture', { joined: 2, outsiders: 1 })
    await run({ alice, bob, outside, cli, team, dir, home, post, canvas, configure, directory, restart, ctx })
  } finally { await ctx.fiber.dispose() }
}

async function verify({ alice, bob, outside, team, post, canvas, configure, restart }) {
  const envelope = { act: 'look', team, requestId: randomUUID() }
  const absent = await alice.send('look', { at: 'none' })
  assert.equal(absent.code, 'not-found')
  assert.deepEqual(await outside.send('look', {}), absent)
  assert.deepEqual(await bob.send('look', { team: 'dsh/canvas/absent' }), absent)
  const denied = { status: 404, result: absent }
  assert.deepEqual(await post('/a2a/disk', JSON.stringify(envelope)), denied)
  assert.deepEqual(await outside.signed(envelope, envelope, alice), denied)
  assert.deepEqual(await alice.signed(envelope, { ...envelope, at: 'changed' }), denied)
  assert.deepEqual(await alice.signed(envelope, envelope, alice, { 'x-dsh-owner-delegate': 'fake' }), denied)
  assert.equal((await alice.signed({ ...envelope, member: bob.handle })).status, 400)
  assert.deepEqual((await alice.send('look', {})).pieces, [])
  emit('admission', { unsigned: 'hidden', outsider: 'hidden', wrongKey: 'hidden', changedBody: 'hidden' })

  const first = { at: 'demo/note.txt', ifVersion: null, text: 'hello', requestId: randomUUID() }
  const race = await Promise.all([alice.send('write', first), alice.send('write', first)])
  const saved = race.find(one => one.ok)
  assert.ok(saved)
  for (const one of race) {
    if (one.ok) assert.deepEqual(one, saved)
    else assert.equal(one.code, 'unresolved')
  }
  assert.deepEqual((await alice.send('look', {})).pieces.map(p => p.version), [saved.version])
  assert.equal(saved.caller, alice.handle)
  assert.equal(saved.member, alice.handle)
  assert.deepEqual(await alice.send('write', first), saved)
  assert.equal((await alice.send('write', { ...first, text: 'other' })).code, 'duplicate')
  assert.deepEqual(await outside.send('look', { at: saved.at }), absent)
  assert.equal((await bob.send('look', { at: saved.at })).text, 'hello')
  assert.deepEqual(await bob.send('write', { at: saved.at, text: 'wrong author', ifVersion: saved.version }), absent)
  const secret = await bob.send('write', { at: 'test/.env', text: 'synthetic', ifVersion: null })
  assert.equal(secret.code, 'blocked')
  assert.deepEqual(secret.paths, ['.env'])
  const from = (await bob.send('look', {})).pieces[0].at
  const open = { piece: 'draft', from, requestId: randomUUID() }
  const work = await bob.send('open', open)
  assert.equal(work.ok, true, work.code)
  assert.deepEqual(await bob.send('open', open), work)
  assert.deepEqual(await alice.send('save', { work: work.work }), absent)
  const note = join(work.path, 'note.txt')
  assert.equal((await readFile(note, 'utf8')), 'hello')
  await writeFile(note, 'edited by beta')
  await restart()
  assert.deepEqual(await alice.send('write', first), saved)
  assert.deepEqual(await bob.send('open', open), work)
  assert.equal(await readFile(note, 'utf8'), 'edited by beta')
  assert.equal((await alice.send('look', {})).pieces.length, 1)
  emit('host-restarted', { receipts: 2, sameDrive: true, preservedDraft: true, published: 1 })
  assert.equal((await bob.send('close', { work: work.work })).code, 'dirty')
  const done = { work: work.work, requestId: randomUUID() }
  const reply = await bob.send('save', done)
  assert.equal(reply.ok, true, reply.code)
  assert.deepEqual(await bob.send('save', done), reply)
  assert.equal(reply.member, bob.handle)
  const closed = { work: work.work, requestId: randomUUID() }
  assert.equal((await bob.send('close', closed)).closed, true)
  assert.equal((await bob.send('close', closed)).closed, true)
  assert.deepEqual(await bob.send('open', open), absent)
  const result = await alice.send('look', { at: reply.at, find: 'edited' })
  assert.deepEqual(result.matches, [{ path: 'note.txt', line: 1, text: 'edited by beta' }])
  assert.equal((await bob.send('look', { at: saved.at })).text, 'hello')
  await configure(false)
  assert.deepEqual(await bob.send('look', {}), absent)
  await configure(true)
  assert.equal((await alice.send('look', {})).pieces.length, 2)
  await canvas('remove-member', bob.handle)
  assert.deepEqual(await bob.send('save', done), absent)
  assert.deepEqual(await bob.send('look', {}), absent)
  assert.deepEqual(await alice.send('look', { at: reply.at }), absent)
  emit('cli-verified', { first: saved.version, next: reply.version, removed: 'hidden' })
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await withTeam(process.argv[2], process.argv[3], verify)
}
