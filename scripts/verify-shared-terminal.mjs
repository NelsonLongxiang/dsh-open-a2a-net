// After pnpm build: pnpm verify -- node scripts/verify-shared-terminal.mjs <DSH packages> [Git Bash exe] [Python exe]
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { TerminalService } from '../lib/terminal/service.js'
import { dshOpen } from '../lib/terminal/dsh.js'

const [, , packages, gitBash, python] = process.argv
assert(packages, 'Pass the packages directory of a built DSH checkout')
const windows = process.platform === 'win32'
if (windows) assert(gitBash && python, 'Pass a dedicated Git for Windows usr/bin/bash.exe and 64-bit python.exe')
const path = (...parts) => resolve(packages, ...parts)
const requireHost = createRequire(path('experimental/tool-terminal/package.json'))
const resolveHost = name => requireHost.resolve('@deepseek-ai/' + name)
const lib = name => import(pathToFileURL(resolveHost(name)))
const direct = dir => import(pathToFileURL(path(dir, 'lib/index.js')))
const parent = realpathSync(tmpdir())
const temp = mkdtempSync(join(parent, 'terminal-dsh-'))
const disk = join(temp, 'team')
mkdirSync(disk)
process.env.DSH_HOME = join(temp, 'dsh')
const team = 'fixture/canvas/work', a = 'alpha/1111111111111111', b = 'beta/2222222222222222'

// Independent host-side check, scoped to this run's unique directory. No command lines or signals.
function detached() {
  const found = []
  for (const pid of readdirSync('/proc').filter(name => /^[0-9]+$/.test(name))) {
    try {
      if (readlinkSync('/proc/' + pid + '/cwd') !== disk) continue
      const name = readFileSync('/proc/' + pid + '/comm', 'utf8').trim()
      if (name === 'python3' || name === 'sleep') found.push(name)
    } catch { /* process already gone, or another user's directory */ }
  }
  return found.sort()
}

async function until(ready, what) {
  const end = Date.now() + 8_000
  while (!await ready()) {
    if (Date.now() >= end) assert.fail('Timed out waiting for ' + what)
    await wait(60)
  }
}

async function exercise(ctx, agent, resumeStream) {
  let replaced = false, checkedDetached = false
  const binding = { agent: agent.id, root: disk, gitBash, python, backend: resolveHost('dsh-terminal-bash'), lifetimeMs: 45_000, memoryMiB: 256 }
  const service = new TerminalService({
    ledger: join(temp, 'ledger.sqlite'), policy: () => ({ on: true, sandboxed: false, trusted: new Set([a, b]), binding }),
    admits: (t, actor) => t === team && [a, b].includes(actor.handle), present: () => true,
    open: dshOpen({
      context: ctx, directory: join(temp, 'jobs'),
      tools: () => ({
        execute(input) {
          const pending = ctx.tools.execute(input)
          if (input.calls[0].name === 'terminal_send') resumeStream()
          return pending
        },
      }),
      registry: () => replaced ? { list: owner => ctx.terminals.list(owner).map(row => ({ ...row, type: 'shell' })) } : ctx.terminals,
      agent: (t, id) => t === team && id === agent.id ? agent : undefined,
    }),
  })
  const call = async (handle, act, args) => {
    const result = await service.request({ handle, publicKey: 'fixture' }, { act, requestId: randomUUID(), ...args })
    assert(result.ok, result.code)
    return result
  }
  try {
    const { address } = await call(a, 'start', { team, folder: '.', next: b })
    // Model a registry reload that reuses the old ID for an ordinary terminal. Never read it.
    replaced = true
    const stale = await service.request({ handle: b, publicKey: 'fixture' }, { act: 'read', address, requestId: randomUUID() })
    replaced = false
    assert(!stale.ok && stale.code === 'unavailable' && !stale.screen)
    const first = { address, epoch: 1, seq: 1, text: '[[ "$HISTFILE" == /dev/null ]] || exit 29; export A2A_TEST_PRIVATE=kept; echo A-$$ > seen' }
    await call(a, 'type', first)
    await call(a, 'type', first)
    // A send receipt or inferred idle is not proof of output. Observe the effects, never resend to poll.
    const seen = () => existsSync(join(disk, 'seen')) ? readFileSync(join(disk, 'seen'), 'utf8').trim() : ''
    await until(() => /^A-\d+$/.test(seen()), 'the first input')
    await call(b, 'take', { address, epoch: 1 })
    await call(b, 'type', { address, epoch: 2, seq: 1, text: 'echo B-$$-$A2A_TEST_PRIVATE >> seen' })
    await until(() => seen().endsWith('-kept'), 'the second input')
    const rows = seen().split(/\r?\n/)
    assert.equal(rows.length, 2)
    assert.equal(rows[1], 'B-' + rows[0].slice(2) + '-kept')
    await until(async () => (await call(b, 'read', { address })).screen.text.includes('A2A_TEST_PRIVATE'), 'the screen')
    // Interrupt a foreground command only. The same shell and exported value must remain.
    await call(b, 'type', { address, epoch: 2, seq: 2, text: 'echo ready > active; sleep 25 && echo late > completed' })
    await until(() => existsSync(join(disk, 'active')), 'foreground start')
    await wait(200)
    const interrupted = await call(b, 'type', { address, epoch: 2, seq: 3, interrupt: true })
    assert.equal(interrupted.outcome, 'interrupted')
    await wait(250)
    await call(b, 'type', { address, epoch: 2, seq: 4, text: 'echo B-$$-$A2A_TEST_PRIVATE > continued' })
    await until(() => existsSync(join(disk, 'continued')) && readFileSync(join(disk, 'continued'), 'utf8').trim() === rows[1], 'the same Bash after Ctrl+C')
    assert(!existsSync(join(disk, 'completed')))
    console.log('Foreground interrupted. The same Bash continued with its original variable.')
    if (process.platform === 'linux' && existsSync('/usr/bin/bwrap') && existsSync('/usr/bin/script') && existsSync('/usr/bin/python3')) {
      // Both escape ordinary foreground job control. Both self-expire even if a broken implementation fails here.
      writeFileSync(join(disk, 'fork.py'), [
        'import os, time', 'if os.fork(): os._exit(0)', 'os.setsid()', 'if os.fork(): os._exit(0)',
        'open("detached", "w").write("ready")', 'time.sleep(30)',
      ].join('\n'))
      await call(b, 'type', { address, epoch: 2, seq: 5,
        text: 'nohup sleep 30 >/dev/null 2>&1 & echo $! > nohup.pid; /usr/bin/python3 -I -S -B fork.py' })
      await until(() => existsSync(join(disk, 'detached')) && existsSync(join(disk, 'nohup.pid')), 'the detached children')
      assert.deepEqual(detached(), ['python3', 'sleep'])
      checkedDetached = true
    }
    assert.equal((await call(b, 'stop', { address })).reason, 'closed')
    assert.equal(ctx.terminals.list(agent).length, 0)
    if (checkedDetached) {
      assert.deepEqual(detached(), [])
      console.log('Linux PID namespace: nohup and double fork + setsid observed before stop, zero survivors.')
    }
    const { entries } = await call(a, 'ledger', { address })
    assert.equal(entries.filter(e => e.act === 'type' && e.seq === 1).length, 2)
    assert(!readFileSync(join(temp, 'ledger.sqlite')).includes('A2A_TEST_PRIVATE'))
  } finally { await service.dispose() }
}

async function run(active) {
  const { Context } = await lib('cordis')
  const { LlmAdapter, createUserMessage } = await direct('llm/llm')
  const ctx = new Context()
  const plug = async (plugin, config) => {
    const fork = await ctx.plugin(plugin, config)
    if (fork.error) throw fork.error
  }
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), requests = []
  const resume = Promise.withResolvers(), streamed = Promise.withResolvers()
  let agent
  class OfflineModel extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model } }
    async *stream({ messages }) {
      requests.push(messages.map(m => [m.role, m.content.map(b => b.text ?? b.type)]))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ow' }
      if (requests.length === 1) { started.resolve(); await resume.promise }
      yield { type: 'text-delta', index: 0, text: 'ner' }
      if (requests.length === 1) { streamed.resolve(); await gate.promise }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'owner' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  try {
    await plug((await direct('llm/llm')).default)
    for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools']) await plug((await lib(name)).default)
    await plug(await direct('core/tool-executor-native'))
    await plug((await lib('dsh-agent')).default)
    ctx.provide('workingDirectory', { defaultDirectory: disk, get: () => disk, ensure: async () => disk })
    await plug((await lib('dsh-terminal')).default)
    // Only this fresh in-process fixture gets this policy. Never connect to an existing DSH host.
    await plug((await lib('dsh-sandbox-policy')).default, { mode: 'danger-full-access', workspaceRoot: disk })
    await plug((await lib('dsh-subprocess-local')).default)
    await plug(await direct('experimental/tool-terminal'), { enableRunInBackground: false })
    await plug((await direct('core/agent-loop')).default, { agents: [] })
    ctx.llm.registerAdapter(['fixture'], new OfflineModel())
    agent = await ctx.agentLoop.create('test-owner', { provider: 'fixture', model: 'fixture' }, { cwd: disk })
    const talk = text => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const events = () => agent.session.snapshotEvents()
    talk('explicit first turn')
    await started.promise
    const before = JSON.stringify(events())
    if (active) await exercise(ctx, agent, resume.resolve)
    else resume.resolve()
    await streamed.promise
    assert.equal(agent.status, 'running')
    assert.equal(JSON.stringify(events()), before)
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0)
    assert.equal(requests.length, 1)
    gate.resolve()
    await agent.whenIdle()
    talk('explicit next turn')
    await agent.whenIdle()
    assert.equal(requests.length, 2)
    assert(!JSON.stringify(requests).includes('A2A_TEST_PRIVATE'))
    return { types: events().map(e => e.type), requests }
  } finally {
    resume.resolve()
    gate.resolve()
    if (agent) await agent.whenIdle()
    await ctx.fiber.dispose()
  }
}

const watchdog = setTimeout(() => { console.error('DSH test timed out'); process.exit(1) }, 180_000)
try {
  const baseline = await run(false)
  const exercised = await run(true)
  assert.deepEqual(exercised, baseline)
  console.log('Shared terminal handoff passed. Identical event sequence and model inputs, two explicit turns, zero injected messages.')
} finally {
  clearTimeout(watchdog)
  if (dirname(realpathSync(temp)) === parent && realpathSync(temp) === temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
