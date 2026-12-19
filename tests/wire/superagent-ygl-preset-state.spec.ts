// @vitest-environment node
/**
 * wm#474 wire acceptance test: `GET /__dsh_a2a/state` exposes read-only `superagentYgl`
 * reporting host preset ygl mode (local stdio vs market Streamable HTTP), active mounts,
 * live router preset/tools, and per-team marketYgl pilot state via booleans and fixed
 * status/error enums without leaking URLs, tokens, or raw upstream error text, and
 * respects controlRoute authentication and trusted-local boundaries.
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
import { trackMarketYglMount, type SuperagentYglStateView } from '../../src/superagent/host/ygl-preset-state.ts'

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

async function seedTeam(home: string, opts: { pilotUrl?: string } = {}): Promise<void> {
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
      ...(opts.pilotUrl !== undefined ? {
        mcp: [{
          name: 'market-ygl',
          url: opts.pilotUrl,
          marketYgl: { prefix: 'ygl', scope: 'bench:ops' },
        }],
        extraTools: { router: ['team__market-ygl__ygl__read'] },
      } : {}),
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

async function mount(opts: { superagent: boolean; apiKey?: string; pilotUrl?: string }): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = new FakeAgents(ctx)
  const presets = new FakeAgentPresets(ctx)
  const home = mkdtempSync(join(tmpdir(), 'a2a-wm474-ygl-state-'))
  await seedTeam(home, { ...(opts.pilotUrl !== undefined ? { pilotUrl: opts.pilotUrl } : {}) })
  apply(ctx, {
    apiKey: opts.apiKey ?? '',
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
const mountHandles: Array<{ dispose(): void }> = []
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
  while (mountHandles.length > 0) mountHandles.pop()?.dispose()
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
  for (const key of ENV_KEYS) {
    if (key in savedEnv) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
      delete savedEnv[key]
    }
  }
})

const readStateRaw = async (
  port: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; raw: string; json: Record<string, unknown> & { superagentYgl?: SuperagentYglStateView } }> => {
  const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`, { headers })
  const raw = await res.text()
  return { status: res.status, raw, json: JSON.parse(raw) as Record<string, unknown> & { superagentYgl?: SuperagentYglStateView } }
}

describe('wm#474: GET /__dsh_a2a/state superagentYgl read-only inspection', () => {
  it('omits superagentYgl when superagent is disabled', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: undefined, [YGL_MCP_PREFIX_ENV]: undefined, [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: false })
    mounted.push(m.dispose)
    const { status, json } = await readStateRaw(m.port)
    expect(status).toBe(200)
    expect(json.superagentYgl).toBeUndefined()
  })

  it('reports local stdio mode and live router preset/tools in default env', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: undefined, [YGL_MCP_PREFIX_ENV]: undefined, [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: true })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__read', 'mcp__ygl__trees', 'mcp__ygl__write'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    const { status, json } = await readStateRaw(m.port)
    expect(status).toBe(200)
    expect(json.superagentYgl).toEqual({
      hostPreset: {
        mode: 'local',
        transport: 'stdio',
        urlConfigured: false,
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

  it('reports market mode, active mounts, and failing team pilot via enums/booleans without leaking URLs, tokens, or raw upstream errors', async () => {
    const secretToken = 'SYNTHETIC_WIRE_YGL_TOKEN_474'
    const hostHost = 'wire-host-secret.internal'
    const hostPort = '9820'
    const hostPath = 'wire-host-path-secret'
    const mountHost = 'wire-mount-secret.internal'
    const mountPort = '9821'
    const mountPath = 'wire-mount-path-secret'
    const pilotHost = 'wire-pilot-secret.internal'
    const pilotPort = '9822'
    const pilotPath = 'wire-pilot-path-secret'
    setYglEnv({
      [YGL_MCP_URL_ENV]: `https://${hostHost}:${hostPort}/${hostPath}/mcp`,
      [YGL_MCP_PREFIX_ENV]: 'ygl',
      [YGL_MCP_TOKEN_ENV]: secretToken,
    })
    const handle = trackMarketYglMount({
      url: `https://${mountHost}:${mountPort}/${mountPath}/mcp`,
      upstreamPrefix: 'ygl',
      tokenConfigured: true,
    })
    handle.registerTool('mcp__ygl__trees')
    handle.registerTool('mcp__ygl__read')
    mountHandles.push(handle)

    const m = await mount({
      superagent: true,
      pilotUrl: `https://${pilotHost}:${pilotPort}/${pilotPath}/mcp`,
    })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__trees', 'mcp__ygl__read'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    const { status, raw, json } = await readStateRaw(m.port)
    expect(status).toBe(200)
    expect(json.superagentYgl).toEqual({
      hostPreset: {
        mode: 'market',
        transport: 'streamable-http',
        urlConfigured: true,
        urlStatus: 'valid',
        upstreamPrefix: 'ygl',
        prefixValid: true,
        tokenConfigured: true,
        activeMarketMounts: [{
          urlStatus: 'valid',
          upstreamPrefix: 'ygl',
          tokenConfigured: true,
          registeredTools: ['mcp__ygl__read', 'mcp__ygl__trees'],
        }],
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
          grantedMarketYglTools: ['team__market-ygl__ygl__read'],
        },
        teamMarketYglPilot: {
          server: 'market-ygl',
          urlStatus: 'valid',
          prefix: 'ygl',
          scope: 'bench:ops',
          state: 'unavailable',
          offered: 0,
          problemCode: 'catalog-unavailable',
        },
      }],
    })
    // Assert zero URL/host/port/path/token/free-text leakage anywhere in the superagentYgl projection or full response.
    const serializedField = JSON.stringify(json.superagentYgl)
    for (const forbidden of [
      secretToken,
      hostHost, hostPath,
      mountHost, mountPath,
      pilotHost, pilotPath,
      'https://',
    ]) {
      expect(serializedField).not.toContain(forbidden)
      expect(raw).not.toContain(forbidden)
    }
    // #1481: full state includes millisecond timestamps. Check each port as a
    // complete digit sequence so a timestamp ending in that port is harmless.
    for (const port of [hostPort, mountPort, pilotPort]) {
      const portValue = new RegExp(`(?<!\\d)${port}(?!\\d)`)
      expect(serializedField).not.toMatch(portValue)
      expect(raw).not.toMatch(portValue)
      expect(JSON.stringify({ at: Number(`179763484${port}`) })).not.toMatch(portValue)
      expect(JSON.stringify({ port: Number(port) })).toMatch(portValue)
      expect(JSON.stringify({ url: `https://example.invalid:${port}/mcp` })).toMatch(portValue)
    }
    expect(json.superagentYgl?.teams[0]?.teamMarketYglPilot).not.toHaveProperty('problem')
    expect(json.superagentYgl?.teams[0]?.teamMarketYglPilot).not.toHaveProperty('url')
  })

  it('enforces controlRoute authentication when apiKey is configured (denies missing/wrong/cross-site, allows valid key)', async () => {
    const controlKey = 'wire-control-api-key-474'
    setYglEnv({
      [YGL_MCP_URL_ENV]: 'https://auth-secret-host.internal:9820/secret-path/mcp',
      [YGL_MCP_PREFIX_ENV]: 'ygl',
      [YGL_MCP_TOKEN_ENV]: 'SYNTHETIC_AUTH_YGL_TOKEN_474',
    })
    const m = await mount({ superagent: true, apiKey: controlKey })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__read'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    // 1. Missing X-API-Key is refused with 401 and never exposes superagentYgl.
    const unauth = await readStateRaw(m.port)
    expect(unauth.status).toBe(401)
    expect(unauth.json.code).toBe('unauthorized')
    expect(unauth.json.superagentYgl).toBeUndefined()
    expect(unauth.raw).not.toContain('superagentYgl')

    // 2. Wrong X-API-Key is refused with 401 and never exposes superagentYgl.
    const wrongKey = await readStateRaw(m.port, { 'X-API-Key': 'wrong-key' })
    expect(wrongKey.status).toBe(401)
    expect(wrongKey.json.code).toBe('unauthorized')
    expect(wrongKey.json.superagentYgl).toBeUndefined()
    expect(wrongKey.raw).not.toContain('superagentYgl')

    // 3. Cross-site request without API key is refused with 403 untrusted-origin and never exposes superagentYgl.
    const crossSite = await readStateRaw(m.port, { 'Sec-Fetch-Site': 'cross-site' })
    expect(crossSite.status).toBe(403)
    expect(crossSite.json.code).toBe('untrusted-origin')
    expect(crossSite.json.superagentYgl).toBeUndefined()
    expect(crossSite.raw).not.toContain('superagentYgl')

    // 4. Valid X-API-Key reads superagentYgl (still without leaking URL or token).
    const allowed = await readStateRaw(m.port, { 'X-API-Key': controlKey })
    expect(allowed.status).toBe(200)
    expect(allowed.json.superagentYgl?.hostPreset).toMatchObject({
      mode: 'market',
      urlConfigured: true,
      urlStatus: 'valid',
      upstreamPrefix: 'ygl',
      tokenConfigured: true,
    })
    expect(allowed.json.superagentYgl?.teams[0]?.router.effectiveYglMode).toBe('market')
    expect(allowed.raw).not.toContain('auth-secret-host.internal')
    expect(allowed.raw).not.toContain('SYNTHETIC_AUTH_YGL_TOKEN_474')
  })

  it('enforces trusted local keyless boundaries when apiKey is empty (allows direct loopback, refuses forwarded and cross-site)', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: undefined, [YGL_MCP_PREFIX_ENV]: undefined, [YGL_MCP_TOKEN_ENV]: undefined })
    const m = await mount({ superagent: true, apiKey: '' })
    mounted.push(m.dispose)
    const router = makeRoleAgent(ROUTER_ID, ROUTER_PRESET, ['mcp__ygl__read'], m.presets)
    m.agents.agents.push(router)
    m.ctx.emit('agent/created', { agent: router })

    // Direct loopback without forwarding or cross-site headers is trusted and reads superagentYgl.
    const localOk = await readStateRaw(m.port)
    expect(localOk.status).toBe(200)
    expect(localOk.json.superagentYgl?.hostPreset.mode).toBe('local')

    // Forwarded request over loopback loses keyless trust and cannot read superagentYgl.
    const forwarded = await readStateRaw(m.port, { 'X-Forwarded-For': '203.0.113.10' })
    expect(forwarded.status).toBe(403)
    expect(forwarded.json.code).toBe('untrusted-origin')
    expect(forwarded.json.superagentYgl).toBeUndefined()
    expect(forwarded.raw).not.toContain('superagentYgl')

    // Cross-site request over loopback is refused and cannot read superagentYgl.
    const crossSite = await readStateRaw(m.port, { 'Sec-Fetch-Site': 'cross-site' })
    expect(crossSite.status).toBe(403)
    expect(crossSite.json.code).toBe('untrusted-origin')
    expect(crossSite.json.superagentYgl).toBeUndefined()
    expect(crossSite.raw).not.toContain('superagentYgl')
  })

  it('survives a live router context whose tools service getter throws (never breaks GET /__dsh_a2a/state)', async () => {
    setYglEnv({ [YGL_MCP_URL_ENV]: 'https://throwing-ctx.internal:9820/mcp', [YGL_MCP_PREFIX_ENV]: 'ygl', [YGL_MCP_TOKEN_ENV]: undefined })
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

    const { status, raw, json } = await readStateRaw(m.port)
    expect(status).toBe(200)
    expect(raw).not.toContain('throwing-ctx.internal')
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
