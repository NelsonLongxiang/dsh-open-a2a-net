// @vitest-environment node
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, afterEach } from 'vitest'
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return { ...actual, ensureTeamYglHome: async () => 'present', ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }) }
})
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe('#920 end-to-end wiring through src/index.ts and /__dsh_a2a/superagent', () => {
  it('resolves extraTools against real ToolRuntime registrations at settings write, state read, and health check', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-mesh-920-'))
    dirs.push(home)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(ManyAgents)
    await ctx.plugin(MockGuiConnection)

    const tools = ctx.get('tools') as ToolRuntime
    tools.register(defineTool({
      name: 'mcp__json-workbench-market__dataset_list',
      description: 'list datasets',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: async () => ({ ok: true }),
    }))

    const R_ID = 'session-a0000000aaaa1111'
    const M_ID = 'session-b1111111bbbb2222'
    const agents = ctx.get('agents') as unknown as ManyAgents
    for (const [id, name] of [[R_ID, 'router'], [M_ID, 'member']] as const) {
      agents.map.set(id, { id: SessionId(id), session: { id: SessionId(id), events: [], title: name }, steer() {}, followup() {} } as unknown as Agent)
    }

    apply(ctx, {
      apiKey: '',
      session: 'host-sess',
      team: 'dsh',
      routeTimeoutMs: 5_000,
      flushTimeoutMs: 300_000,
      announce: true,
      cardTtlMs: 172_800_000,
      agentName: 'sa-host-920',
      peers: [],
      delegates: [],
      sessionNodes: true,
      wakeJoinedOnBoot: false,
      dshHome: home,
      superagent: true,
    } as unknown as Config)
    for (const a of agents.roots()) ctx.emit('agent/created', { agent: a })

    const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
    const base = `http://127.0.0.1:${port}`
    const login = mockGuiLogin()
    const post = async (path: string, body: unknown) =>
      await (await globalThis.fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...login }, body: JSON.stringify(body) })).json() as Record<string, any>

    try {
      for (const id of [R_ID, M_ID]) expect(await post('/__dsh_a2a/join', { id })).toMatchObject({ id })
      for (const id of [R_ID, M_ID]) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
      expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).toMatchObject({ ok: true })

      // Write mistyped MCP server prefix: save succeeds, returns unresolved + closest candidate, and raises health.
      const bad = await post('/__dsh_a2a/superagent', {
        action: 'settings',
        settings: { extraTools: { member: ['mcp__workbench-market__dataset_list'] } },
      })
      expect(bad).toMatchObject({
        ok: true,
        settings: { extraTools: { member: ['mcp__workbench-market__dataset_list'] } },
        unresolved: [expect.objectContaining({
          role: 'member',
          name: 'mcp__workbench-market__dataset_list',
          reason: 'mcp-server-missing',
          server: 'workbench-market',
          suggestions: ['mcp__json-workbench-market__dataset_list'],
        })],
      })

      const st1 = await (await globalThis.fetch(`${base}/__dsh_a2a/superagent`)).json() as { memberTools: Array<{ session: string; effective: string[]; unresolved: Array<{ name: string; reason: string; suggestions?: string[] }> }>; health: Array<{ code: string; title?: string; reason?: string }> }
      expect(st1.memberTools.find(m => m.session === M_ID)).toMatchObject({
        effective: [],
        unresolved: [expect.objectContaining({
          name: 'mcp__workbench-market__dataset_list',
          reason: 'mcp-server-missing',
          suggestions: ['mcp__json-workbench-market__dataset_list'],
        })],
      })
      expect(st1.health.find(p => p.code === 'extra-tool-unresolved')).toMatchObject({
        title: 'workbench-market',
        reason: 'mcp-server-missing',
      })

      // Fix to the real registered public name: unresolved clears, effective contains it, health clears.
      const good = await post('/__dsh_a2a/superagent', {
        action: 'settings',
        settings: { extraTools: { member: ['mcp__json-workbench-market__dataset_list'] } },
      })
      expect(good).toMatchObject({ ok: true, unresolved: [] })

      const st2 = await (await globalThis.fetch(`${base}/__dsh_a2a/superagent`)).json() as { memberTools: Array<{ session: string; effective: string[]; unresolved: unknown[] }>; health: Array<{ code: string }> }
      expect(st2.memberTools.find(m => m.session === M_ID)).toMatchObject({
        effective: ['mcp__json-workbench-market__dataset_list'],
        unresolved: [],
      })
      expect(st2.health.filter(p => p.code === 'extra-tool-unresolved')).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
