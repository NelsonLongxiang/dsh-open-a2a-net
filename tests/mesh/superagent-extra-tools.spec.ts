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
import { createScope } from '@deepseek-ai/dsh-scope'
import { scopeKeyOf } from '../../src/superagent/host/role-tools.ts'
import { apply, type Config } from '../../src/index.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, ToolsOf030 } from './harness.ts'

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
  it.each([['up to DSH 0.2.2', ToolRuntime], ['of DSH 0.3.0, the host and both sessions in code mode (#1450)', ToolsOf030]] as const)('resolves extraTools against the registrations at settings write, state read, and health check: the registry %s', async (_, Tools) => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-mesh-920-'))
    dirs.push(home)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(ManyAgents)
    await ctx.plugin(MockGuiConnection)

    const tools = ctx.get('tools') as ToolRuntime
    for (const name of ['mcp__json-workbench-market__dataset_list', 'mcp__ygl__read']) tools.register(defineTool({
      name,
      description: 'list datasets',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: async () => ({ ok: true }),
    }))

    if (Tools === ToolsOf030) (tools as ToolsOf030).inCodeMode.add(undefined)

    const R_ID = 'session-a0000000aaaa1111'
    const M_ID = 'session-b1111111bbbb2222'
    const agents = ctx.get('agents') as unknown as ManyAgents
    const scopes: Array<ReturnType<typeof createScope>> = []
    // As on a real host: the preset registry names each session's preset, and each session folds its request headers, which
    // count from its lifecycle's first offset (#1529).
    const told: string[] = [], presetOfCtx = new Map<unknown, string>(), headers = new Map<string, unknown>(), logs = new Map<string, unknown[]>()
    ctx.provide('agentPresets' as never, { inspectCompositions: (scoped: unknown) => { const id = presetOfCtx.get(scoped); return id === undefined ? [] : [{ id }] } } as never)
    await ctx.plugin({ inject: ['tools'], apply(scopedHost: Context) {
      for (const [id, name] of [[R_ID, 'router'], [M_ID, 'member']] as const) {
        const events: unknown[] = []
        logs.set(id, events)
        const agent = { id: SessionId(id), session: { id: SessionId(id), events, firstLifecycleSeq: 0, title: name, requestHeader: () => headers.get(id) }, steer() {}, followup(message: unknown) { told.push(JSON.stringify(message)) } } as unknown as Agent & { ctx: Context }
        const scope = createScope(scopedHost, agent)
        scopes.push(scope)
        agent.ctx = scope.ctx
        presetOfCtx.set(scope.ctx, name === 'router' ? 'superagent-router' : 'superagent-member')
        expect(scopeKeyOf(agent.ctx)).toBe(agent)
        expect(typeof agent.ctx.tools?.schemas).toBe(Tools === ToolRuntime ? 'function' : 'undefined')
        if (Tools === ToolsOf030) (tools as ToolsOf030).inCodeMode.add(agent)
        agents.map.set(id, agent)
      }
    } })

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
          reason: 'mcp-server-unregistered',
          server: 'workbench-market',
          suggestions: ['mcp__json-workbench-market__dataset_list'],
        })],
      })

      const st1 = await (await globalThis.fetch(`${base}/__dsh_a2a/superagent`)).json() as { memberTools: Array<{ session: string; effective: string[]; unresolved: Array<{ name: string; reason: string; suggestions?: string[] }> }>; health: Array<{ code: string; title?: string; reason?: string }> }
      expect(st1.memberTools.find(m => m.session === M_ID)).toMatchObject({
        effective: [],
        unresolved: [expect.objectContaining({
          name: 'mcp__workbench-market__dataset_list',
          reason: 'mcp-server-unregistered',
          suggestions: ['mcp__json-workbench-market__dataset_list'],
        })],
      })
      expect(st1.health.find(p => p.code === 'extra-tool-unresolved')).toMatchObject({
        title: 'workbench-market',
        reason: 'mcp-server-unregistered',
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

      // A known registration can still be absent from the member's real scoped runtime.
      const member = agents.get(SessionId(M_ID)) as Agent & { ctx: Context }
      const lift = member.ctx.tools.restrict({ deny: ['mcp__json-workbench-market__dataset_list'] })
      try {
        const scoped = await post('/__dsh_a2a/superagent', { action: 'settings', settings: { extraTools: { member: ['mcp__json-workbench-market__dataset_list'] } } })
        expect(scoped).toMatchObject({ ok: true, unresolved: expect.arrayContaining([expect.objectContaining({ reason: 'not-in-session-scope' })]) })
        const state = await (await globalThis.fetch(base + '/__dsh_a2a/superagent')).json() as Record<string, any>
        expect(state.memberTools.find((r: any) => r.session === M_ID)).toMatchObject({ effective: [], unresolved: [expect.objectContaining({ reason: 'not-in-session-scope' })] })
        expect(state.health).toContainEqual(expect.objectContaining({ code: 'extra-tool-unresolved', reason: 'not-in-session-scope' }))
      } finally { lift() }
      expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { extraTools: { member: ['mcp__json-workbench-market__dataset_list'] } } })).toMatchObject({ ok: true, unresolved: [] })

      // The router's list is its own tools, and its card names the team's memory because it can search there.
      const router = agents.get(SessionId(R_ID))
      expect(ToolRuntime.prototype.schemas.call(tools, router).map(t => t.name).filter(name => name.startsWith('mcp__'))).toEqual(['mcp__ygl__read'])
      const asked = await post('/__dsh_a2a/superagent', { action: 'request', text: 'a request for the router' })
      await vi.waitFor(() => expect(told.find(text => text.includes(asked.triggerId))).toContain("team memory: this team's ygl-trees project is"))

      if (Tools === ToolsOf030) return
      // #1529: the real (old) tools have `presentAs`, so the host-wide row stays quiet (members there get the tools row's own
      // mode); tools with no code-mode API at all raise it, read from the host's tools at each look.
      const healthNow = async () => ((await (await globalThis.fetch(base + '/__dsh_a2a/superagent')).json()) as { health: Array<{ code: string; reason?: string }> }).health
      expect((await healthNow()).filter(p => p.code === 'member-code-mode-off')).toEqual([])
      Object.defineProperty(tools, 'presentAs', { value: undefined, configurable: true })
      try {
        expect(await healthNow()).toContainEqual(expect.objectContaining({ code: 'member-code-mode-off', reason: 'no-scoped-api' }))
      } finally { delete (tools as unknown as { presentAs?: unknown }).presentAs }
      expect((await healthNow()).filter(p => p.code === 'member-code-mode-off')).toEqual([])

      // A member whose latest request had bash and no run_code shows by itself: on these old tools with their own reason, on
      // tools with a seam as native-tools. The router is not checked as a seat.
      const request = (id: string, ...names: string[]) => {
        const header = { config: {}, tools: names.map(name => ({ name })) }
        headers.set(id, header)
        logs.get(id)!.push({ type: 'request/header', header, reason: 'initial' })
      }
      request(R_ID, 'bash')
      request(M_ID, 'bash', 'read')
      expect((await healthNow()).filter(p => p.code === 'member-code-mode-off')).toEqual([expect.objectContaining({ reason: 'tools-row-mode', count: 1, detail: 'host-sess-b1111111 (b1111111) (bash)' })])
      Object.defineProperty(tools, 'setExecutor', { value: () => undefined, configurable: true })
      try {
        expect((await healthNow()).filter(p => p.code === 'member-code-mode-off')).toEqual([expect.objectContaining({ session: M_ID, reason: 'native-tools', detail: 'bash, no run_code' })])
      } finally { delete (tools as unknown as { setExecutor?: unknown }).setExecutor }
      request(M_ID, 'run_code')
      expect((await healthNow()).filter(p => p.code === 'member-code-mode-off')).toEqual([])
    } finally {
      for (const scope of scopes) await scope.dispose()
      await ctx.fiber.dispose()
    }
  })
})
