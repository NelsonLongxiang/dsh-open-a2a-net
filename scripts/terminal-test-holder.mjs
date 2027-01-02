/** Build an offline DSH owner for the terminal verification scripts. The caller provides its own fresh directory. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

/** Drive the actual signed stdio client. Only the crash exercise kills it. */
export function mcpClient(cli, env) {
  const child = spawn(process.execPath, [cli, 'terminal', 'mcp'], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const rpc = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    const reply = JSON.parse((await lines.next()).value)
    assert.equal(reply.id, id)
    return reply.result
  }
  return {
    async start() {
      await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    },
    async call(name, args = {}) { return (await rpc('tools/call', { name, arguments: args })).structuredContent },
    async end(crash = false) {
      if (crash) assert(child.kill('SIGKILL'))
      else child.stdin.end()
      const [status] = await done
      if (!crash) assert.equal(status, 0)
    },
  }
}

export function terminalFixture(packages) {
  const path = (...parts) => resolve(packages, ...parts)
  const requireHost = createRequire(path('experimental/tool-terminal/package.json'))
  const resolveHost = name => requireHost.resolve('@deepseek-ai/' + name)
  const lib = name => import(pathToFileURL(resolveHost(name)))
  const direct = dir => import(pathToFileURL(path(dir, 'lib/index.js')))
  return { resolveHost, direct, run }

  async function run(disk, exercise, setup) {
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
      // Use the built entry points. A checkout's source version can be newer than its installed host.
      const split = existsSync(path('core/tool-registry-native/lib/index.js'))
      const sessions = split ? ['dsh-session-data-persisted', 'dsh-session-store'] : ['dsh-session']
      for (const name of [...sessions, 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools']) await plug((await lib(name)).default)
      await plug(await direct(split ? 'core/tool-registry-native' : 'core/tool-executor-native'))
      await plug((await lib('dsh-agent')).default)
      ctx.provide('workingDirectory', { defaultDirectory: disk, get: () => disk, ensure: async () => disk })
      await plug((await lib('dsh-terminal')).default)
      // Only this fresh in-process fixture gets this policy. Never connect to an existing DSH host.
      await plug((await lib('dsh-sandbox-policy')).default, { mode: 'danger-full-access', workspaceRoot: disk })
      await plug((await lib('dsh-subprocess-local')).default)
      await plug(await direct('experimental/tool-terminal'), { enableRunInBackground: false })
      await plug((await direct('core/agent-loop')).default, { agents: [] })
      ctx.llm.registerAdapter(['fixture'], new OfflineModel())
      const sessionId = 'test-owner', agentOptions = { provider: 'fixture', model: 'fixture' }, meta = { cwd: disk }
      const loop = ctx.get('agentLoop')
      agent = typeof loop?.create === 'function'
        ? await loop.create(sessionId, agentOptions, meta)
        : (await ctx.agents.create({ sessionId, agentOptions, meta })).agent
      if (setup) await setup(ctx, agent)
      const talk = text => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      const events = () => agent.session.snapshotEvents()
      talk('explicit first turn')
      await started.promise
      const before = JSON.stringify(events())
      if (exercise) await exercise(ctx, agent, resume.resolve)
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
}
