/** Isolated real-host RSS proof for idle unload. Does not touch a running production host. */
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { releaseIdleRuntime } from '../../src/superagent/host/member-idle-unload.ts'
import { symbols } from '@deepseek-ai/cordis'

const host = resolve(process.argv[2])
const home = resolve(process.argv[3])
const require = createRequire(resolve(host, 'package.json'))
const load = specifier => import(pathToFileURL(require.resolve(specifier)).href)
const [{ Context }, llm, session, { default: SystemPrompt }, { default: Tools }, { default: Registry }, { default: Loop }, { default: Projections }, Native, persistence] = await Promise.all([
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-session-persistence-jsonl',
].map(load))

class Adapter extends llm.LlmAdapter {
  requests = []
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model }) }
  async *stream(options) {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const sample = () => { const m = process.memoryUsage(); return { rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers } }
const id = 'idle-unload-rss'
mkdirSync(join(home, 'sessions'), { recursive: true })
const marker = join(home, 'sessions', id + '.marker')
writeFileSync(marker, 'kept')
const ctx = new Context()
const adapter = new Adapter()
try {
  for (const plugin of [llm.default, session.default, Projections, SystemPrompt, Tools, Native, Registry]) await ctx.plugin(plugin)
  await ctx.plugin(persistence.default ?? persistence, { root: join(home, 'sessions') })
  await ctx.plugin(Loop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  let created = await ctx.agentLoop.create(session.SessionId(id), { provider: 'mock', model: 'mock' })
  let pin = Buffer.alloc(64 * 1024 * 1024, 7)
  created.idlePin = pin
  if (pin[0] !== 7) throw new Error('pin unread')
  await ctx.sessions.flush?.(created.session)
  const before = sample()
  pin = undefined
  created = undefined
  const released = await releaseIdleRuntime(ctx, symbols, id)
  if (!released.ok) throw new Error('release failed: ' + released.reason)
  if (typeof global.gc === 'function') { global.gc(); global.gc() }
  const after = sample()
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== 'kept') throw new Error('persistence marker lost')
  const resumed = await ctx.agents.resume({ resumeSessionId: session.SessionId(id), agentOptions: { provider: 'mock', model: 'mock' } })
  resumed.agent.followup?.({ id: 'again', role: 'user', content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } })
  await resumed.agent.whenIdle()
  const accepted = adapter.requests.length >= 1 || resumed.agent.status === 'idle'
  await resumed.dispose?.()
  console.log(JSON.stringify({ ok: true, rssBefore: before.rss, rssAfter: after.rss, externalBefore: before.external, externalAfter: after.external, arrayBuffersBefore: before.arrayBuffers, arrayBuffersAfter: after.arrayBuffers, gc: typeof global.gc === 'function', accepted, requests: adapter.requests.length }))
} finally {
  await ctx.fiber.dispose()
}
