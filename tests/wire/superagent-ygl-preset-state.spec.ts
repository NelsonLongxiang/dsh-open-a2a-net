// @vitest-environment node
/**
 * wm#474 wire acceptance test: `GET /__dsh_a2a/state` exposes read-only `superagentYgl`
 * reporting host preset ygl mode (local stdio vs market Streamable HTTP), live router
 * preset/tools, and per-team marketYgl pilot state without ever leaking bearer tokens.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>(),
  ensureTeamYglHome: async () => 'present',
  ensureTeamYglProject: async () => 'present',
  startWhenYglKnown: () => () => {},
}))
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CanvasStore } from '../../src/canvas-store.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
import { apply, type Config } from '../../src/index.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV, YGL_MCP_URL_ENV } from '../../src/superagent/host/ygl-home.ts'
import type { SuperagentYglStateView } from '../../src/superagent/host/ygl-preset-state.ts'

const DSH_SCOPE = Symbol('dsh.scope')

class FakeAgents extends Service {
  readonly agents: Agent[] = []
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.agents] }
  get(id: Agent['id']): Agent | undefined { return this.agents.find(a => a.id === id) }
}

class FakeAgentPresets extends Service {
  readonly presets = new WeakMap<object, readonly { id: string }[]>()
  constructor(ctx: Context) { super(ctx, 'agentPresets') }
  inspectCompositions(agentCtx: unknown): readonly { id: string }[] {
    return agentCtx !== null && typeof agentCtx === 'object' ? (this.presets.get(agentCtx) ?? []) : []
  }
}

const ROUTER_ID = 'session-47400001-router'
const MEMBER_ID = 'session-47400002-member'

function makeRoleAgent(id: string, presetId: string, toolNames: readonly string[], presets: FakeAgentPresets): Agent {
  const scope = {}
  const toolSet = new Set(toolNames)
  const agentCtx: Record<PropertyKey, unknown> = {
    [DSH_SCOPE]: scope,
    tools: {
      get: (name: string, queryScope?: object) => (queryScope === scope && toolSet.has(name) ? { name } : undefined),
      schemas: () => [...toolSet].map(name => ({ name })),
      restrict: () => () => {},
    },
  }
  presets.presets.set(agentCtx, [{ id: presetId }])
  return {
    id: SessionId(id),
    status: 'idle',
    ctx: agentCtx,
    session: { snapshotEvents: () => [], events: [] },
    inbox: { nextTurn: [], nextStep: [], remove: () => false, append: () => {} },
    followup: vi.fn(),
    steer: vi.fn(),
  } as unknown as Agent
}

async function seedTeam(home: string): Promise<void> {
  const joined = new JoinedSessions(join(home, 'a2a', 'joined.json'))
  joined.add(ROUTER_ID)
  joined.add(MEMBER_ID)
  const canvas = new CanvasStore(join(home, 'a2a', 'canvas.json'))
  expect(canvas.create('ops')).toBe('ops')
  canvas.addMember('ops', ROUTER_ID)
  canvas.addMember('ops', MEMBER_ID)
  const host = new SuperagentHost({
    home: join(home, 'a2a'),
    canvasTeam: name => (name === 'ops' ? { local: [ROUTER_ID, MEMBER_ID], remote: [] } : undefined),
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true,
    interval: () => () => {},
  })
  expect(host.saveSettings(
    {
      canvas: 'ops',
      router: ROUTER_ID,
      acceptMode: 'auto',
      sources: { workbench: true, a2a: false },
    },
    () => true,
    id => (id === ROUTER_ID ? ROUTER_PRESET : 'superagent-member'),
  )).toMatchObject({ ok: true })
  await host.stop()
}

interface Mounted {
  ctx: Context
  agents: FakeAgents
  presets: FakeAgentPresets
  port: number
  dispose: () => Promise<void>
}

async function mount(opts: { superagent: boolean }): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = new FakeAgents(ctx)
  const presets = new FakeAgentPresets(ctx)
  const home = mkdtempSync(join(tmpdir(), 'a2a-wm474-ygl-state-'))
  await seedTeam(home)
  apply(ctx, {
    apiKey: '',
    originClaimWindow: true,
    session: 'wm474-wire',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'wm474 node',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    wakeReconcile: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    dshHome: home,
    cardTtlMs: 172_800_000,
    superagent: opts.superagent,
  } satisfies Config)
  return { ctx, agents, presets, port: (ctx as unknown as { webServer: WebServer }).webServer.port, dispose: async () => { await ctx.fiber.dispose() } }
}

const mounted: Array<() => Promise<void>> = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [YGL_MCP_URL_ENV, YGL_MCP_PREFIX_ENV, YGL_MCP_TOKEN_ENV] as const

function setYglEnv(next: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>): void {
  for (const key of ENV_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key]
    if (next[key] === undefined) delete process.env[key]
    else process.env[key] = next[key]
  }
}

afterEach(async () => {
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
  for (const key of ENV_KEYS) {
    if (key in savedEnv) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
      delete savedEnv[key]
    }
  }
})

const readStateRaw = async (port: number): Promise<{ raw: string; json: { superagentYgl?: SuperagentYglStateView } }> => {
  const raw = await (await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).text()
  return { raw, json: JSON.parse(raw) as { superagentYgl?: SuperagentYglStateView } }
}

describe('wm#474: GET /__dsh_a2a/state superagentYgl read-only inspection', () => {
  it('omits superagentYgl when superagent is disabled', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: undefined, [YGL_MCP_PREFIX_ENV]: undefined, [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: false })
    mounted.push(m.dispose)
    const { json } = await readStateRaw(m.port)
    expect(json.superagentYgl).toBeUndefined()
  })

  it('reports local stdio mode and live router preset/tools in default env', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: undefined, [YGL_MCP_PREFIX_ENV]: undefined, [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: true })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    const { json } = await readStateRaw(m.port)
    expect(json.superagentYgl).toEqual({
      hostPreset: {
        mode: 'local',
        transport: 'stdio',
        homeConfigured: (process.env.SUPERAGENT_YGL_HOME ?? '').trim() !== '',
        activeMarketMounts: [],
      },
      teams: [{
        teamId: 'primary',
        canvas: 'ops',
        router: {
          sessionId: ROUTER_ID,
          loaded: true,
          preset: ROUTER_PRESET,
          effectiveYglMode: 'local',
          registeredYglTools: ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write'],
          allowedYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
          grantedMarketYglTools: [],
        },
        teamMarketYglPilot: null,
      }],
    })
  })

  it('reports market streamable-http mode and live router read-only surface without leaking SUPERAGENT_YGL_MCP_TOKEN', async () => {
    const secretToken = 'SYNTHETIC_WIRE_YGL_TOKEN_474'
    setYglEnv({
      [YGL_MCP_URL_ENV]: 'https://market.example/mcp',
      [YGL_MCP_PREFIX_ENV]: 'ygl',
      [YGL_MCP_TOKEN_ENV]: secretToken,
    })
    const m = await mount({ superagent: true })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__trees', 'mcp__ygl__read'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    const { raw, json } = await readStateRaw(m.port)
    expect(raw).not.toContain(secretToken)
    expect(json.superagentYgl).toEqual({
      hostPreset: {
        mode: 'market',
        transport: 'streamable-http',
        url: 'https://market.example/mcp',
        urlValid: true,
        upstreamPrefix: 'ygl',
        prefixValid: true,
        tokenConfigured: true,
        activeMarketMounts: [],
      },
      teams: [{
        teamId: 'primary',
        canvas: 'ops',
        router: {
          sessionId: ROUTER_ID,
          loaded: true,
          preset: ROUTER_PRESET,
          effectiveYglMode: 'market',
          registeredYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
          allowedYglTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
          grantedMarketYglTools: [],
        },
        teamMarketYglPilot: null,
      }],
    })
  })

  it('survives a live router context whose tools service getter throws (never breaks GET /__dsh_a2a/state)', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: 'https://market.example/mcp', [YGL_MCP_PREFIX_ENV]: 'ygl', [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: true })
    mounted.push(m.dispose)
    const throwingCtx: Record<PropertyKey, unknown> = { [DSH_SCOPE]: {} }
    Object.defineProperty(throwingCtx, 'tools', {
      get() { throw new Error('service tools not injected') },
    })
    m.presets.presets.set(throwingCtx, [{ id: ROUTER_PRESET }])
    const router = {
      id: SessionId(ROUTER_ID),
      status: 'idle',
      ctx: throwingCtx,
      session: { snapshotEvents: () => [], events: [] },
      inbox: { nextTurn: [], nextStep: [], remove: () => false, append: () => {} },
      followup: vi.fn(),
      steer: vi.fn(),
    } as unknown as Agent
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    const { json } = await readStateRaw(m.port)
    expect(json.superagentYgl?.teams[0]?.router).toEqual({
      sessionId: ROUTER_ID,
      loaded: true,
      preset: ROUTER_PRESET,
      effectiveYglMode: 'market',
      registeredYglTools: [],
      allowedYglTools: [],
      grantedMarketYglTools: [],
    })
  })
})
