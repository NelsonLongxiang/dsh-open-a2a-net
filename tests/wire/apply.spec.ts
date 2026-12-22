/**
 * a2a plugin `apply` tests: announce/card lifecycle, decentralized routing
 * and zone naming over real web servers, the session-node join surface and
 * its control-route authorization, and the direct-route dispatch contract —
 * all against a fake agents service. Client wire behavior is covered by
 * client.spec.ts against src/a2a-client.ts seams.
 */
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { totalmem } from 'node:os'
import { getHeapStatistics } from 'node:v8'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { signCard } from '../../src/card.ts'
import { computeDefaultWakeMemoryBudgetMiB } from '../../src/wake-guard.ts'
import { WIRE_ERROR_PAYLOAD_TOO_LARGE } from '../../src/transport-caps.ts'
import { apply, CARD_TTL_MAX_MS, CARD_TTL_MIN_MS, TIMER_MAX_DELAY_MS, Config as ConfigSchema, type A2aSchedule, type Config } from '../../src/index.ts'
import { envelopeFor } from './envelope.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { NodeStore } from '../../src/node-store.ts'
import { TicketDirRetirer } from '../../src/superagent/host/ticket-dir-retire.ts'
import { MockGuiConnection, mockGuiLogin, mockSignInOf030 } from '../mesh/harness.ts'
import { browserOwnerProof } from '../../src/superagent/host/owner-proof.ts'

/** Fake agents registry: one recoverable root agent or none. */
class FakeAgentsService extends Service {
  agent: Agent | undefined

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  requireInitiator(): Agent {
    throw new Error('no initiator in this fiber')
  }

  roots(): Agent[] {
    return this.agent === undefined ? [] : [this.agent]
  }

  get(id: Agent['id']): Agent | undefined {
    return this.agent !== undefined && this.agent.id === id ? this.agent : undefined
  }
}

/** Fake loader service: tree settlement the test resolves or rejects by hand. */
class FakeLoaderService extends Service {
  private readonly resolvers: Array<() => void> = []
  private readonly rejecters: Array<(reason?: unknown) => void> = []

  constructor(ctx: Context) {
    super(ctx, 'loader')
  }

  await(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.resolvers.push(resolve)
      this.rejecters.push(reject)
    })
  }

  /** Settle the tree successfully: every awaited promise resolves. */
  settle(): void {
    for (const resolve of this.resolvers.splice(0)) resolve()
  }

  /** Fail the tree: every awaited promise rejects. */
  fail(): void {
    for (const reject of this.rejecters.splice(0)) reject(new Error('tree failed'))
  }
}

/** A minimal live agent: id, event log, steer recorder. */
function makeAgent(): Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } } {
  return {
    id: SessionId('agent-1'),
    session: { events: [] },
    followup(message: unknown): void { this.steer(message) },
    steer: vi.fn(),
  } as unknown as Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } }
}

/** A main-session agent whose steer answers with an assistant message and idle. */
function replyingAgent(ctx: Context): ReturnType<typeof makeAgent> {
  const agent = makeAgent()
  agent.steer = vi.fn((payload: { content?: Array<{ type: string; text?: string }> }) => {
    // #306: a real session logs the steered user message before answering it — the attributed sync waiter reads that turn window.
    ;(agent.session.events as unknown[]).push({ type: 'user/message', data: { content: payload?.content ?? [] } })
    ;(agent.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'peer node replied' }] } } })
    ctx.emit('agent/status', { agent, status: 'idle' })
  })
  return agent
}

/** One outbound-only config row with per-test overrides. */
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '',
    originClaimWindow: true, // #64: fixture posts unsigned deliveries (production default is closed)
    session: 'sess-1',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'test node',
    peers: [],
    delegates: [],
    peerAllowlist: [],
    referralLearning: true,
    sessionNodes: false,
    wakeJoinedOnBoot: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    cardTtlMs: 172_800_000,
    ...overrides,
    // Apply last so an explicit undefined cannot erase the owned default.
    // A deliberate empty string still reaches the dedicated resolver case.
    dshHome: overrides.dshHome ?? tmpHome(),
  }
}

/** Per-test DSH home so announce keygen never touches the developer's home. */
function tmpHome(): string {
  const parent = join(process.cwd(), 'tmp')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, 'dsh-a2a-key-'))
}

function runContext(): ToolRunContext {
  return { signal: new AbortController().signal } as unknown as ToolRunContext
}

/**
 * Node B: real web server + real direct endpoint; its fake agent answers
 * by pushing an assistant message and going idle on steer.
 */
async function mountPeerNode(
  overrides: Partial<Config> = {},
  withAgent = true,
): Promise<{ baseUrl: string; dispose: () => Promise<void>; steer: ReturnType<typeof vi.fn> }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = await ctx.plugin(FakeAgentsService)
  const registry = ctx.get('agents') as unknown as FakeAgentsService
  void agents
  const liveAgent = { ...makeAgent() } as ReturnType<typeof makeAgent>
  const steer = vi.fn((payload: { content?: Array<{ type: string; text?: string }> }) => {
    // #306: the steered user message is logged before the reply (attributed sync waits read that turn).
    ;(liveAgent.session.events as unknown[]).push({ type: 'user/message', data: { content: payload?.content ?? [] } })
    ;(liveAgent.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'peer node replied' }] } } })
    ctx.emit('agent/status', { agent: liveAgent, status: 'idle' })
  })
  liveAgent.steer = steer
  if (withAgent) registry.agent = liveAgent
  // Distinct session label: two nodes sharing one label would look like a
  // self-referral to the discovery guard (the signed session is the node
  // identity), and the tests must model two DIFFERENT hosts.
  apply(ctx, makeConfig({ announce: true, session: 'peer-node', dshHome: tmpHome(), ...overrides }))
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    dispose: async () => {
      await ctx.fiber.dispose()
    },
    steer,
  }
}

/** Boot a plugin tree with a web server and the session-node routes live. */
async function mountJoinHarness(overrides: Partial<Config> = {}): Promise<{ ctx: Context; agents: FakeAgentsService; port: number; home: string }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  const agents = ctx.get('agents') as unknown as FakeAgentsService
  const home = tmpHome()
  apply(ctx, makeConfig({ sessionNodes: true, dshHome: home, ...overrides }))
  return { ctx, agents, port: (ctx as unknown as { webServer: WebServer }).webServer.port, home }
}

/** POST one JSON body to a session-node control route. */
const postJson = (port: number, path: string, body: unknown): Promise<Response> =>
  globalThis.fetch(`http://127.0.0.1:${String(port)}${path}`, { method: 'POST', body: JSON.stringify(body) })

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('the decentralized client opens no socket') })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('#835 review: the node card lifetime is checked before anything is signed', () => {
  it.each([['missing', undefined], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['zero', 0], ['negative', -1], ['fractional', 150.5], ['below the floor', CARD_TTL_MIN_MS - 1]] as const)('refuses a %s cardTtlMs with an error naming the key, and publishes no card', async (_label, ttl) => {
    const home = tmpHome()
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(TimerService); await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
    expect(() => apply(ctx, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: home, cardTtlMs: ttl as unknown as number }))).toThrow(/cardTtlMs must be a whole number of milliseconds/)
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    expect((await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).status).not.toBe(200)
  })

  it('accepts the floor itself and signs a card that expires one TTL later', async () => {
    const home = tmpHome()
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(TimerService); await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
    const before = Date.now()
    expect(() => apply(ctx, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: home, cardTtlMs: CARD_TTL_MIN_MS }))).not.toThrow()
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    await vi.waitFor(async () => { expect((await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).status).toBe(200) })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).json() as { expiresAt: number }
    expect(Number.isFinite(card.expiresAt)).toBe(true)
    expect(card.expiresAt).toBeGreaterThanOrEqual(before)
    expect(card.expiresAt).toBeLessThanOrEqual(Date.now() + CARD_TTL_MIN_MS)
  })

  it('pins the floor value itself: 99 ms is refused and 100 ms is accepted', async () => {
    // #839 review G5: the cases above are relative to CARD_TTL_MIN_MS, so changing the constant kept them green.
    // Written as numbers, the floor can only move with this test.
    expect(CARD_TTL_MIN_MS).toBe(100)
    const mount = async () => {
      const ctx = new Context()
      cleanupBeforeTempDirs(() => ctx.fiber.dispose())
      await ctx.plugin(TimerService); await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
      return ctx
    }
    const refused = await mount()
    expect(() => apply(refused, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: tmpHome(), cardTtlMs: 99 }))).toThrow(/at least 100 \(got 99\)/)
    const accepted = await mount()
    expect(() => apply(accepted, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: tmpHome(), cardTtlMs: 100 }))).not.toThrow()
  })

  it('owner decision 2026-11-23: the ceiling is the timer limit times four, written out as numbers', () => {
    // The re-sign interval is Math.floor(TTL / 4); Node keeps a delay only up to 2^31 - 1 ms.
    expect(TIMER_MAX_DELAY_MS).toBe(2 ** 31 - 1)
    expect(CARD_TTL_MAX_MS).toBe(8_589_934_591)
    expect(Math.floor(CARD_TTL_MAX_MS / 4)).toBe(2 ** 31 - 1)
    expect(Math.floor((CARD_TTL_MAX_MS + 1) / 4)).toBe(2 ** 31)
  })

  it('refuses one millisecond over the ceiling with an error naming the key, and publishes no card', async () => {
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(TimerService); await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
    expect(() => apply(ctx, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: tmpHome(), cardTtlMs: 8_589_934_592 }))).toThrow(/cardTtlMs must be a whole number of milliseconds, at most 8589934591 \(got 8589934592\)/)
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    expect((await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).status).not.toBe(200)
  })

  it('accepts the ceiling itself: the card is published and the re-sign timer does not overflow', async () => {
    const warnings: string[] = []
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(((warning: string | Error, type?: unknown) => { warnings.push(String((warning as Error)?.name ?? type ?? warning)) }) as never)
    try {
      const ctx = new Context()
      cleanupBeforeTempDirs(() => ctx.fiber.dispose())
      await ctx.plugin(TimerService); await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
      const before = Date.now()
      expect(() => apply(ctx, makeConfig({ announce: true, agentName: 'peer-ttl', dshHome: tmpHome(), cardTtlMs: 8_589_934_591 }))).not.toThrow()
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      await vi.waitFor(async () => { expect((await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).status).toBe(200) })
      const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).json() as { expiresAt: number }
      expect(card.expiresAt).toBeGreaterThanOrEqual(before + 8_589_934_591)
      expect(warnings.filter(w => /TimeoutOverflow/.test(w))).toEqual([])
    } finally { spy.mockRestore() }
  })
})

describe('C2-R1 ordinary apply factory home isolation', () => {
  const mount = async (config = makeConfig()) => {
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(ctx, config)
    const home = config.dshHome === '' ? resolveDshHome() : resolveDshHome(config.dshHome)
    return { ctx, home, key: createHash('sha256').update(readFileSync(join(home, 'a2a', 'node-key.pem'))).digest('hex') }
  }
  it('gives ordinary nodes independent homes, keys and persistent stores without touching ambient home', async () => {
    const ambient = tmpHome()
    writeFileSync(join(ambient, 'sentinel'), 'untouched')
    vi.stubEnv('DSH_HOME', ambient)
    const hosts: Array<Awaited<ReturnType<typeof mount>>> = []
    try {
      const a = await mount(); hosts.push(a)
      const b = await mount(makeConfig({ dshHome: undefined })); hosts.push(b)
      expect(a.home).not.toBe(b.home)
      expect(a.home).not.toBe(ambient); expect(b.home).not.toBe(ambient)
      expect(a.key).not.toBe(b.key)
      const store = new NodeStore(join(a.home, 'a2a'))
      expect(store.create({ name: 'only-a' }, 'fixture-isolation')).toMatchObject({ ok: true })
      expect(new NodeStore(join(b.home, 'a2a')).get('only-a')).toBeUndefined()
      expect(readdirSync(ambient)).toEqual(['sentinel'])
      expect(readFileSync(join(ambient, 'sentinel'), 'utf8')).toBe('untouched')
    } finally { for (const host of hosts) await host.ctx.fiber.dispose(); vi.unstubAllEnvs() }
  })
  it('preserves explicit same-home restart key and durable node state', async () => {
    const home = tmpHome(), ambient = tmpHome()
    writeFileSync(join(ambient, 'sentinel'), 'untouched')
    vi.stubEnv('DSH_HOME', ambient)
    const hosts: Array<Awaited<ReturnType<typeof mount>>> = []
    try {
      const a = await mount(makeConfig({ dshHome: home })); hosts.push(a)
      expect(new NodeStore(join(home, 'a2a')).create({ name: 'survives' }, 'fixture-isolation')).toMatchObject({ ok: true })
      await a.ctx.fiber.dispose()
      const b = await mount(makeConfig({ dshHome: home })); hosts.push(b)
      expect(b.home).toBe(home); expect(b.key).toBe(a.key)
      expect(new NodeStore(join(home, 'a2a')).get('survives')).toMatchObject({ name: 'survives' })
      expect(readdirSync(ambient)).toEqual(['sentinel'])
    } finally { for (const host of hosts) await host.ctx.fiber.dispose(); vi.unstubAllEnvs() }
  })
})

describe('a2a plugin announce (peer discovery)', () => {
  it('#277 refused enforce stays online in observe with error and visible refusal; explicit observe is unchanged', async () => {
    const home=tmpHome(), path=join(home,'a2a','tasks.json')
    mkdirSync(join(home,'a2a'),{recursive:true})
    writeFileSync(path,JSON.stringify({tasks:[{taskId:'old-forwarded',team:'dsh/canvas/ops',peer:'http://peer',startedAt:Date.now(),status:'pending',direction:'outbound',forwarded:true,deliveredTo:'dsh/canvas/ops'}]}))
    for(const settlementAuth of ['enforce','observe'] as const){
      const ctx=new Context()
      await ctx.plugin(SystemPrompt);await ctx.plugin(ToolRuntime);await ctx.plugin(TimerService)
      await ctx.plugin(WebServer,{host:'127.0.0.1',port:0})
      const errors: unknown[][]=[]
      ctx.logger.exporter({export:message=>{if(message.name==='a2a' && message.type==='error') errors.push(message.args)}})
      try {
        const config=makeConfig({dshHome:home,settlementAuth,sessionNodes:true})
        expect(()=>apply(ctx,config)).not.toThrow()
        expect(config.settlementAuth).toBe(settlementAuth) // do not rewrite caller-owned configuration
        const port=(ctx as unknown as {webServer:WebServer}).webServer.port
        const response=await fetch('http://127.0.0.1:'+port+'/__dsh_a2a/state')
        expect(response.status).toBe(200)
        const state=await response.json() as any
        expect(state.settlement.mode).toBe('observe')
        if(settlementAuth==='enforce'){
          expect(errors).toEqual([[expect.stringContaining('running observe'),expect.stringContaining('old-forwarded')]])
          expect(state.settlement.enforceRefused).toEqual({reason:'legacy forwarded canvas debts lack receiver facts',blockers:['old-forwarded']})
        }else {expect(errors).toEqual([]);expect(state.settlement.enforceRefused).toBeUndefined()}
      } finally {await ctx.fiber.dispose()}
    }
  })

  it('publishes a signed agent card, re-signs at TTL/4, and persists the key across restarts', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    apply(ctx, makeConfig({ announce: true, agentName: 'peer-a', dshHome: home, cardTtlMs: 200 }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const url = `http://127.0.0.1:${String(port)}/.well-known/agent-card.json?caller_session=probe`
    const response = await globalThis.fetch(url)
    expect(response.status).toBe(200)
    const card = await response.json() as {
      name: string
      team: string
      session: string
      capabilities: { relay: boolean }
      expiresAt: number
      publicKey: string
      signature: string
    }
    expect(card).toMatchObject({ name: 'peer-a', team: 'dsh', session: 'sess-1' })
    expect(typeof card.publicKey).toBe('string')
    expect(typeof card.signature).toBe('string')
    expect(card.expiresAt).toBeGreaterThan(Date.now())
    // TTL/4 = 50ms: after two cadences the served expiry rolls forward while
    // the identity (public key) stays stable.
    await new Promise(resolve => setTimeout(resolve, 120))
    const refreshed = await (await globalThis.fetch(url)).json() as { expiresAt: number; publicKey: string }
    expect(refreshed.expiresAt).toBeGreaterThan(card.expiresAt)
    expect(refreshed.publicKey).toBe(card.publicKey)
    // A second process on the same home reuses the persisted key.
    const second = new Context()
    await second.plugin(TimerService)
    await second.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await second.plugin(SystemPrompt)
    await second.plugin(ToolRuntime)
    apply(second, makeConfig({ announce: true, agentName: 'peer-a', dshHome: home }))
    const port2 = (second as unknown as { webServer: WebServer }).webServer.port
    const reread = await (await globalThis.fetch(`http://127.0.0.1:${String(port2)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port2, 'dsh') })).json() as { publicKey: string }
    expect(reread.publicKey).toBe(card.publicKey)
    await second.fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('publishes with the default DSH home when dshHome is empty', async () => {
    const home = tmpHome()
    writeFileSync(join(home, 'sentinel'), 'owned default-home fixture')
    vi.stubEnv('DSH_HOME', home)
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    try {
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      // Only this case deliberately exercises the real empty-home resolver.
      apply(ctx, makeConfig({ announce: true, dshHome: '' }))
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      expect((await globalThis.fetch('http://127.0.0.1:' + String(port) + '/.well-known/agent-card.json')).status).toBe(200)
      expect(resolveDshHome()).toBe(home)
      expect(readFileSync(join(home, 'a2a', 'node-key.pem'), 'utf8')).toContain('PRIVATE KEY')
      expect(readFileSync(join(home, 'sentinel'), 'utf8')).toBe('owned default-home fixture')
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
    }
  })

  it('derives a stable unique default session from the per-home node id', async () => {
    const home = tmpHome()
    const mount = async (): Promise<{ ctx: Context; port: number }> => {
      const ctx = new Context()
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      apply(ctx, makeConfig({ announce: true, session: '', dshHome: home }))
      return { ctx, port: (ctx as unknown as { webServer: WebServer }).webServer.port }
    }
    const first = await mount()
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(first.port)}/.well-known/agent-card.json?caller_session=probe`)).json() as { session: string }
    expect(card.session).toMatch(/^dsh-host-[0-9a-f]{8}$/)
    await first.ctx.fiber.dispose()
    const second = await mount()
    const again = await (await globalThis.fetch(`http://127.0.0.1:${String(second.port)}/.well-known/agent-card.json?caller_session=probe`)).json() as { session: string }
    expect(again.session).toBe(card.session)
    await second.ctx.fiber.dispose()
  })

  it('defers web-server registration until the loader tree settles', async () => {
    const ctx = new Context()
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeLoaderService)
    const loader = ctx.get('loader') as unknown as FakeLoaderService
    apply(ctx, makeConfig({ announce: true, dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const url = `http://127.0.0.1:${String(port)}/.well-known/agent-card.json?caller_session=probe`
    // Before settlement the sibling web-server row is not assumed ready.
    expect((await globalThis.fetch(url)).status).toBe(404)
    loader.settle()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await globalThis.fetch(url)).status).toBe(200)
    await ctx.fiber.dispose()
  })

  it('stays quiet when the loader tree fails to settle', async () => {
    const ctx = new Context()
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeLoaderService)
    const loader = ctx.get('loader') as unknown as FakeLoaderService
    apply(ctx, makeConfig({ announce: true, dshHome: tmpHome() }))
    loader.fail()
    await new Promise(resolve => setTimeout(resolve, 0))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    expect((await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).status).toBe(404)
    await ctx.fiber.dispose()
  })

  it('skips the deferred registration when the fiber is disposed before the tree settles', async () => {
    const ctx = new Context()
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeLoaderService)
    const loader = ctx.get('loader') as unknown as FakeLoaderService
    apply(ctx, makeConfig({ announce: true, dshHome: tmpHome() }))
    await ctx.fiber.dispose()
    // Settlement after teardown must not resurrect registration on the dead fiber.
    loader.settle()
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('warns (not fails) when announce is on but no web server is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ announce: true }))
    expect(ctx.tools.get('a2a_teams')).toBeDefined()
    expect(ctx.tools.get('a2a_route')).toBeDefined()
    await ctx.fiber.dispose()
  })

  it('lists teams from a peer card that carries no referral list', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const card = signCard({ name: 'bare', session: 'sess-9', team: 'solo', capabilities: {}, expiresAt: Date.now() + 60_000 }, privateKey)
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (url === 'http://bare-peer/.well-known/agent-card.json' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(card) } as unknown as Response)
      }
      return Promise.reject(new Error('peer unreachable'))
    })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: ['http://bare-peer'], dshHome: tmpHome() }))
    const listed = await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { ok: boolean; teams: { team: string; local?: boolean; origin?: string }[] }
    expect(listed.ok).toBe(true)
    // The host's own process team leads with its origin tag; the peer card's
    // team follows with the publisher session as its origin (the natural
    // grouping dimension for fleet rows).
    expect(listed.teams[0]?.team).toBe('dsh')
    expect(listed.teams[0]?.local).toBe(true)
    expect(listed.teams[0]?.origin).toContain('this host')
    expect(listed.teams[1]?.team).toBe('solo')
    expect(listed.teams[1]?.origin).toBe('sess-9')
    await ctx.fiber.dispose()
  })
})

describe('a2a plugin decentralized routing (peers)', () => {
  it('serves a direct route with no agents service composed at all', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    apply(ctx, makeConfig())
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh', message: 'q' }),
    })
    await expect(response.json()).resolves.toMatchObject({ error: 'No live DSH agent is available to accept this message.' })
    await ctx.fiber.dispose()
  })

  it('peer boundary model: a session-node team target without caller_session is refused', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    apply(ctx, makeConfig({ teamScope: true }))
    // The anonymous-injection hole (2026-09-02, probed live four times by the
    // test seat — S3 phase-3b): a delivery whose caller_session is absent
    // used to skip the whole admission gate and land in the live session.
    // The identity layer refuses it up front, session-node target or not.
    // The four bodies replay the live probes verbatim (three test-seat, one
    // author-line replication): the `caller` field is the decoy — the
    // protocol field caller_session is what was absent in every one.
    for (const taskId of ['probe-enf-1', 'probe-enf-v2', 'probe-enf-v3', 'probe-repl-1']) {
      const probe = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        body: JSON.stringify({ caller: 'dsh/00000000', team: 'dsh/abcdef12', message: `enforcement probe ${taskId}`, task_id: taskId }),
      })
      await expect(probe.json()).resolves.toMatchObject({ error: expect.stringContaining('caller_session is required') })
    }
    await ctx.fiber.dispose()
  })

  it('answers direct-route edge conditions over the real endpoint', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const direct = `http://127.0.0.1:${String(port)}/a2a/direct`
    apply(ctx, makeConfig())
    const post = async (body: string): Promise<{ status: number; json: unknown }> => {
      const response = await globalThis.fetch(direct, { method: 'POST', body })
      return { status: response.status, json: await response.json() as unknown }
    }

    // No live agent registered.
    const noAgent = await post(JSON.stringify({ team: 'dsh', message: 'q' }))
    expect(noAgent.json).toMatchObject({ error: 'No live DSH agent is available to accept this message.' })

    // Missing or non-string required fields.
    const fields = await post(JSON.stringify({ team: '', message: 'q' }))
    expect(fields.json).toMatchObject({ error: 'team and message are required' })
    const numericTeam = await post(JSON.stringify({ team: 7, message: 'q' }))
    expect(numericTeam.json).toMatchObject({ error: 'team and message are required' })

    // Malformed body.
    const malformed = await post('not json')
    expect(malformed.status).toBe(400)
    await ctx.fiber.dispose()
  })

  it('answers wait:false immediately with the delivered shape (peer async)', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        body: JSON.stringify({ team: 'dsh/agent-1', message: 'long cross-host task', caller_session: 'peer-caller', wait: false }),
      })
      const json = await response.json() as { routed?: boolean; delivered?: boolean; task_status?: string; result?: unknown }
      // Delivery answers at once: no result member, the delivered flag and
      // status carry the receipt contract.
      expect(json.routed).toBe(true)
      expect(json.delivered).toBe(true)
      expect(json.task_status).toBe('TASK_STATE_DELIVERED')
      expect(json.result).toBeUndefined()
      // The steer already happened.
      expect(session.steer).toHaveBeenCalledTimes(1)
      const steered = (session.steer.mock.calls[0]?.[0] as { content: Array<{ type: string; text: string }> }).content[0]
      expect(steered?.text).toContain('from "peer-caller" (routed to dsh/agent-1)')
      // v0.5.24 (join-gate): the joined session's tool face passes the gate —
      // a2a_teams answers ok with no refusal, while an unjoined agent id
      // gets the plain-language ban and the join pointer.
      type ExecCtor = Parameters<NonNullable<ReturnType<typeof ctx.tools.get>>['execute']>[1]
      const joinedFace = await ctx.tools.get('a2a_teams')!.execute({}, { signal: new AbortController().signal, agent: session } as unknown as ExecCtor) as { ok: boolean; error?: string }
      expect(joinedFace.ok).toBe(true)
      expect(joinedFace.error).toBeUndefined()
      await expect(ctx.tools.get('a2a_teams')!.execute({}, { signal: new AbortController().signal, agent: { id: SessionId('session-outside000000000000000000') } } as unknown as ExecCtor))
        .rejects.toThrow('你被禁止使用 a2a 网络')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('drops an unreachable peer during team discovery while keeping the good one', async () => {
    const peer = await mountPeerNode()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const realFetch = globalThis.fetch.bind(globalThis)
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (url.startsWith(peer.baseUrl)) {
        return realFetch(url, init)
      }
      return Promise.reject(new Error('peer unreachable'))
    })
    apply(ctx, makeConfig({ peers: ['http://127.0.0.1:1', peer.baseUrl], dshHome: tmpHome() }))
    try {
      const teams = ctx.tools.get('a2a_teams')
      await expect(teams?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        // The unreachable seed contributes nothing; the host's own row and
        // the good peer's row remain.
        teams: [{ team: 'dsh', local: true }, { team: 'dsh', session: 'peer-node' }],
      })
    } finally {
      vi.unstubAllGlobals()
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })

  it('never lists itself: a self-referral card is dropped, not tracked', async () => {
    // The peer card is signed with the SAME session label as the caller
    // node — the shape a peer produces when it learned this node URL and
    // lists it back. Fetching it must neither track the peer nor surface
    // its teams (they are this host own teams).
    // Force the collision: the peer card carries the caller's own session
    // label (the self-referral shape), so the guard must drop it again.
    const peer = await mountPeerNode({ session: 'sess-1' })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(ctx, makeConfig({ peers: [peer.baseUrl], sessionNodes: true, dshHome: tmpHome() }))
    try {
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const readState = async (): Promise<{ remote: { team: string; session?: string }[]; peers: { url: string }[] }> =>
        await (await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')).json() as { remote: { team: string; session?: string }[]; peers: { url: string }[] }
      await readState()
      for (let i = 0; i < 20; i++) {
        const state = await readState()
        if (state.peers.some(p => p.url === peer.baseUrl)) {
          // The peer was contacted; if its card carries our session label
          // the guard must have dropped it again by now.
          await new Promise(resolve => setImmediate(resolve))
          continue
        }
        await new Promise(resolve => setImmediate(resolve))
      }
      // Final check after the sweep settled: the self-labeled card is gone
      // from the store and no remote row carries its teams.
      const state = await readState()
      expect(state.remote).toEqual([])
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })

  it('tracks one peer per node: an alias spelling serving the same card is dropped', async () => {
    // One node, two spellings: both servers serve the same signed identity
    // (same session label) — the loopback/LAN-IP shape a gossip fleet drifts
    // into when different sources list different addresses of one host. The
    // alias must not linger as a second peer once its fetch unmasks it: the
    // store keeps the stronger entry only, so the plan canvas renders one
    // card per node instead of one per spelling.
    const alias = await mountPeerNode({ session: 'peer-node' }, false)
    // The keeper's card lists the alias as a referral — the gossip shape.
    const peer = await mountPeerNode({ session: 'peer-node', peers: [alias.baseUrl] }, false)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(ctx, makeConfig({ peers: [peer.baseUrl], sessionNodes: true, remoteRowsTtlMs: 10, dshHome: tmpHome() }))
    try {
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const readState = async (): Promise<{ peers: { url: string }[] }> =>
        await (await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')).json() as { peers: { url: string }[] }
      // Sweep until exactly the seed survives — the alias joins via the
      // seed's referral on the first sweep and collapses on the next.
      let stable = 0
      for (let i = 0; i < 100 && stable < 3; i++) {
        const state = await readState()
        const urls = state.peers.map(p => p.url).filter(u => u === peer.baseUrl || u === alias.baseUrl)
        stable = urls.length === 1 && urls[0] === peer.baseUrl ? stable + 1 : 0
        await new Promise(resolve => setImmediate(resolve))
      }
      expect(stable).toBe(3)
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
      await alias.dispose()
    }
  })
  it('the state route lists peer-side teams as remote rows for the panel', async () => {
    const peer = await mountPeerNode()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(ctx, makeConfig({ peers: [peer.baseUrl], sessionNodes: true, dshHome: tmpHome() }))
    try {
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const readState = async (): Promise<{ remote: { team: string; name: string; origin?: string }[] }> => {
        const response = await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')
        const text = await response.text()
        if (text === '') throw new Error('empty state body, status ' + String(response.status))
        return JSON.parse(text) as { remote: { team: string; name: string; origin?: string }[] }
      }
      // The first read kicks the background sweep and may answer empty; the
      // next picks the fresh rows up (the panel polls).
      await readState()
      for (let i = 0; i < 20; i++) {
        const state = await readState()
        // The peer row carries its origin (session label + LAN IP) so the
        // panel can group remote teams by publishing host.
        if (state.remote.some(row => row.team === "dsh" && row.origin !== undefined)) return
        await new Promise(resolve => setImmediate(resolve))
      }
      throw new Error('remote rows never appeared')
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })
  it('a2a_route connects directly to a peer node and returns its reply', async () => {
    const peer = await mountPeerNode()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: [peer.baseUrl], dshHome: tmpHome() }))
    try {
      const teams = ctx.tools.get('a2a_teams')
      const listed = await teams?.execute({}, runContext())
      expect(listed).toMatchObject({ ok: true, teams: [{ team: 'dsh', local: true }, { team: 'dsh', session: 'peer-node' }] })

      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'dsh', message: 'hello peer' }, runContext())
      expect(result).toMatchObject({ ok: true, team: 'dsh', reply: 'peer node replied' })
      expect(peer.steer).toHaveBeenCalledTimes(1)
      const steered = peer.steer.mock.calls[0]?.[0] as { content: Array<{ type: string; text: string }>; source: { kind: string; form?: string; senderSessionId?: string } }
      expect(steered?.content[0]?.text).toContain('from "sess-1" (routed to dsh) sent:')
      // The relay source names the sender so ui-chat renders the relay body
      // ("来自 X" + full text) instead of an opaque row.
      expect(steered?.source).toMatchObject({ kind: 'a2a-relay', form: 'relay' })
      expect(typeof steered?.source.senderSessionId).toBe('string')
      expect(steered?.source.senderSessionId).not.toBe('')
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })

  it('a2a_route reaches a same-host session team over the loopback candidate', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'dsh/agent-1', message: 'same-host hello' }, runContext())
      // The in-process local candidate answers with the canonical route shape.
      expect(result).toMatchObject({ ok: true, team: 'dsh/agent-1', reply: 'peer node replied' })
      expect(session.steer).toHaveBeenCalledTimes(1)
      // The steered header carries the node label when the route has no
      // calling session (runContext carries no agent); a joined caller
      // stamps its routable session team instead.
      const steered = session.steer.mock.calls[0]?.[0] as { content: Array<{ type: string; text: string }>; source: { kind: string; form?: string; senderSessionId?: string } }
      expect(steered?.content[0]?.text).toContain('from "sess-1" (routed to dsh/agent-1) sent:')
      // Same contract as the peer face: the source names the sender for the
      // ui-chat relay body; same-host dispatch stamps the caller's label.
      expect(steered?.source).toMatchObject({ kind: 'a2a-relay', form: 'relay' })
      expect(typeof steered?.source.senderSessionId).toBe('string')
      expect(steered?.source.senderSessionId).not.toBe('')
      // The task id rides the header (receipt correlation key).
      expect(steered?.content[0]?.text).toMatch(/\(task direct-[0-9a-f]+\) /)
      // The status tool surfaces the completed route in the activity ring.
      const status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as { ok: boolean; activity: { dir: string; team: string; ok: boolean }[] }
      expect(status.ok).toBe(true)
      expect(status.activity.some(entry => entry.dir === 'out' && entry.team === 'dsh/agent-1' && entry.ok)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a2a_route async delivers immediately and returns the receipt contract', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'dsh/agent-1', message: 'long task', async: true }, runContext()) as { ok: boolean; reply: string; task_status: string }
      // Delivery is the success: the delivered shape names the receipt
      // contract and never waits for the target's reply.
      expect(result.ok).toBe(true)
      expect(result.task_status).toBe('TASK_STATE_DELIVERED')
      expect(result.reply).toContain('[A2A receipt] task')
      // The steer already happened (fire-and-forget still delivers).
      expect(session.steer).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a2a_tasks registers beside the routing tools and lists an empty ledger', async () => {
    const { ctx } = await mountJoinHarness()
    try {
      const tasks = ctx.tools.get('a2a_tasks')
      expect(tasks).toBeDefined()
      await expect(tasks?.execute({}, runContext())).resolves.toMatchObject({ ok: true, tasks: [] })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a2a_route async tracks the owed task and an inbound receipt resolves it', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const delivered = await route?.execute({ team: 'dsh/agent-1', message: 'long task', async: true }, runContext()) as { ok: boolean; task_id: string }
      expect(delivered.ok).toBe(true)
      // The owed task is queryable while the target works, keeping the
      // follow-up context id the delivered reply promised.
      const tasks = ctx.tools.get('a2a_tasks')
      await expect(tasks?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        tasks: [{ taskId: delivered.task_id, team: 'dsh/agent-1', peer: 'local', status: 'pending', contextId: expect.any(String) }],
      })
      // The target's receipt arrives as an ordinary inbound route to this
      // node's team and correlates by task id.
      const receipt = await postJson(port, '/a2a/direct', { team: 'dsh', message: `[A2A receipt] task ${String(delivered.task_id)} tests green on 0.6.0` })
      expect(receipt.status).toBe(200)
      await expect(tasks?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        // Settled rows leave the owed book for the archive — the outcome
        // stays queryable instead of being evicted by later debts.
        archive: [{ taskId: delivered.task_id, summary: 'tests green on 0.6.0' }],
        archivedTotal: 1,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a receipt relayed through the in-process candidate resolves its task', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const delivered = await route?.execute({ team: 'dsh/agent-1', message: 'long task', async: true }, runContext()) as { ok: boolean; task_id: string }
      expect(delivered.ok).toBe(true)
      // The answered session routes its receipt back over the same-host
      // candidate: the relay correlates it before steering.
      const receipt = await route?.execute({ team: 'dsh/agent-1', message: `[A2A receipt] task ${String(delivered.task_id)} second opinion agrees` }, runContext()) as { ok: boolean }
      expect(receipt.ok).toBe(true)
      await expect(ctx.tools.get('a2a_tasks')?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        archive: [{ taskId: delivered.task_id, summary: 'second opinion agrees' }],
        archivedTotal: 1,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('the panel state route lists tasks owed a receipt until they correlate', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const delivered = await route?.execute({ team: 'dsh/agent-1', message: 'long task', async: true }, runContext()) as { ok: boolean; task_id: string }
      expect(delivered.ok).toBe(true)
      // The panel polls the state route: the owed task rides it as a
      // pending row with its routing facts (F2' adds the wire-side marker:
      // outbound rows are debts this node collects, inbound rows debts it
      // owes).
      const owing = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { tasks: { taskId: string; team: string; peer: string; status: string; direction: string; receiptExpected: boolean; settleable: boolean; brief?: string }[] }
      // The row carries the dispatch brief: the panel must say WHAT is owed,
      // not just a correlation id and an age.
      expect(owing.tasks).toEqual([{ taskId: delivered.task_id, team: 'dsh/agent-1', peer: 'local', status: 'pending', startedAt: expect.any(Number), direction: 'outbound', receiptExpected: false, settleable: false, brief: 'long task', consumed:false,deliveryObservation:'delivered-unconsumed', sender: { kind: 'host', id: 'sess-1' }, auth: expect.objectContaining({ ingress: 'local', proof: 'in-process', admission_rule: 'local-exempt', target: 'dsh/agent-1' }) }])
      // Correlation clears the pending row within one poll.
      await postJson(port, '/a2a/direct', { team: 'dsh', message: `[A2A receipt] task ${String(delivered.task_id)} tests green` })
      const settled = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { tasks: unknown[] }
      expect(settled.tasks).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a2a_probe measures reachability and latency across the tracked peers', async () => {
    const peer = await mountPeerNode()
    const { ctx } = await mountJoinHarness({ peers: [peer.baseUrl, 'http://127.0.0.1:1'] })
    try {
      const result = await ctx.tools.get('a2a_probe')?.execute({}, runContext()) as { ok: boolean; results: { url: string; reachable: boolean; ms?: number; team?: string; error?: string }[] }
      expect(result.ok).toBe(true)
      const reachable = result.results.find(entry => entry.url === peer.baseUrl)
      expect(reachable?.reachable).toBe(true)
      expect((reachable as { verdict?: string } | undefined)?.verdict).toBe('reachable')
      expect(typeof reachable?.ms).toBe('number')
      expect(reachable?.team).toBe('dsh')
      const dead = result.results.find(entry => entry.url === 'http://127.0.0.1:1')
      expect(dead?.reachable).toBe(false)
      expect((dead as { verdict?: string } | undefined)?.verdict).toBe('unreachable')
      expect(dead?.error).toContain('unreachable')
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })

  it('a2a_probe narrows to one url when given', async () => {
    const peer = await mountPeerNode()
    const { ctx } = await mountJoinHarness({ peers: [peer.baseUrl] })
    try {
      const result = await ctx.tools.get('a2a_probe')?.execute({ url: peer.baseUrl }, runContext()) as { ok: boolean; results: { url: string }[] }
      expect(result.results).toHaveLength(1)
      expect(result.results[0]?.url).toBe(peer.baseUrl)
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })

  it('a2a_probe answers an empty fleet with ok and no results', async () => {
    const { ctx } = await mountJoinHarness()
    try {
      await expect(ctx.tools.get('a2a_probe')?.execute({}, runContext())).resolves.toMatchObject({ ok: true, results: [] })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a cross-host async route owes its receipt with the peer candidate recorded', async () => {
    // A distinct team keeps the route off this host's own candidate (both
    // nodes default to 'dsh', which would answer locally and never dial).
    const peer = await mountPeerNode({ team: 'peer-team' })
    const { ctx, agents, port } = await mountJoinHarness({ peers: [peer.baseUrl] })
    try {
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      const route = ctx.tools.get('a2a_route')
      const delivered = await route?.execute({ team: 'peer-team', message: 'cross-host long task', async: true }, runContext()) as { ok: boolean; task_id: string; task_status: string }
      expect(delivered.ok).toBe(true)
      expect(delivered.task_status).toBe('TASK_STATE_DELIVERED')
      // The ledger row names the dialed peer URL — the wait:false path owes
      // its receipt exactly like the local one, with the candidate for
      // diagnosis.
      await expect(ctx.tools.get('a2a_tasks')?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        tasks: [{ taskId: delivered.task_id, team: 'peer-team', peer: peer.baseUrl, status: 'pending' }],
      })
      // The peer's receipt arrives over HTTP and correlates by task id.
      const receipt = await postJson(port, '/a2a/direct', { team: 'dsh', message: `[A2A receipt] task ${String(delivered.task_id)} cross-host green` })
      expect(receipt.status).toBe(200)
      await expect(ctx.tools.get('a2a_tasks')?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        archive: [{ taskId: delivered.task_id, summary: 'cross-host green' }],
        archivedTotal: 1,
      })
    } finally {
      await ctx.fiber.dispose()
      await peer.dispose()
    }
  })
  it('a2a_route unblocks the caller when the target never replies (reply-wait deadline)', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      // A silent agent: steer delivers but never answers, so the reply wait
      // would park the caller's turn forever without the deadline.
      const silent = makeAgent()
      agents.agent = silent
      ctx.emit('agent/created', { agent: silent })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      vi.useFakeTimers()
      let result: unknown
      try {
        const pending = route?.execute({ team: 'dsh/agent-1', message: 'slow target' }, runContext()) as Promise<unknown>
        await vi.advanceTimersByTimeAsync(180_000)
        result = await pending
      } finally {
        vi.useRealTimers()
      }
      const delivered = result as { ok: boolean; team: string; reply: string; task_status: string }
      // Delivery stands on its own; the deadline releases the turn with the
      // receipt contract as the follow-up path.
      expect(delivered.ok).toBe(true)
      expect(delivered.team).toBe('dsh/agent-1')
      expect(delivered.task_status).toBe('TASK_STATE_DELIVERED')
      expect(delivered.reply).toContain('no reply arrived within 180s')
      expect(delivered.reply).toContain('[A2A receipt] task')
      expect(silent.steer).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a caller-aborted sync wait (ABORTED_WAIT) does NOT book an owed row (A ruling)', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      // A silent agent again: steer delivers but never answers; the caller
      // aborts its own wait — a conversational exchange, not an async task.
      const silent = makeAgent()
      agents.agent = silent
      ctx.emit('agent/created', { agent: silent })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const ac = new AbortController()
      const pending = route?.execute({ team: 'dsh/agent-1', message: 'slow target' }, { ...runContext(), signal: ac.signal } as never) as Promise<unknown>
      // Condition-based, never a fixed sleep: the abort lands only after the
      // local dispatch provably fired the steer (load-independent).
      await vi.waitFor(() => { expect(silent.steer).toHaveBeenCalled() })
      ac.abort()
      const result = await pending as { ok: boolean; task_status: string }
      expect(result.ok).toBe(true)
      expect(result.task_status).toBe('TASK_STATE_ABORTED_WAIT')
      expect(silent.steer).toHaveBeenCalledTimes(1)
      // A ruling: a sync wait released by the caller's own abort books
      // nothing — conversation noise no receipt can ever settle.
      const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { tasks: Array<{ status: string }> }
      expect(state.tasks.filter(task => task.status === 'pending')).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('the state face splits pending debt into settleable rows + a stale count (C ruling)', async () => {
    // Seed a persisted ledger: one young row (settleable) + one 2h-old row
    // (stale noise) — the split face must render them differently.
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    const young = Date.now() - 2 * 60_000
    const old = Date.now() - 2 * 60 * 60_000
    writeFileSync(join(home, 'a2a', 'tasks.json'), JSON.stringify({
      tasks: [
        { taskId: 'direct-young', team: 'dsh/agent-1', peer: 'local', startedAt: young, status: 'pending', direction: 'outbound' },
        { taskId: 'direct-old', team: 'dsh/agent-1', peer: 'local', startedAt: old, status: 'pending', direction: 'outbound' },
      ],
      archived: [],
    }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
      tasks: Array<{ taskId: string; settleable?: boolean }>
      tasksStaleCount?: number
    }
    const byId = new Map(state.tasks.map(task => [task.taskId, task]))
    expect(byId.get('direct-young')?.settleable).toBe(true)
    expect(byId.get('direct-old')?.settleable).toBe(false)
    expect(state.tasksStaleCount).toBe(1)
    await ctx.fiber.dispose()
  })

  it('the state face gives dead rows a direction and serves archived rows newest first with how each ended (gh#31)', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    const now = Date.now()
    const archived = Array.from({ length: 22 }, (_, index) => ({
      taskId: `direct-arch${String(index).padStart(2, '0')}`, team: 'dsh/agent-1', peer: 'local', startedAt: now - 60_000, resolvedAt: now - index * 1_000,
      ...(index === 0 ? { summary: 'caller-cancelled: stop', outcome: 'abandoned', endedBy: 'cancelled', direction: 'inbound', lateReceiptAt: now } : {}),
      ...(index === 1 ? { summary: 'peer-written receipt text', outcome: 'completed', endedBy: 'receipt', brief: 'ship it' } : {}),
      ...(index === 3 ? { receiptExpected: false } : {}),
    }))
    writeFileSync(join(home, 'a2a', 'tasks.json'), JSON.stringify({
      tasks: [
        { taskId: 'direct-deadin', team: 'dsh/agent-1', peer: 'local:cargo/22222222', startedAt: now - 30 * 3_600_000, status: 'dead', deadAt: now, reason: 'unconsumed', direction: 'inbound' },
        { taskId: 'direct-deadout', team: 'cargo/22222222', peer: 'http://peer', startedAt: now - 30 * 3_600_000, status: 'dead', deadAt: now, reason: 'unconsumed', direction: 'outbound' },
        { taskId: 'direct-deadold', team: 'cargo/22222222', peer: 'http://peer', startedAt: now - 30 * 3_600_000, status: 'dead', deadAt: now, reason: 'unconsumed' },
      ],
      archived,
    }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
      tasksDead: Array<{ taskId: string; direction?: string }>
      archived?: Array<Record<string, unknown>>
      archivedCount: number
      archivedSplit: Record<string, number>
    }
    const dead = new Map(state.tasksDead.map(row => [row.taskId, row.direction]))
    expect(dead.get('direct-deadin')).toBe('inbound')
    // Survives the restore (the seed file IS a restart) — and stays absent
    // only where the row never said.
    expect(dead.get('direct-deadout')).toBe('outbound')
    expect(dead.has('direct-deadold') && dead.get('direct-deadold') === undefined).toBe(true)
    // Bounded to the archive, newest first; the archive counts are unchanged.
    expect(state.archived).toHaveLength(22)
    expect(state.archived?.map(row => row.taskId).slice(0, 3)).toEqual(['direct-arch00', 'direct-arch01', 'direct-arch02'])
    expect(state.archivedCount).toBe(22)
    expect(state.archivedSplit).toEqual({ abandoned: 1, completed: 1, unclassified: 20 })
    expect(state.archived?.[0]).toEqual({
      taskId: 'direct-arch00', team: 'dsh/agent-1', peer: 'local', startedAt: now - 60_000, resolvedAt: now,
      outcome: 'abandoned', endedBy: 'cancelled', direction: 'inbound', late: true, summary: 'caller-cancelled: stop',
    })
    expect(state.archived?.[1]).toMatchObject({ taskId: 'direct-arch01', endedBy: 'receipt', outcome: 'completed', brief: 'ship it', summary: 'peer-written receipt text' })
    expect(state.archived?.[2]).toMatchObject({ endedBy: 'receipt', outcome: 'unclassified' })
    expect('direction' in (state.archived?.[2] ?? {})).toBe(false)
    // gh#68: a receiptless row says so after it leaves the ledger; owed rows stay silent.
    expect(state.archived?.[3]?.receiptExpected).toBe(false)
    expect('receiptExpected' in (state.archived?.[1] ?? {})).toBe(false)
    await ctx.fiber.dispose()
  })

  it('a2a_route fails over to the next peer publishing the team when the first candidate fails', async () => {
    // Both peers publish `shared`; the first has no live agent, so its direct
    // route answers an error and the caller must fall through to the second.
    const dead = await mountPeerNode({ team: 'shared' }, false)
    const alivePeer = await mountPeerNode({ team: 'shared' })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: [dead.baseUrl, alivePeer.baseUrl], dshHome: tmpHome() }))
    try {
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'shared', message: 'failover' }, runContext()) as { ok: boolean; reply?: string }
      expect(result.ok).toBe(true)
      expect(result.reply).toBe('peer node replied')
      expect(alivePeer.steer).toHaveBeenCalledTimes(1)
      expect(dead.steer).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
      await dead.dispose()
      await alivePeer.dispose()
    }
  })

  it('a2a_route aggregates per-candidate reasons when every route fails', async () => {
    const dead = await mountPeerNode({ team: 'shared' }, false)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: [dead.baseUrl], dshHome: tmpHome() }))
    try {
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'shared', message: 'q' }, runContext()) as { ok: boolean; code?: number; error?: string }
      expect(result.ok).toBe(false)
      expect(result.code).toBe(-32004)
      expect(result.error).toContain('failed on every candidate')
      expect(result.error).toContain('No live DSH agent')
    } finally {
      await ctx.fiber.dispose()
      await dead.dispose()
    }
  })

  it('a2a_route answers -32004 when no peer publishes the team', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    // An unreachable peer URL leaves discovery empty without throwing.
    apply(ctx, makeConfig({ peers: ['http://127.0.0.1:1'], dshHome: tmpHome() }))
    const route = ctx.tools.get('a2a_route')
    await expect(route?.execute({ team: 'ghost', message: 'q' }, runContext())).resolves.toMatchObject({
      ok: false,
      code: -32004,
    })
    await ctx.fiber.dispose()
  })

  it('the zero-candidate verdict carries the local reason, nearby teams, and caller actions (no ghost tooling)', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    try {
      // Join, then the agent is gone (host restart shape): the intent stays,
      // no live node backs the team — a local candidate that MUST fail.
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      // The host "restarts": the agent is disposed, the intent stays — the
      // team stays a local candidate whose dial must fail honestly.
      ctx.emit('agent/disposed', { agent: session })
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'dsh/agent-1', message: 'q' }, runContext()) as { ok: boolean; code?: number; error?: string }
      expect(result.ok).toBe(false)
      expect(result.code).toBe(-32004)
      // The local failure reason is the most diagnostic fact — it must
      // survive into the verdict instead of being dropped with the class.
      expect(result.error).toContain('local reason:')
      // Actions bind to tooling the calling model actually has.
      expect(result.error).toContain('a2a_teams')
      // The retired ghost CLI must never come back as guidance.
      expect(result.error).not.toContain('a2a-collab')
      // A near-miss team surfaces the locally advertised team as a suggestion.
      const miss = await route?.execute({ team: 'dsh/agent-1x', message: 'q' }, runContext()) as { ok: boolean; code?: number; error?: string }
      expect(miss.code).toBe(-32004)
      expect(miss.error).toContain('nearby advertised teams: dsh/agent-1')
      expect(miss.error).not.toContain('a2a-collab')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('the ghost-team verdict keeps the class line and the caller-side action', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: ['http://127.0.0.1:1'], dshHome: tmpHome() }))
    const route = ctx.tools.get('a2a_route')
    const result = await route?.execute({ team: 'ghost', message: 'q' }, runContext()) as { ok: boolean; code?: number; error?: string }
    expect(result.ok).toBe(false)
    expect(result.code).toBe(-32004)
    expect(result.error).toContain('is not published by any configured peer')
    expect(result.error).toContain('enumerate live alternatives with a2a_teams')
    expect(result.error).not.toContain('a2a-collab')
    await ctx.fiber.dispose()
  })

  it('discovers a second node through a seed card\'s referrals', async () => {
    const nodeB = await mountPeerNode({ team: 'analysis' })
    // Node A's store seeds B, so A's served card carries B's URL as a referral.
    const seedUrls = [nodeB.baseUrl]
    const nodeA = await mountPeerNode({ team: 'team-a', peers: seedUrls })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    // #312: referral discovery requires a real signed caller, not an agent-less anonymous client.
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    seedUrls.push('http://127.0.0.1:' + (ctx as unknown as { webServer: WebServer }).webServer.port)
    apply(ctx, makeConfig({ announce: true, peers: [nodeA.baseUrl], dshHome: tmpHome() }))
    try {
      const teams = ctx.tools.get('a2a_teams')
      // The first call knows only the seed; B joins the store through A's card.
      await expect(teams?.execute({}, runContext())).resolves.toMatchObject({ ok: true, teams: [{ team: 'dsh', local: true }, { team: 'team-a' }] })
      // The referral is tracked now, so the next call fetches B too.
      await expect(teams?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        teams: [{ team: 'dsh', local: true }, { team: 'team-a' }, { team: 'analysis' }],
      })
    } finally {
      await ctx.fiber.dispose()
      await nodeA.dispose()
      await nodeB.dispose()
    }
  })

  it('peer boundary model: peerAllowlist admits matching referral hosts only (three entry forms)', async () => {
    const nodeB = await mountPeerNode({ team: 'trusted-referral' })
    const seedUrls = [nodeB.baseUrl]
    const nodeA = await mountPeerNode({ team: 'team-a', peers: seedUrls })
    const trustedHost = new URL(nodeB.baseUrl).host
    const teamsCall = async (ctx: Context): Promise<{ ok: boolean; teams: { team: string }[] }> =>
      await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { ok: boolean; teams: { team: string }[] }
    const mount = async (allowlist: string[]): Promise<Context> => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      // Explicit provider-side seed grants this caller the referral list (#324 F1).
      seedUrls.push('http://127.0.0.1:' + (ctx as unknown as { webServer: WebServer }).webServer.port)
      apply(ctx, makeConfig({ announce: true, peers: [nodeA.baseUrl], dshHome: tmpHome(), peerAllowlist: allowlist }))
      return ctx
    }
    try {
      // Form 1 — exact host[:port]: the matching referral is learned.
      const hostForm = await mount([trustedHost])
      await teamsCall(hostForm)
      await expect(teamsCall(hostForm)).resolves.toMatchObject({
        ok: true,
        teams: [{ team: 'dsh', local: true }, { team: 'team-a' }, { team: 'trusted-referral' }],
      })
      await hostForm.fiber.dispose()
      // Form 2 — the full URL: same admission, different entry shape.
      const urlForm = await mount([nodeB.baseUrl])
      await teamsCall(urlForm)
      await expect(teamsCall(urlForm)).resolves.toMatchObject({
        ok: true,
        teams: [{ team: 'dsh', local: true }, { team: 'team-a' }, { team: 'trusted-referral' }],
      })
      await urlForm.fiber.dispose()
      // The negative: a non-matching entry (domain form that cannot match a
      // loopback host) keeps the referral unlearned — B never joins the store.
      const domainForm = await mount(['trusted.example.com'])
      await teamsCall(domainForm)
      await expect(teamsCall(domainForm)).resolves.toMatchObject({
        ok: true,
        teams: [{ team: 'dsh', local: true }, { team: 'team-a' }],
      })
      await domainForm.fiber.dispose()
    } finally {
      await nodeA.dispose()
      await nodeB.dispose()
    }
  })

  it('keeps discovered peers across a restart through peers.json', async () => {
    const nodeB = await mountPeerNode({ team: 'analysis' })
    const seedUrls = [nodeB.baseUrl]
    const nodeA = await mountPeerNode({ team: 'team-a', peers: seedUrls })
    const home = tmpHome()
    const mountClient = async (): Promise<Context> => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      seedUrls.push('http://127.0.0.1:' + (ctx as unknown as { webServer: WebServer }).webServer.port)
      apply(ctx, makeConfig({ announce: true, peers: [nodeA.baseUrl], dshHome: home }))
      return ctx
    }
    try {
      // One run discovers B through A's referral.
      const first = await mountClient()
      await first.tools.get('a2a_teams')?.execute({}, runContext())
      await first.fiber.dispose()
      // The restarted store restores B from disk: the first call lists both.
      const second = await mountClient()
      await expect(second.tools.get('a2a_teams')?.execute({}, runContext())).resolves.toMatchObject({
        ok: true,
        teams: [{ team: 'dsh', local: true }, { team: 'team-a' }, { team: 'analysis' }],
      })
      await second.fiber.dispose()
    } finally {
      await nodeA.dispose()
      await nodeB.dispose()
    }
  })

  it('gh#8 N9: a referral-discovered peer is no resolution basis by default; seeded peers are', async () => {
    const nodeB = await mountPeerNode()
    const nodeA = await mountPeerNode({ team: 'team-a', peers: [nodeB.baseUrl] })
    // Only A is seeded; B arrives through A's referral (the squatter shape).
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: [nodeA.baseUrl], dshHome: tmpHome() }))
    try {
      await ctx.tools.get('a2a_teams')?.execute({}, runContext())
      const refused = await ctx.tools.get('a2a_route')?.execute({ team: 'dsh', message: 'hello' }, runContext()) as { ok: boolean; error?: string }
      expect(refused.ok).toBe(false)
      expect(refused.error).toContain('not published by any configured peer')
      expect(nodeB.steer).toHaveBeenCalledTimes(0)
      await ctx.fiber.dispose()
    } finally {
      await nodeA.dispose()
      await nodeB.dispose()
    }
    // The operator-linked basis: both seeded. The route walks A (wrong
    // team) before B — the original ordering intent, on the legal basis.
    const nodeB2 = await mountPeerNode()
    const nodeA2 = await mountPeerNode({ team: 'team-a', peers: [nodeB2.baseUrl] })
    const ctx2 = new Context()
    await ctx2.plugin(SystemPrompt)
    await ctx2.plugin(ToolRuntime)
    await ctx2.plugin(TimerService)
    apply(ctx2, makeConfig({ peers: [nodeA2.baseUrl, nodeB2.baseUrl], dshHome: tmpHome() }))
    try {
      const result = await ctx2.tools.get('a2a_route')?.execute({ team: 'dsh', message: 'hello' }, runContext())
      expect(result).toMatchObject({ ok: true, team: 'dsh', reply: 'peer node replied' })
      expect(nodeB2.steer).toHaveBeenCalledTimes(1)
      await ctx2.fiber.dispose()
    } finally {
      await nodeA2.dispose()
      await nodeB2.dispose()
    }
  })
})

describe('a2a session nodes (opt-in join)', () => {
  it('lists live sessions in the state route but mounts nothing until joined', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    const session = replyingAgent(ctx)
    ;(session.session.events as unknown[]).push({ type: 'user/message', data: { content: [{ type: 'text', text: 'help me port the parser' }], source: { kind: 'user' } } })
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await new Promise(resolve => setImmediate(resolve))
    // A child agent never shows up; the live root does, unjoined.
    ctx.emit('agent/created', { agent: { ...makeAgent(), id: SessionId('agent-2') } })
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
      version?: string
      sessions: { id: string; label: string; team: string; name: string; description: string; joined: boolean }[]
    }
    // The state route carries the package version (the panel's version badge).
    expect(state.version).toBe(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version)
    expect(state.sessions).toHaveLength(1)
    expect(state.sessions[0]).toMatchObject({
      id: 'agent-1',
      label: 'sess-1-agent-1',
      team: 'dsh/agent-1',
      name: 'sess-1-agent-1',
      description: 'help me port the parser',
      joined: false,
    })
    // Nothing joined: the announced card carries no session teams.
    const cardHome = tmpHome()
    const cardCtx = new Context()
    await cardCtx.plugin(TimerService)
    await cardCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await cardCtx.plugin(SystemPrompt)
    await cardCtx.plugin(ToolRuntime)
    apply(cardCtx, makeConfig({ sessionNodes: true, announce: true, dshHome: cardHome }))
    const cardPort = (cardCtx as unknown as { webServer: WebServer }).webServer.port
    expect((await (await globalThis.fetch(`http://127.0.0.1:${String(cardPort)}/.well-known/agent-card.json`)).text())).not.toContain('sessionTeams')
    await cardCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })

  it('joins through the route: the card lists the session team with live facts, and direct dispatch reaches it', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    ;(session.session.events as unknown[]).push({ type: 'user/message', data: { content: [{ type: 'text', text: 'help me port the parser' }], source: { kind: 'user' } } })
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    // The card carries the joined session team with its title fallback and
    // the activity excerpt, served fresh at read time.
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { team: string; name: string; description: string }[]
    }
    expect(card.sessionTeams).toEqual([{ team: 'dsh/agent-1', name: 'sess-1-agent-1', description: 'help me port the parser' }])
    // The session team dispatches direct routes to that session.
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/agent-1', message: 'direct to session' }),
    })
    await expect(response.json()).resolves.toMatchObject({ routed: true, result: { text: 'peer node replied' } })
    expect(session.steer).toHaveBeenCalledTimes(1)
    // The excerpt follows the session: a newer message is served on the
    // next card read without any re-join.
    ;(session.session.events as unknown[]).push({ type: 'user/message', data: { content: [{ type: 'text', text: 'now porting the serializer' }], source: { kind: 'user' } } })
    const refreshed = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { description: string }[]
    }
    expect(refreshed.sessionTeams[0]?.description).toBe('now porting the serializer')
    // Leaving removes the team from the card and stops dispatch.
    await postJson(port, '/__dsh_a2a/leave', { id: 'agent-1' })
    const left = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).text()
    expect(left).not.toContain('sessionTeams')
    await ctx.fiber.dispose()
  })

  it('unregisters a joined node when its session goes away', async () => {
    const { ctx, agents, port } = await mountJoinHarness({ announce: true })
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    ctx.emit('agent/disposed', { agent: session })
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: unknown[] }
    expect(state.sessions).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('lists cold joined sessions (intent persisted, agent not back) until woken or left', async () => {
    const home = tmpHome()
    const snapshots: Array<{ header: { id: ReturnType<typeof SessionId> } }> = [{ header: { id: SessionId('agent-1') } }]
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    ctx.provide('sessionPersistence', {
      list: async () => [...snapshots],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home, stateColdRowsTtlMs: 10 }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const readState = async (): Promise<{ sessions: { id: string; joined: boolean; live?: boolean }[] }> =>
      await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: { id: string; joined: boolean; live?: boolean }[] }
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    // The host "restarts": the Agent is gone, the intent stays, and the
    // state route keeps the session visible as a cold joined row.
    ctx.emit('agent/disposed', { agent: session })
    await expect(readState()).resolves.toMatchObject({ nodes: true, sessions: [{ id: 'agent-1', label: 'sess-1-agent-1', team: 'dsh/agent-1', joined: true, live: false }] })
    // A deleted session (intent whose persistence header is gone) never lists.
    // The cold-row id set serves stale-while-revalidate: the read past the
    // 10ms TTL serves the old snapshot and kicks a background refresh, so
    // the deletion lands on a poll after the refresh settles.
    snapshots.length = 0
    await new Promise(resolve => setTimeout(resolve, 30))
    await vi.waitFor(async () => {
      await expect(readState()).resolves.toMatchObject({ sessions: [] })
    })
    // Leave on the cold id drops the intent without any runtime node.
    snapshots.push({ header: { id: SessionId('agent-1') } })
    await postJson(port, '/__dsh_a2a/leave', { id: 'agent-1' })
    await expect(readState()).resolves.toMatchObject({ sessions: [] })
    await ctx.fiber.dispose()
  })

  it('remounts the persisted intent when the session comes back (wake flow)', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const first = replyingAgent(ctx)
    agents.agent = first
    ctx.emit('agent/created', { agent: first })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    ctx.emit('agent/disposed', { agent: first })
    // Waking = the session reopens: a fresh Agent for the same id remounts
    // the node with no join call, and the card serves it again.
    const second = replyingAgent(ctx)
    agents.agent = second
    ctx.emit('agent/created', { agent: second })
    await new Promise(resolve => setImmediate(resolve))
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: { id: string; joined: boolean; live?: boolean }[] }
    expect(state.sessions[0]).toMatchObject({ id: 'agent-1', joined: true, live: true })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).text()
    expect(card).toContain('dsh/agent-1')
    await ctx.fiber.dispose()
  })

  it('wakes cold joined sessions on boot when wakeJoinedOnBoot is on', async () => {
    const home = tmpHome()
    const first = await (async () => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(FakeAgentsService)
      const agents = ctx.get('agents') as unknown as FakeAgentsService
      apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      await ctx.fiber.dispose()
      return undefined
    })()
    void first
    // The restarted host mounts with the wake face and the flag on; the
    // woken agent publishes, and the remount joins it with no join call.
    const woken = replyingAgent(new Context())
    const wokenPromise = Promise.resolve(woken)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const materialize = vi.fn(async () => {
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = woken
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    await vi.waitFor(() => { expect(materialize).toHaveBeenCalledWith('agent-1') })
    await new Promise(resolve => setImmediate(resolve))
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: { id: string; joined: boolean; live?: boolean }[] }
    expect(state.sessions[0]).toMatchObject({ id: 'agent-1', joined: true, live: true })
    await ctx.fiber.dispose()
    void wokenPromise
  })

  it('wakes cold joined sessions on boot after the loader tree settles even when the api gateway mounts late (P3: apply-time snapshot)', async () => {
    const home = tmpHome()
    // First host: join one session, then die with the persisted intent.
    {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(FakeAgentsService)
      const agents = ctx.get('agents') as unknown as FakeAgentsService
      apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const session = replyingAgent(ctx)
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      await ctx.fiber.dispose()
    }
    // Restarted host: a loader tree holds the wake back, and the api gateway
    // only mounts after this row applied — the pre-fix apply-time apiProxy
    // snapshot skipped the wake entirely.
    const woken = replyingAgent(new Context())
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeLoaderService)
    const loader = ctx.get('loader') as unknown as FakeLoaderService
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, dshHome: home }))
    const materialize = vi.fn(async () => woken)
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    loader.settle()
    await vi.waitFor(() => { expect(materialize).toHaveBeenCalledWith('agent-1') })
    await ctx.fiber.dispose()
  })

  it('runs boot wakes serially with the configured pause between them', async () => {
    const home = tmpHome()
    {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(FakeAgentsService)
      apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      const session = replyingAgent(ctx)
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      await ctx.fiber.dispose()
    }
    // Two cold joined ids: joins must persist both intents.
    const homeJoin = home
    mkdirSync(join(homeJoin, 'a2a'), { recursive: true })
    const joinedPath = join(homeJoin, 'a2a', 'joined.json')
    writeFileSync(joinedPath, JSON.stringify({ sessions: ['agent-1', 'session-2-0000-0000-0000-000000000000'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }, { header: { id: SessionId('session-2-0000-0000-0000-000000000000') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const events: string[] = []
    let resolveFirst: (() => void) | undefined
    const firstGate = new Promise<void>(resolve => { resolveFirst = resolve })
    const materialize = vi.fn(async (id: string) => {
      events.push('start:' + String(id))
      if (String(id) === 'agent-1') await firstGate
      events.push('end:' + String(id))
      return makeAgent()
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, wakeBootStaggerMs: 30, dshHome: home }))
    // The first wake starts at once; the second must not start before the
    // first settles (serial) nor before the pause elapses (stagger).
    await vi.waitFor(() => { expect(events).toContain('start:agent-1') })
    expect(events.filter(e => e.startsWith('start:'))).toEqual(['start:agent-1'])
    resolveFirst?.()
    await vi.waitFor(() => { expect(events.slice(0, 3)).toEqual(['start:agent-1', 'end:agent-1', 'start:session-2-0000-0000-0000-000000000000']) })
    await ctx.fiber.dispose()
  })

  it('route wake never waits on the boot queue, and the parked boot wake skips it', async () => {
    const home = tmpHome()
    const slowId = 'session-2-0000-0000-0000-000000000000'
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [slowId, 'agent-1'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId(slowId) } }, { header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    let releaseSlow: (() => void) | undefined
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
    const materialize = vi.fn(async (id: string) => {
      if (String(id) === slowId) {
        await slowGate
        const slow = replyingAgent(ctx)
        ;(ctx.get('agents') as unknown as FakeAgentsService).agent = slow
        ctx.emit('agent/created', { agent: slow })
        return slow
      }
      const woken = replyingAgent(ctx)
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = woken
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    // The boot queue's first wake (slowId) is in flight and the long stagger
    // parks agent-1's boot wake — but a route addressed to agent-1 wakes it
    // at once, and when the parked boot wake finally runs it skips the id
    // the route already materialized.
    apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, wakeBootStaggerMs: 5_000, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    await vi.waitFor(() => { expect(materialize).toHaveBeenCalledWith(slowId) })
    const routeResponse = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/agent-1', message: 'route wake during the stagger window', wait: false }),
    })
    const routed = await routeResponse.json() as { delivered?: boolean }
    expect(routed.delivered).toBe(true)
    expect(materialize).toHaveBeenCalledWith('agent-1')
    releaseSlow?.()
    await new Promise(resolve => setTimeout(resolve, 30))
    // agent-1 was materialized exactly once — by the route, not the queue.
    const calls = materialize.mock.calls.map(call => String(call[0]))
    expect(calls.filter(id => id === 'agent-1')).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('shares one materialization between concurrent route wakes (single-flight)', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const materialize = vi.fn(async () => {
      await gate
      const woken = replyingAgent(ctx)
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = woken
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    // A route that reaches the wake reads the archived set once (the registry is an optional neighbour, read structurally) just
    // before it joins or starts the materialization, so the count of those reads says how many requests got that far.
    let wakeReads = 0
    const archivedIds: string[] = []
    Object.defineProperty(archivedIds, 'map', { value: (...args: Parameters<string[]['map']>) => { wakeReads += 1; return Array.prototype.map.apply(archivedIds, args) } })
    ctx.provide('workspaceRegistry', { archivedSessionIds: archivedIds })
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const route = (team: string): Promise<Response> => globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team, message: 'concurrent wake', wait: false }),
    })
    // Both requests enter the handler while the wake is gated; neither
    // response can settle before the shared wake releases.
    const a = route('dsh/agent-1')
    const b = route('dsh/agent-1')
    // Wait until both requests have reached the wake and the wake has started, not for a fixed 30 ms: under load that is too short for the first request to
    // get there (the count then reads 0), and too short a window for the second to show up at all. The wake is gated, so a second
    // materialization (no single-flight) is counted here, before the release; after the release the second request would find
    // the woken agent live and never wake, so the closing count alone could not tell.
    const baseline = wakeReads
    await vi.waitFor(() => {
      expect(wakeReads - baseline).toBeGreaterThanOrEqual(2)
      expect(materialize).toHaveBeenCalled()
    }, { timeout: 15_000, interval: 10 })
    expect(materialize).toHaveBeenCalledTimes(1)
    release?.()
    await expect(a.then(response => response.json())).resolves.toMatchObject({ delivered: true })
    await expect(b.then(response => response.json())).resolves.toMatchObject({ delivered: true })
    expect(materialize).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('a route wake joins a boot prewarm already in flight instead of stacking a second replay', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const materialize = vi.fn(async () => {
      await gate
      const woken = replyingAgent(ctx)
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = woken
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    // The prewarm is mid-replay (gated) when the route arrives.
    await vi.waitFor(() => { expect(materialize).toHaveBeenCalledTimes(1) })
    const routed = globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/agent-1', message: 'route during prewarm', wait: false }),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(materialize).toHaveBeenCalledTimes(1)
    release?.()
    await expect(routed.then(response => response.json())).resolves.toMatchObject({ delivered: true })
    expect(materialize).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('defers the first boot prewarm wake until wakePrewarmDelayMs elapses', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const materialize = vi.fn(async () => makeAgent())
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    // #325: assert scheduler time, not elapsed wall time under concurrent Windows load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, wakePrewarmDelayMs: 120, dshHome: home }))
      await vi.advanceTimersByTimeAsync(0) // settle the zero-delay prune/queue initialization
      await vi.advanceTimersByTimeAsync(119)
      expect(materialize).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(materialize).toHaveBeenCalledExactlyOnceWith('agent-1')
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('boot prewarm yields to a recent route demand, then resumes after the quiet window', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1', 'agent-2'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }, { header: { id: SessionId('agent-2') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const materialize = vi.fn(async (id: string) => {
      const woken = replyingAgent(ctx)
      ;(ctx.get('agents') as unknown as FakeAgentsService).agent = woken
      woken.id = SessionId(String(id))
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      apply(ctx, makeConfig({
        sessionNodes: true,
        wakeJoinedOnBoot: true,
        wakePrewarmDelayMs: 0,
        wakePrewarmQuietMs: 400,
        wakeBootStaggerMs: 200,
        dshHome: home,
      }))
      await vi.advanceTimersByTimeAsync(1)
      // The first prewarm wake (agent-1) is itself the demand clock's start:
      // waking it does not count, but the route that follows does.
      expect(materialize).toHaveBeenCalledWith('agent-1')
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      // agent-1 now live: a route to its team records foreground demand.
      await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        body: JSON.stringify({ team: 'dsh/agent-1', message: 'foreground demand', wait: false }),
      })
      await vi.advanceTimersByTimeAsync(200)
      // Inside the quiet window: agent-2 stays asleep (the stagger has long
      // elapsed; only the demand yield holds it back).
      expect(materialize.mock.calls.map(call => String(call[0]))).toEqual(['agent-1'])
      // Past the window (demand 400ms old): the queue resumes. The yield
      // retry cadence is 1s, so the wait budget must exceed it.
      await vi.advanceTimersByTimeAsync(1000)
      expect(materialize).toHaveBeenCalledWith('agent-2')
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('disposing the fiber mid-queue stops further boot prewarm wakes', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1', 'agent-2'] }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }, { header: { id: SessionId('agent-2') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const materialize = vi.fn(async () => makeAgent())
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      apply(ctx, makeConfig({ sessionNodes: true, wakeJoinedOnBoot: true, wakePrewarmDelayMs: 0, wakeBootStaggerMs: 200, dshHome: home }))
      await vi.advanceTimersByTimeAsync(1)
      expect(materialize).toHaveBeenCalledWith('agent-1')
      await ctx.fiber.dispose()
      await vi.advanceTimersByTimeAsync(400)
      expect(materialize.mock.calls.map(call => String(call[0]))).toEqual(['agent-1'])
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('serves cold rows stale-while-revalidate: a hung enumeration never blocks the poll', async () => {
    const home = tmpHome()
    const snapshots: Array<{ header: { id: ReturnType<typeof SessionId> } }> = [{ header: { id: SessionId('agent-1') } }]
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    let hang = false
    let pendingRelease: (() => void) | undefined
    const list = vi.fn(async () => {
      if (!hang) return [...snapshots]
      await new Promise<void>(resolve => { pendingRelease = resolve })
      return [...snapshots]
    })
    ctx.provide('sessionPersistence', { list } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home, stateColdRowsTtlMs: 10 }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    ctx.emit('agent/disposed', { agent: session })
    const readState = async (): Promise<{ sessions: { id: string; live?: boolean }[] }> =>
      await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: { id: string; live?: boolean }[] }
    // First read seeds the snapshot (awaits the enumeration).
    await expect(readState()).resolves.toMatchObject({ sessions: [{ id: 'agent-1', live: false }] })
    // Past the TTL with the enumeration hung: the poll serves the stale
    // snapshot immediately instead of blocking on the persistence layer.
    hang = true
    snapshots.length = 0
    await new Promise(resolve => setTimeout(resolve, 30))
    const served = await readState()
    expect(served.sessions).toMatchObject([{ id: 'agent-1', live: false }])
    // The background refresh lands; the next read reflects the deletion.
    pendingRelease?.()
    await vi.waitFor(async () => {
      const fresh = await readState()
      expect(fresh.sessions).toEqual([])
    })
    await ctx.fiber.dispose()
  })

  it('bounds one directory sweep at six concurrent card fetches', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const seeds = Array.from({ length: 10 }, (_unused, index) => `http://127.0.0.1:${String(9000 + index)}`)
    let inFlight = 0
    let maxInFlight = 0
    const countingFetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 20))
      inFlight -= 1
      throw new Error('unreachable seed')
    })
    vi.stubGlobal('fetch', countingFetch)
    try {
      apply(ctx, makeConfig({ peers: seeds, dshHome: tmpHome() }))
      const listed = await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { ok: boolean; teams: { team: string }[] }
      expect(listed.ok).toBe(true)
      expect(maxInFlight).toBeLessThanOrEqual(6)
      expect(countingFetch).toHaveBeenCalledTimes(10)
    } finally {
      vi.unstubAllGlobals()
    }
    await ctx.fiber.dispose()
  })

  it('wakes a cold joined team on route (wake-on-route), then steers the woken agent', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId('agent-1') } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    ctx.emit('agent/disposed', { agent: session })
    // Disposal leaves the registry: no live agent answers the team.
    agents.agent = undefined
    // The team now names a cold joined session; a route wakes it through
    // the api gateway's materialization and steers the woken agent.
    const woken = replyingAgent(ctx)
    const materialize = vi.fn(async () => {
      agents.agent = woken
      ctx.emit('agent/created', { agent: woken })
      return woken
    })
    ctx.provide('sessionController', { resolveAgent: async (id: string) => ({ agent: await materialize(id) }) } as never)
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/agent-1', message: 'route to the cold team' }),
    })
    await expect(response.json()).resolves.toMatchObject({ routed: true, result: { text: 'peer node replied' } })
    expect(materialize).toHaveBeenCalledWith('agent-1')
    expect(woken.steer).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('does not fall a missing session team back to the live initiator (P0: silent misroute)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    // A live initiator exists, so the pre-fix code silently routed any
    // unjoined session-shaped team to it (the reported misdelivery shape).
    const initiator = replyingAgent(ctx)
    agents.agent = initiator
    ctx.emit('agent/created', { agent: initiator })
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/00000000', message: 'route to nobody' }),
    })
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('No live DSH session node accepts team "dsh/00000000" and no cold joined session matches it.'),
    })
    expect(initiator.steer).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('distinguishes imported sessions whose bare 8-char ids would collide (P2: import- id8)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    // Two imported sessions whose ids only differ past the 8th character:
    // a bare slice(0, 8) would give both the team dsh/import-5.
    const first = replyingAgent(ctx)
    const second = replyingAgent(ctx)
    const firstId = 'import-5630a8ab-1111-1111-1111-111111111111'
    const secondId = 'import-5630a8ac-2222-2222-2222-222222222222'
    Object.assign(first, { id: firstId })
    Object.assign(second, { id: secondId })
    agents.roots = vi.fn(() => [first, second])
    agents.get = vi.fn((id: unknown) => [first, second].find(a => String(a.id) === String(id))) as unknown as typeof agents.get
    ctx.emit('agent/created', { agent: first })
    ctx.emit('agent/created', { agent: second })
    const join = async (id: string): Promise<void> => {
      const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/join`, {
        method: 'POST',
        body: JSON.stringify({ id }),
      })
      expect(response.status).toBe(200)
    }
    await join(firstId)
    await join(secondId)
    const direct = `http://127.0.0.1:${String(port)}/a2a/direct`
    const hit = async (team: string): Promise<string> => {
      const response = await globalThis.fetch(direct, {
        method: 'POST',
        body: JSON.stringify({ team, message: 'q' }),
      })
      const json = await response.json() as { routed?: boolean; result?: { text?: string } }
      return json.routed === true && json.result ? json.result.text ?? '' : ''
    }
    // Each imported session keeps its own uuid-derived team and answers it.
    expect(await hit('dsh/import-5630a8ab')).toContain('peer node replied')
    expect(await hit('dsh/import-5630a8ac')).toContain('peer node replied')
    await ctx.fiber.dispose()
  })

  it('mounts sessions that are live before the plugin', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    agents.agent = makeAgent()
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: unknown[] }
    expect(state.sessions).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('stamps the calling session label on outbound direct routes', async () => {
    // Owner ruling (tool-layer interception): a MODEL TOOL call may not
    // target the bare process face — so this fixture gives the peer a
    // member-visible zone team and routes there; the from-label contract
    // under test is unchanged.
    const peer = await mountPeerNode({ team: 'peer-zone' })
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(FakeAgentsService)
    // v0.5.24 (join-gate): the outbound caller must be a joined session node
    // (user gesture) — pre-seed the join intent, mount the caller, then route.
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    // A caller id DISTINCT from the peer fixture's live agent ('agent-1'):
    // both sides sharing one label would trip the receiver's self-route
    // refusal (caller label === its own live agent's team) — a cross-host
    // id8 collision the guard refuses by design.
    const caller = { ...makeAgent(), id: SessionId('caller77') }
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [String(caller.id)] }), 'utf8')
    apply(ctx, makeConfig({ peers: [peer.baseUrl], dshHome: home, sessionNodes: true }))
    ;(ctx.get('agents') as unknown as FakeAgentsService).agent = caller
    ctx.emit('agent/created', { agent: caller })
    const route = ctx.tools.get('a2a_route')
    await route?.execute({ team: 'peer-zone', message: 'hello peer' }, { signal: new AbortController().signal, agent: caller } as unknown as ToolRunContext)
    const steered = (peer.steer.mock.calls[0]?.[0] as { content: Array<{ type: string; text: string }> }).content[0]
    // A joined caller presents its routable team (dsh/<id8>) — not the
    // bare display label — so the receiver can answer with one a2a_route.
    expect(steered?.text).toContain('from "dsh/caller77"')
    await ctx.fiber.dispose()
    await peer.dispose()
  })
})

describe('a2a control-route authorization', () => {
  /** A fake HTTP request pair the captured exact-route handlers accept. */
  interface FakeReq {
    method: string
    url?: string
    headers: Record<string, string>
    socket: { remoteAddress: string }
  }
  interface FakeRes {
    writeHead(status: number, headers?: Record<string, string>): FakeRes
    end(body?: string): FakeRes
    state: { status: number; body: string }
  }
  function fakeResponse(): FakeRes {
    const state = { status: 0, body: '' }
    const res = {
      writeHead(status: number) {
        state.status = status
        return res
      },
      end(body = '') {
        state.body = body
        return res
      },
      state,
    }
    return res
  }

  /** Mount the plugin against a fake web server and return its control routes. */
  async function mountControlRoutes(overrides: Partial<Config> = {}): Promise<{
    ctx: Context
    state: (req: FakeReq) => FakeRes
  }> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const routes: { path: string; handler: (req: FakeReq, res: FakeRes) => void }[] = []
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: FakeReq, res: FakeRes) => void }) => {
        routes.push(route)
        return () => {}
      },
    } as never)
    apply(ctx, makeConfig({ sessionNodes: true, ...overrides }))
    const stateRoute = routes.find(route => route.path === '/__dsh_a2a/state')
    if (stateRoute === undefined) throw new Error('state route not registered')
    return {
      ctx,
      state: (req: FakeReq) => {
        const res = fakeResponse()
        stateRoute.handler(req, res)
        return res
      },
    }
  }

  const request = (headers: Record<string, string>, remote = '10.9.8.7'): FakeReq => ({
    method: 'GET',
    headers,
    socket: { remoteAddress: remote },
  })

  it('gh#7 N1/V1: sec-fetch-site alone is not authentication — non-loopback is refused, loopback passes', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const routes: { path: string; handler: (req: unknown, res: unknown) => void }[] = []
    ctx.provide('webServer', {
      register: (route: { path: string; handler: (req: unknown, res: unknown) => void }) => {
        routes.push(route)
        return () => {}
      },
    } as never)
    apply(ctx, makeConfig({ sessionNodes: true }))
    const stateRoute = routes.find(route => route.path === '/__dsh_a2a/state')
    if (stateRoute === undefined) throw new Error('state route missing')
    const probe = (headers: Record<string, string>, remote: string): { status: number } => {
      const res = {
        status: 0,
        writeHead(code: number) { this.status = code; return this },
        end() { return this },
      }
      stateRoute.handler({ method: 'GET', headers, socket: { remoteAddress: remote } }, res)
      return res
    }
    // The OLD trust (any reachable host with Sec-Fetch-Site: none) is gone:
    // headers are attacker-written bytes, not authentication.
    expect(probe({ 'sec-fetch-site': 'none' }, '10.0.0.9').status).toBe(403)
    expect(probe({ 'sec-fetch-site': 'same-origin' }, '10.0.0.9').status).toBe(403)
    // Loopback keeps the no-key trust — the local GUI and operator CLIs.
    expect(probe({ 'sec-fetch-site': 'none' }, '127.0.0.1').status).toBe(200)
    expect(probe({}, '127.0.0.1').status).toBe(200)
    // A cross-site page stays rejected even from loopback.
    expect(probe({ 'sec-fetch-site': 'cross-site' }, '127.0.0.1').status).toBe(403)
    await ctx.fiber.dispose()
  })

  it('answers 413 to an oversized control body (never connection-killed)', async () => {
    const { ctx, port } = await mountJoinHarness()
    const oversized = 'x'.repeat(11_000)
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/join`, {
      method: 'POST',
      body: oversized,
    })
    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toMatchObject({ code: WIRE_ERROR_PAYLOAD_TOO_LARGE })
    await ctx.fiber.dispose()
  })

  it('answers 400 to a malformed control body', async () => {
    const { ctx, port } = await mountJoinHarness()
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/join`, {
      method: 'POST',
      body: 'not json',
    })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ error: 'malformed body' })
    await ctx.fiber.dispose()
  })

  it('trusts a request whose Origin matches the Host over real HTTP', async () => {
    const { ctx, port } = await mountJoinHarness()
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`, {
      headers: { Origin: `http://127.0.0.1:${String(port)}`, Host: `127.0.0.1:${String(port)}` },
    })
    expect(response.status).toBe(200)
    // #731: the state face names how the a2a journals are kept private on this platform.
    const body = await response.json() as { filePrivacy?: unknown }
    expect(body.filePrivacy).toEqual(process.platform === 'win32' ? expect.objectContaining({ mode: 'windows-acl' }) : { mode: 'posix-0600' })
    await ctx.fiber.dispose()
  })

  it('gh#7 N1: cross-site is rejected everywhere; same-origin counts only from loopback', async () => {
    const { ctx, state } = await mountControlRoutes()
    const denied = state(request({ 'sec-fetch-site': 'cross-site' }))
    expect(denied.state.status).toBe(403)
    expect(denied.state.body).toContain('untrusted origin')
    // Same-origin from a NON-loopback socket is no longer key-free trust.
    const offHost = state(request({ 'sec-fetch-site': 'same-origin' }))
    expect(offHost.state.status).toBe(403)
    // From loopback it passes as before.
    const local = state(request({ 'sec-fetch-site': 'same-origin' }, '127.0.0.1'))
    expect(local.state.status).toBe(200)
    await ctx.fiber.dispose()
  })

  it('accepts a loopback caller without browser headers', async () => {
    const { ctx, state } = await mountControlRoutes()
    const allowed = state(request({}, '127.0.0.1'))
    expect(allowed.state.status).toBe(200)
    const v6 = state(request({}, '::1'))
    expect(v6.state.status).toBe(200)
    await ctx.fiber.dispose()
  })

  it('requires the API key once configured: header or query, constant-time compared', async () => {
    const { ctx, state } = await mountControlRoutes({ apiKey: 'sekrit' })
    const noKey = state(request({ 'sec-fetch-site': 'same-origin' }))
    expect(noKey.state.status).toBe(401)
    const wrongKey = state(request({ 'x-api-key': 'nope' }))
    expect(wrongKey.state.status).toBe(401)
    const viaHeader = state(request({ 'x-api-key': 'sekrit' }))
    expect(viaHeader.state.status).toBe(200)
    const stateRoute = request({ 'sec-fetch-site': 'same-origin' })
    stateRoute.url = '/__dsh_a2a/state?api_key=sekrit'
    const viaQuery = state(stateRoute)
    expect(viaQuery.state.status).toBe(200)
    // The key outranks loopback: a local caller still needs it.
    const loopbackNoKey = state(request({}, '127.0.0.1'))
    expect(loopbackNoKey.state.status).toBe(401)
    await ctx.fiber.dispose()
  })

  describe('#783: the host\'s logged-in browser owner behind a reverse proxy', () => {
    const PROXIED = 'https://dsh.tailnet.example.ts.net'
    /** Mount the plugin with a host Connection that admits only PROXIED with the fixture browser login. */
    async function mountWithConnection(overrides: Partial<Config> = {}, connection: 'mock' | 'none' | 'throws' = 'mock'): Promise<{ ctx: Context; state: (req: FakeReq) => FakeRes; route: (path: string, req: FakeReq) => FakeRes; admitted: () => number }> {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      if (connection === 'mock') await ctx.plugin(MockGuiConnection, { origin: PROXIED })
      const routes: { path: string; handler: (req: FakeReq, res: FakeRes) => void }[] = []
      ctx.provide('webServer', {
        register: (route: { path: string; handler: (req: FakeReq, res: FakeRes) => void }) => {
          routes.push(route)
          return () => {}
        },
      } as never)
      apply(ctx, makeConfig({ sessionNodes: true, ...overrides }))
      if (connection === 'throws') {
        const get = ctx.get.bind(ctx)
        vi.spyOn(ctx, 'get').mockImplementation(((name: string) => {
          if (name === 'connection') throw new Error('fixture-provider-error')
          return get(name)
        }) as typeof ctx.get)
      }
      const stateRoute = routes.find(route => route.path === '/__dsh_a2a/state')
      if (stateRoute === undefined) throw new Error('state route not registered')
      return {
        ctx,
        state: (req: FakeReq) => {
          const res = fakeResponse()
          stateRoute.handler(req, res)
          return res
        },
        route: (path: string, req: FakeReq) => {
          const found = routes.find(entry => entry.path === path)
          if (found === undefined) throw new Error(`route not registered: ${path}`)
          const res = fakeResponse()
          found.handler(req, res)
          return res
        },
        admitted: () => connection === 'mock' ? (ctx.get('connection') as unknown as MockGuiConnection).requests.length : 0,
      }
    }
    /** What Tailscale Serve hands DSH: a loopback socket carrying forwarding headers and the browser's own Host/Origin. */
    const proxied = (headers: Record<string, string> = {}): FakeReq => request({
      host: new URL(PROXIED).host, origin: PROXIED, 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '100.64.0.7',
      cookie: mockGuiLogin().Cookie, ...headers,
    }, '127.0.0.1')

    it('1. loopback without forwarding headers still passes without asking the host (no regression)', async () => {
      const { ctx, state, admitted } = await mountWithConnection()
      expect(state(request({ 'sec-fetch-site': 'same-origin' }, '127.0.0.1')).state.status).toBe(200)
      expect(admitted()).toBe(0)
      await ctx.fiber.dispose()
    })

    it('#1450: Pocket-shaped control requests need a key or authenticated browser owner', async () => {
      const headers = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }
      for (const config of [{}, { rejectProxiedLoopbackControl: false }]) {
        const legacy = await mountWithConnection(config, 'none')
        try {
          expect(legacy.state(request(headers, '127.0.0.1')).state.status).toBe(200)
        } finally { await legacy.ctx.fiber.dispose() }
      }
      const local = await mountWithConnection({ rejectProxiedLoopbackControl: true }, 'none')
      try {
        expect(local.state(request(headers, '127.0.0.1')).state.status).toBe(403)
        expect(local.route('/__dsh_a2a/join', { ...request(headers, '127.0.0.1'), method: 'POST' }).state.status).toBe(403)
        expect(local.state(request({ host: headers.host }, '127.0.0.1')).state.status).toBe(200)
      } finally { await local.ctx.fiber.dispose() }
      const keyed = await mountWithConnection({ apiKey: 'fixture-key', rejectProxiedLoopbackControl: true }, 'none')
      try {
        expect(keyed.state(request({ ...headers, 'x-api-key': 'fixture-key' }, '127.0.0.1')).state.status).toBe(200)
      } finally { await keyed.ctx.fiber.dispose() }
      const owner = await mountWithConnection({ rejectProxiedLoopbackControl: true })
      try {
        expect(owner.state(request({ ...proxied().headers, 'x-forwarded-for': undefined } as never, '127.0.0.1')).state.status).toBe(200)
      } finally { await owner.ctx.fiber.dispose() }
    })

    it('2. a proxied request the host admits as its browser owner passes', async () => {
      const { ctx, state, admitted } = await mountWithConnection()
      expect(state(proxied()).state.status).toBe(200)
      expect(state(proxied({ 'sec-fetch-site': 'none' })).state.status).toBe(200)
      expect(admitted()).toBe(2)
      await ctx.fiber.dispose()
    })

    it('3. a proxied request without a valid login, as an API peer, or off the trusted host is refused', async () => {
      const { ctx, state } = await mountWithConnection()
      for (const headers of [{ cookie: '' }, { cookie: 'expired-fixture=1' }, { cookie: 'fixture-api-operator=1' }, { host: 'evil.example' }, { origin: 'https://evil.example' }]) {
        const res = state(proxied(headers))
        expect(res.state.status).toBe(403)
        expect(res.state.body).toContain('untrusted origin')
      }
      await ctx.fiber.dispose()
    })

    it('4. a cross-site page is refused before the host is asked, even with a valid login', async () => {
      const { ctx, state, admitted } = await mountWithConnection()
      expect(state(proxied({ 'sec-fetch-site': 'cross-site' })).state.status).toBe(403)
      expect(state(proxied({ 'sec-fetch-site': 'same-site' })).state.status).toBe(403)
      expect(admitted()).toBe(0)
      await ctx.fiber.dispose()
    })

    it('5. #790: with apiKey set, the key still works without asking the host, and the host\'s browser owner also passes', async () => {
      const { ctx, state, admitted } = await mountWithConnection({ apiKey: 'sekrit' })
      // A key never needs the host: it short-circuits before admit.
      expect(state(proxied({ 'x-api-key': 'sekrit' })).state.status).toBe(200)
      expect(admitted()).toBe(0)
      // The panel's own fetch carries no key; the host's logged-in browser owner is enough (owner decision 2026-11-21).
      expect(state(proxied()).state.status).toBe(200)
      expect(state(proxied({ 'sec-fetch-site': 'none' })).state.status).toBe(200)
      await ctx.fiber.dispose()
    })

    it('5b. #790: with apiKey set, everything else still needs the key', async () => {
      const { ctx, state, admitted } = await mountWithConnection({ apiKey: 'sekrit' })
      // A wrong key, no login, an expired login, an API peer, a foreign Host or Origin: all 401.
      // (A wrong key next to a valid owner login passes as the owner: the key is simply not what admits it.)
      for (const headers of [{ 'x-api-key': 'wrong', cookie: '' }, { cookie: '' }, { cookie: 'expired-fixture=1' }, { cookie: 'fixture-api-operator=1' }, { host: 'evil.example' }, { origin: 'https://evil.example' }]) {
        const res = state(proxied(headers))
        expect(res.state.status, JSON.stringify(headers)).toBe(401)
        expect(res.state.body).toContain('X-API-Key required')
      }
      // Loopback alone is not a key on a keyed host.
      expect(state(request({}, '127.0.0.1')).state.status).toBe(401)
      // A cross-site page is refused before the host is asked, even with a valid login: an origin refusal (403, #1024).
      const before = admitted()
      for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site', 'x-api-key': 'wrong' }]) {
        const res = state(proxied(headers))
        expect(res.state.status, JSON.stringify(headers)).toBe(403)
        expect(res.state.body).toContain('untrusted origin')
      }
      expect(admitted()).toBe(before)
      await ctx.fiber.dispose()
    })

    it('5d. #1024: on a keyed host the real outer gate refuses a cross-site score with 403 and nothing behind it runs', async () => {
      const { ctx, route, admitted } = await mountWithConnection({ apiKey: 'sekrit', superagent: true, dshHome: tmpHome() })
      await vi.waitFor(() => { expect(route('/__dsh_a2a/superagent/deliverables', request({}, '127.0.0.1')).state.status).toBe(401) })
      const before = admitted()
      const touched: string[] = []
      const req = { ...proxied({ 'sec-fetch-site': 'cross-site' }), method: 'POST', url: '/__dsh_a2a/superagent/deliverables' }
      // Any body read would subscribe to the request stream.
      Object.assign(req, { on: (event: string) => { touched.push(event); return req } })
      const res = route('/__dsh_a2a/superagent/deliverables', req)
      expect(res.state.status).toBe(403)
      expect(res.state.body).toContain('untrusted origin')
      expect(touched).toEqual([])
      expect(admitted()).toBe(before)
      await ctx.fiber.dispose()
    })

    it('5c. #790: with apiKey set and no host Connection (or one that throws), a browser login is refused', async () => {
      for (const mode of ['none', 'throws'] as const) {
        const { ctx, state } = await mountWithConnection({ apiKey: 'sekrit' }, mode)
        const res = state(proxied())
        expect(res.state.status).toBe(401)
        expect(res.state.body).not.toContain('fixture-provider-error')
        expect(state(proxied({ 'x-api-key': 'sekrit' })).state.status).toBe(200)
        vi.restoreAllMocks()
        await ctx.fiber.dispose()
      }
    })

    it('6. no host Connection, or one that throws, fails closed', async () => {
      for (const mode of ['none', 'throws'] as const) {
        const { ctx, state } = await mountWithConnection({}, mode)
        const res = state(proxied())
        expect(res.state.status).toBe(403)
        expect(res.state.body).not.toContain('fixture-provider-error')
        // Plain loopback keeps working without the host service.
        expect(state(request({}, '127.0.0.1')).state.status).toBe(200)
        vi.restoreAllMocks()
        await ctx.fiber.dispose()
      }
    })

    it('7. #1450: on DSH 0.3.0, where each login has a Peer of its own, the owner\'s browser passes, an API client and a guest do not', async () => {
      const ctx = new Context(), routes: { path: string; handler: (req: FakeReq, res: FakeRes) => void }[] = []
      for (const service of [SystemPrompt, ToolRuntime, TimerService]) await ctx.plugin(service as never)
      const openDirectory = await mockSignInOf030(ctx)
      ctx.provide('webServer', { register: (route: typeof routes[number]) => { routes.push(route); return () => {} } } as never)
      // As a plugin of the host's, which may use only what it asked for.
      const plugin = await ctx.plugin({ name: 'a2a', inject: ['tools', 'timer', 'systemPrompt', 'webServer'], apply: (inner: Context) => { apply(inner, makeConfig({ sessionNodes: true, apiKey: 'sekrit' })) } })
      const state = (headers: Record<string, string>): number | undefined => {
        const res = fakeResponse()
        routes.find(route => route.path === '/__dsh_a2a/state')!.handler(proxied(headers), res)
        return res.state.status
      }
      const proof = (): unknown => browserOwnerProof(undefined, { headers: { cookie: mockGuiLogin().Cookie } })
      // The directory may open after the plugin has the rest of the sign-in; till then nobody is known to be the owner.
      await vi.waitFor(() => { expect(proof()).toMatchObject({ ok: false, status: 403 }) })
      openDirectory()
      await vi.waitFor(() => { expect(state({})).toBe(200) })
      expect([{ cookie: 'fixture-api-operator=1' }, { cookie: 'fixture-guest=1' }, { cookie: '' }].map(state)).toEqual([401, 401, 401])
      // Unloaded, the plugin keeps nothing of the host's sign-in.
      await plugin.dispose()
      expect(JSON.stringify(proof())).toContain('宿主没有 Connection 服务')
      await ctx.fiber.dispose()
    })
  })

  it('guards join and leave with the same rule over real HTTP', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    apply(ctx, makeConfig({ sessionNodes: true, apiKey: 'sekrit', dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    const denied = await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    expect(denied.status).toBe(401)
    const allowed = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/join`, {
      method: 'POST',
      headers: { 'X-API-Key': 'sekrit' },
      body: JSON.stringify({ id: 'agent-1' }),
    })
    await expect(allowed.json()).resolves.toMatchObject({ id: 'agent-1' })
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`, { headers: { 'X-API-Key': 'sekrit' } })).json() as { sessions: { joined: boolean }[] }
    expect(state.sessions[0]?.joined).toBe(true)
    await ctx.fiber.dispose()
  })
})

describe('a2a plugin module surface', () => {
  it('materializes every default', () => {
    const resolved = ConfigSchema({} as never)
    expect(resolved).toEqual({
      rejectProxiedLoopbackControl: false,
      apiKey: '',
      session: '',
      asyncNudgeDelayMs: 120_000,
      targetQueueCap: 3,
      taskStaleTtlMs: 86_400_000,
      team: 'dsh',
      announce: false,
      isolated: false,
      forwardDirect: true,
      forwardDirectScopeHint: false,
      receiptBypassProgressMax: 20,
      receiptBypassProgressIntervalMs: 60_000,
      receiptBypassAttentionMax: 20,
      agentName: 'DeepSeek Harness A2A node',
      peers: [],
      delegates: [],
      sessionNodes: true,
      wakeJoinedOnBoot: false,
      wakePrewarmDelayMs: 10_000,
      wakePrewarmQuietMs: 5_000,
      wakeBootStaggerMs: 3_000,
      wakeReconcile: true,
      wakeReconcileIntervalMs: 60_000,
      wakeReconcileBackoffBaseMs: 5_000,
      wakeReconcileMaxBackoffMs: 600_000,
      wakeExcludeSessions: [],
      sessionLogWarnMiB: 50,
      sessionLogTotalWarnMiB: 100,
      wakeMaxLogMiB: 50,
      wakeOverLimitPolicy: 'queue',
      wakeMaxConcurrent: 1,
      wakeMemoryBudgetMiB: computeDefaultWakeMemoryBudgetMiB(totalmem(), getHeapStatistics().heap_size_limit),
      parkedFollowupGraceMs: 60_000,
      gateAgentLessCalls: 'audit',
      settlementAuth: 'observe',
      seatNames: {},
      teamScope: true,
      // S5 (owner directive 2026-10-20): info-plane tools disclose
      // joined-team info only; default-on like phase-2 teamScopeRouting.
      teamScope: true,
      peerAllowlist: [],
      referralLearning: true,
      // gh#9+gh#10 OriginClaim window: closed by default since #64 step 1 (2026-11-17).
      originClaimWindow: false,
      // OriginClaim audience binding: unbound window open, no extra audiences.
      originClaimUnboundWindow: true,
      // #1477 C-min: pinned-key verification for paired hosts, off by default (O5 A).
      originClaimPinnedKeys: false,
      canvasLegacyBareMembers: true,
      originClaimAudiences: [],
      linkKeys: {},
      originClaimUrl: '',
      // #787: per-peer OriginClaim addresses; empty keeps the global originClaimUrl for every peer.
      originClaimByPeer: {},
      // #19 D2: card-face excerpt exposure (owner-level; default full).
      exposureExcerpt: 'full',
      stateColdRowsTtlMs: 5_000,
      superagent: true,
      // #967 G2/G3, default on since #967 S1: content-hash-bound structured owner consent gate.
      superagentProgressiveDisclosure: false,
      pairReceiverAutoAdmit: false,
      superagentStructuredConsent: true,
      cardCacheTtlMs: 60_000,
      cardCacheNegativeTtlMs: 30_000,
      remoteRowsTtlMs: 15_000,
      dshHome: '',
      cardTtlMs: 172_800_000,
      flushTimeoutMs: 300_000,
      routeTimeoutMs: 1_800_000,
      // #961 S1: the resident team-role system-prompt section is opt-in.
      superagentTeamRoleInPrompt: false,
      // #1308: the team state document's keep window.
      superagentStateKeepDays: 2,
      superagentTicketDirRetire: 'report',
      superagentTicketDirPurge: 'report',
      superagentMemberSessionResetEnabled: false,
      superagentMemberSessionResetExecute: false,
      superagentMemberSessionResetLogMiB: 0,
      superagentMemberSessionResetMaxAgeHours: 0,
      superagentIdleUnload: true,
      superagentIdleUnloadMinutes: 15,
      // #1408: a team handover does not wake a cold joined seat unless the host opts in.
      superagentWakeColdMembers: false,
    })
  })
})

describe('a2a plugin outbound tools', () => {
  it('executes a2a_route with the configured budget and renders both outcomes', async () => {
    const peer = await mountPeerNode()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: [peer.baseUrl], dshHome: tmpHome() }))
    const route: ToolDefinition | undefined = ctx.tools.get('a2a_route')
    expect(route?.timeoutMs).toBe(60_000)
    await expect(route?.execute({ team: 'dsh', message: 'q' }, runContext())).resolves.toMatchObject({
      ok: true,
      team: 'dsh',
      reply: 'peer node replied',
    })
    const okRender = route?.output.render({}, {
      ok: true, team: 'research', reply: 'reply body', task_id: 'task-1', context_id: 'ctx-1', task_status: 'TASK_STATE_COMPLETED',
    }) ?? []
    expect(okRender).toEqual([{
      type: 'text',
      text: 'Team research replied (task task-1, status TASK_STATE_COMPLETED, context ctx-1):\nreply body',
    }])
    const errorRender = route?.output.render({}, { ok: false, error: 'peer down', code: -32000 }) ?? []
    expect(errorRender).toEqual([{ type: 'text', text: 'A2A route failed (code -32000): peer down' }])
    const codelessRender = route?.output.render({}, { ok: false, error: 'boom' }) ?? []
    expect(codelessRender).toEqual([{ type: 'text', text: 'A2A route failed: boom' }])
    expect(route?.presentCall?.({ team: 'research', message: 'm' })).toEqual({ card: 'generic', title: 'A2A route → research', kind: 'other', rawInput: { team: 'research', message: 'm' } })
    await ctx.fiber.dispose()
    await peer.dispose()
  })

  it('renders the a2a_teams listing with activity excerpts', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig())
    const teams = ctx.tools.get('a2a_teams')
    const empty = teams?.output.render({}, { ok: true, teams: [] }) ?? []
    expect(empty).toEqual([{ type: 'text', text: 'No A2A teams are currently reachable.' }])
    const listed = teams?.output.render({}, {
      ok: true,
      teams: [
        { team: 'dsh', session: 'this-host', name: 'Home', description: '', local: true },
        { team: 'dsh', session: 'peer-a', name: 'Peer A', description: '' },
        { team: 'dsh/abcd1234', session: 'peer-a', name: 'Porting', description: 'porting the parser' },
      ],
    }) ?? []
    expect(listed).toEqual([{
      type: 'text',
      text: '- dsh [this host] (Home)\n- dsh (Peer A)\n- dsh/abcd1234 (Porting) — porting the parser',
    }])
    await ctx.fiber.dispose()
  })

  it('renders the a2a_probe report with a health summary and per-peer rows', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig())
    const probe = ctx.tools.get('a2a_probe')
    const empty = probe?.output.render({}, { ok: true, results: [] }) ?? []
    expect(empty).toEqual([{ type: 'text', text: 'No peers are tracked; add seeds or let referrals arrive.' }])
    const mixed = probe?.output.render({}, {
      ok: true,
      results: [
        { url: 'http://peer:1', reachable: true, ms: 42, team: 'dsh' },
        { url: 'http://gone:1', reachable: false, ms: 3, error: 'unreachable: ECONNREFUSED' },
      ],
    }) ?? []
    expect(mixed).toEqual([{
      type: 'text',
      text: [
        'Fleet probe (2): 1 reachable, 1 down',
        '  ✓ http://peer:1 (team dsh, 42ms)',
        '  ✗ http://gone:1 (unreachable: ECONNREFUSED)',
      ].join('\n'),
    }])
    // #61/#63: a slow peer is still reachable; the summary counts it and its row is marked.
    const slow = probe?.output.render({}, {
      ok: true,
      results: [
        { url: 'http://peer:1', reachable: true, verdict: 'reachable', ms: 42, team: 'dsh' },
        { url: 'http://lag:1', reachable: true, verdict: 'slow', ms: 2400, team: 'dsh' },
        { url: 'http://bad:1', reachable: false, verdict: 'rejected', ms: 5, error: 'rejected: expired card' },
      ],
    }) ?? []
    expect(slow).toEqual([{
      type: 'text',
      text: [
        'Fleet probe (3): 2 reachable (1 slow), 1 down',
        '  ✓ http://peer:1 (team dsh, 42ms)',
        '  ~ http://lag:1 (team dsh, 2400ms, slow)',
        '  ✗ http://bad:1 (rejected: expired card)',
      ].join('\n'),
    }])
    await ctx.fiber.dispose()
  })

  it('renders the a2a_tasks ledger in tiers: owed ages, follow-up contexts, dead-letters, archive', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig())
    const tasks = ctx.tools.get('a2a_tasks')
    const empty = tasks?.output.render({}, { ok: true, tasks: [], archive: [], archivedTotal: 0 }) ?? []
    expect(empty).toEqual([{ type: 'text', text: 'No routed tasks are owed a receipt.' }])
    const now = Date.now()
    const listed = tasks?.output.render({}, {
      ok: true,
      tasks: [
        { taskId: 'direct-aa', team: 'research', peer: 'http://peer:1', startedAt: now - 2 * 60_000, contextId: 'ctx-1', status: 'pending' },
        { taskId: 'direct-cc', team: 'research', peer: 'http://peer:2', startedAt: now - 2 * 60 * 60_000, contextId: 'ctx-2', status: 'pending' },
        { taskId: 'direct-dd', team: 'dsh', peer: 'local', startedAt: now - 25 * 60 * 60_000, status: 'dead', deadAt: now - 60_000 },
      ],
      archive: [
        { taskId: 'direct-bb', team: 'dsh', startedAt: now - 4 * 60_000, resolvedAt: now - 60_000, summary: 'tests green' },
      ],
      archivedTotal: 7,
    }) ?? []
    expect(listed).toEqual([{
      type: 'text',
      text: [
        'Owed receipts:',
        '  - direct-aa → research (via http://peer:1), waiting 2m, follow-up context ctx-1',
        // C split: the 2h-old row is conversational noise — counted, not listed.
        'Delivered conversationally without a formal receipt (1) — not debts; they auto-dead-letter at the stale TTL.',
        'Dead-lettered (auto-flagged past the stale TTL; a revived target can still settle with a late receipt):',
        '  - direct-dd → dsh (via this host), dispatched 25h ago',
        'Archived (7), most recent first:',
        '  - direct-bb → dsh: after 3m, tests green',
        '  (+6 older not shown)',
      ].join('\n'),
    }])
    await ctx.fiber.dispose()
  })

})

describe('a2a persisted join intent', () => {
  it('remounts a joined session team when its agent is recreated', async () => {
    const home = tmpHome()
    const { ctx, agents, port } = await mountJoinHarness({ announce: true, dshHome: home })
    const first = replyingAgent(ctx)
    agents.agent = first
    ctx.emit('agent/created', { agent: first })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    // Disposal unmounts the runtime node but keeps the intent: the team is
    // still advertised — as COLD (its routes are wake-on-route's to honor),
    // which is what keeps it discoverable cross-node while asleep.
    ctx.emit('agent/disposed', { agent: first })
    const afterDispose = JSON.parse(await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).text()) as {
      sessionTeams: { team: string; description: string }[]
    }
    expect(afterDispose.sessionTeams).toEqual([{ team: 'dsh/agent-1', name: 'sess-1-agent-1', description: 'cold — not loaded; routing here wakes the session' }])
    // The agent comes back: the intent remounts the node and its card team
    // goes live again.
    const second = replyingAgent(ctx)
    agents.agent = second
    ctx.emit('agent/created', { agent: second })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { team: string }[]
    }
    expect(card.sessionTeams).toEqual([{ team: 'dsh/agent-1', name: 'sess-1-agent-1', description: 'no activity yet' }])
    // The recreated session dispatches direct routes on its team.
    const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh/agent-1', message: 'remounted?' }),
    })
    await expect(response.json()).resolves.toMatchObject({ routed: true, result: { text: 'peer node replied' } })
    expect(second.steer).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('leave removes the intent — no remount on agent recreation', async () => {
    const { ctx, agents, port, home } = await mountJoinHarness({ announce: true })
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    await postJson(port, '/__dsh_a2a/leave', { id: 'agent-1' })
    ctx.emit('agent/disposed', { agent: session })
    const second = replyingAgent(ctx)
    agents.agent = second
    ctx.emit('agent/created', { agent: second })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).text()
    expect(card).not.toContain('sessionTeams')
    await ctx.fiber.dispose()
  })
})

describe('#1420 host retirement scheduling', () => {
  it('runs after ten minutes, at hourly ticks, and stops on unload', async () => {
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const pass = vi.spyOn(TicketDirRetirer.prototype, 'pass').mockResolvedValue(undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      apply(ctx, makeConfig({ superagent: true, superagentTicketDirRetire: 'report', superagentTicketDirPurge: 'report' }))
      expect(pass).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
      expect(pass).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(pass).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(50 * 60_000 - 1)
      expect(pass).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(pass).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(pass).toHaveBeenCalledTimes(3)
      await ctx.fiber.dispose()
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(pass).toHaveBeenCalledTimes(3)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
      pass.mockRestore()
    }
  }, 60_000)

  it('suppresses overlapping scheduled passes in the real host and starts a fresh pass on the next hourly tick', async () => {
    const ctx = new Context()
    cleanupBeforeTempDirs(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    const gate = Promise.withResolvers<unknown[]>()
    let catalogCalls = 0
    ctx.provide('schedule' as never)
    ctx.set('schedule' as never, {
      catalog: () => {
        catalogCalls += 1
        return catalogCalls === 1 ? gate.promise : Promise.resolve([])
      },
    } as never)
    const spy = vi.spyOn(TicketDirRetirer.prototype, 'pass')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      apply(ctx, makeConfig({ superagent: true, superagentTicketDirRetire: 'report', superagentTicketDirPurge: 'report' }))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(spy).toHaveBeenCalledTimes(1)
      // Wait for real pass() to reach schedule.catalog() and suspend on the gate.
      await vi.waitFor(() => { expect(catalogCalls).toBe(1) })
      // Two hourly ticks fire while pass 1 is still in-flight: both coalesce onto the running pass.
      await vi.advanceTimersByTimeAsync(50 * 60_000)
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(spy).toHaveBeenCalledTimes(3)
      expect(catalogCalls).toBe(1)
      // Let pass 1 finish; the next hourly tick starts a fresh pass 2.
      gate.resolve([])
      await spy.mock.results[0]!.value
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(spy).toHaveBeenCalledTimes(4)
      await vi.waitFor(() => { expect(catalogCalls).toBe(2) })
      await spy.mock.results[3]!.value
      await ctx.fiber.dispose()
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(catalogCalls).toBe(2)
    } finally {
      gate.resolve([])
      await ctx.fiber.dispose()
      vi.useRealTimers()
      spy.mockRestore()
    }
  }, 60_000)

  it('schedules no pass and omits admin ticketDirs when superagentTicketDirRetire is off, and exposes ticketDirs when enabled', async () => {
    const offCtx = new Context()
    cleanupBeforeTempDirs(() => offCtx.fiber.dispose())
    await offCtx.plugin(SystemPrompt)
    await offCtx.plugin(ToolRuntime)
    await offCtx.plugin(TimerService)
    await offCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const pass = vi.spyOn(TicketDirRetirer.prototype, 'pass').mockResolvedValue(undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      apply(offCtx, makeConfig({ sessionNodes: true, superagent: true, superagentTicketDirRetire: 'off', superagentTicketDirPurge: 'act' }))
      await vi.advanceTimersByTimeAsync(70 * 60_000)
      expect(pass).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      pass.mockRestore()
    }
    const offPort = (offCtx as unknown as { webServer: WebServer }).webServer.port
    const offState = await (await globalThis.fetch(`http://127.0.0.1:${String(offPort)}/__dsh_a2a/state`)).json() as Record<string, unknown>
    expect('ticketDirs' in offState).toBe(false)
    await offCtx.fiber.dispose()

    const onCtx = new Context()
    cleanupBeforeTempDirs(() => onCtx.fiber.dispose())
    await onCtx.plugin(SystemPrompt)
    await onCtx.plugin(ToolRuntime)
    await onCtx.plugin(TimerService)
    await onCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(onCtx, makeConfig({ sessionNodes: true, superagent: true, superagentTicketDirRetire: 'report', superagentTicketDirPurge: 'report' }))
    const onPort = (onCtx as unknown as { webServer: WebServer }).webServer.port
    const onState = await (await globalThis.fetch(`http://127.0.0.1:${String(onPort)}/__dsh_a2a/state`)).json() as {
      ticketDirs?: { mode: string; retiredToday: number; purge?: { mode: string; purgedToday: number; freedBytesToday: number } }
    }
    expect(onState.ticketDirs).toEqual({
      mode: 'report', retiredToday: 0,
      purge: { mode: 'report', purgedToday: 0, freedBytesToday: 0 },
    })
    await onCtx.fiber.dispose()
  }, 60_000)
})

describe('a2a schedule seam', () => {
  it('fails closed when the timer service is gone during teardown', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.fiber.dispose()
    // After disposal the timer service rejects arming: the seam returns a
    // no-op disposer instead of throwing into the teardown path.
    const schedule: A2aSchedule = (callback, delayMs) => {
      try {
        return ctx.timer.timeout(callback, delayMs)
      } catch {
        return () => {}
      }
    }
    let fired = false
    schedule(() => { fired = true }, 1)()
    expect(fired).toBe(false)
  })
})

describe('a2a loader-settled card route', () => {
  it('defers the direct endpoint until the loader tree settles', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeLoaderService)
    const loader = ctx.get('loader') as unknown as FakeLoaderService
    apply(ctx, makeConfig({ dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const probe = globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team: 'dsh', message: 'q' }),
    })
    loader.settle()
    const response = await probe
    await expect(response.json()).resolves.toMatchObject({ error: 'No live DSH agent is available to accept this message.' })
    await ctx.fiber.dispose()
  })
})

describe('a2a removal-regression edges', () => {
  it('joins an unknown id with 404 and a non-string leave id with a quiet 200', async () => {
    const { ctx, port } = await mountJoinHarness()
    const unknown = await postJson(port, '/__dsh_a2a/join', { id: 'ghost' })
    expect(unknown.status).toBe(404)
    const badLeave = await postJson(port, '/__dsh_a2a/leave', { id: 7 })
    await expect(badLeave.json()).resolves.toMatchObject({ id: '' })
    await ctx.fiber.dispose()
  })

  it('answers 404 to a join body whose id is not a string', async () => {
    const { ctx, port } = await mountJoinHarness()
    const badId = await postJson(port, '/__dsh_a2a/join', { id: 7 })
    expect(badId.status).toBe(404)
    await ctx.fiber.dispose()
  })

  it('serves signed delegate records on the announced card', async () => {
    const { ctx, agents, port, home } = await mountJoinHarness({ announce: true, delegates: [{ name: 'solo', url: 'http://10.0.0.2:1', publicKey: '' }] })
    agents.agent = makeAgent()
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      records: { type: string; name: string }[]
    }
    expect(card.records).toEqual([{ type: 'delegate', name: 'solo', url: 'http://10.0.0.2:1' }])
    await ctx.fiber.dispose()
  })

  it('remounts on plugin remount over a persisted intent', async () => {
    const home = tmpHome()
    const first = await mountJoinHarness({ dshHome: home })
    const session = replyingAgent(first.ctx)
    first.agents.agent = session
    first.ctx.emit('agent/created', { agent: session })
    await postJson(first.port, '/__dsh_a2a/join', { id: 'agent-1' })
    await first.ctx.fiber.dispose()
    // A fresh plugin over the same home and a pre-live session remounts.
    const second = await mountJoinHarness({ dshHome: home })
    const revived = replyingAgent(second.ctx)
    second.agents.agent = revived
    second.ctx.emit('agent/created', { agent: revived })
    const state = await (await globalThis.fetch(`http://127.0.0.1:${String(second.port)}/__dsh_a2a/state`)).json() as { sessions: { joined: boolean }[] }
    expect(state.sessions[0]?.joined).toBe(true)
    await second.ctx.fiber.dispose()
  })

  it('derives the description from the newest text, filtering holes and non-text blocks', async () => {
    const { ctx, agents, port, home } = await mountJoinHarness({ announce: true })
    const session = replyingAgent(ctx)
    ;(session.session.events as unknown[]).push(
      { type: 'user/message', data: { content: [{ type: 'tool-call', id: 't', name: 'n', arguments: '' } as never], source: { kind: 'user' } } },
      undefined,
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '  ported   the parser   already  ' }] } } },
      { type: 'turn/start', data: {} },
    )
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { description: string }[]
    }
    expect(card.sessionTeams[0]?.description).toBe('ported the parser already')
    await ctx.fiber.dispose()
  })

  it('bounds the recent-activity scan for textless huge logs (memoized, no full walk)', async () => {
    const { ctx, agents, port, home } = await mountJoinHarness({ announce: true })
    const session = replyingAgent(ctx)
    // 5000 non-text events: the backward scan must stop at its limit and
    // answer the placeholder, then the memo serves repeats.
    const filler = { type: 'turn/start', data: {} }
    ;(session.session.events as unknown[]).push(...Array.from({ length: 5_000 }, () => filler))
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const readCard = async (): Promise<string> => (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).text()
    await expect(readCard()).resolves.toContain('no activity yet')
    // A text landing in the tail window invalidates the memo on the next serve.
    ;(session.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'fresh tail text' }] } } })
    await expect(readCard()).resolves.toContain('fresh tail text')
    await ctx.fiber.dispose()
  })

  it('serves the memoized description when the log has not grown', async () => {
    const { ctx, agents, port, home } = await mountJoinHarness({ announce: true })
    const session = replyingAgent(ctx)
    ;(session.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'stable line' }] } } })
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const readCard = async (): Promise<{ sessionTeams: { description: string }[] }> =>
      await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as { sessionTeams: { description: string }[] }
    const first = await readCard()
    expect(first.sessionTeams[0]?.description).toBe('stable line')
    const second = await readCard()
    expect(second.sessionTeams[0]?.description).toBe('stable line')
    await ctx.fiber.dispose()
  })

  it('reports unproved followup rejection as acceptance unknown without asserting insertion', async () => {
    const { ctx, agents, port } = await mountJoinHarness()
    try {
      const session = makeAgent()
      session.steer = vi.fn(() => { throw new Error('inbox closed') })
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      const response = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        headers: { Connection: 'close' },
        body: JSON.stringify({ team: 'dsh', message: 'q' }),
      })
      await expect(response.json()).resolves.toMatchObject({ error:'接纳状态未知，请用原 task id 对账，不要换 id 重派',acceptance:'unknown' })
    } finally { await ctx.fiber.dispose() }
  }, 15_000)
})

describe('a2a node facts title source', () => {
  /** Fake session-title service: a fixed snapshot for any session, counting calls. */
  class FakeSessionTitleService extends Service {
    calls = 0

    constructor(ctx: Context) {
      super(ctx, 'sessionTitle')
    }

    get(): { title: string } {
      this.calls += 1
      return { title: 'Parser porting session' }
    }
  }

  it('uses the session title as the node fact name when the title service is composed', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeSessionTitleService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const home = tmpHome()
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { name: string }[]
    }
    expect(card.sessionTeams[0]?.name).toBe('Parser porting session')
    await ctx.fiber.dispose()
  })

  it('peer boundary model: a legacy prewarm probe title falls back to the seat label', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    // The frozen historical residue: the pre-0.5.45 prewarm steered this
    // exact message into cold sessions, and the session-title service
    // derived those seats' titles from it — permanently for seats that
    // never chatted since. The display layer must never surface it as the
    // node name; the stable seat label shows instead (pure presentation —
    // the stored title value is untouched).
    class LegacyProbeTitleService extends Service {
      get(): { title: string } {
        return { title: '[prewarm] 请回复 ok。' }
      }
    }
    await ctx.plugin(LegacyProbeTitleService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const home = tmpHome()
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as {
      sessionTeams: { name: string }[]
    }
    expect(card.sessionTeams[0]?.name).toBeDefined()
    expect(card.sessionTeams[0]?.name).not.toContain('[prewarm]')
    expect(card.sessionTeams[0]?.name.length).toBeGreaterThan(0)
    await ctx.fiber.dispose()
  })

  it('memoizes the title per agent: the title service is derived once per log state', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    await ctx.plugin(FakeSessionTitleService)
    const title = ctx.get('sessionTitle') as unknown as FakeSessionTitleService
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const home = tmpHome()
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const readCard = async (): Promise<{ sessionTeams: { name: string }[] }> =>
      await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as { sessionTeams: { name: string }[] }
    await readCard()
    await readCard()
    // Two serves over an unchanged log: one derivation.
    expect(title.calls).toBe(1)
    // The log grows: the next serve re-derives the title.
    ;(session.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'new turn' }] } } })
    await readCard()
    expect(title.calls).toBe(2)
    await ctx.fiber.dispose()
  })

  it('does not pin a transient undefined title: the service is retried on the next serve', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    // The title service answers undefined once (cold wake), then the real title.
    let answer: string | undefined = undefined
    class FlakyTitleService extends Service {
      calls = 0
      constructor(ctx2: Context) { super(ctx2, 'sessionTitle') }
      get(): { title?: string } {
        this.calls += 1
        const t = answer
        return t === undefined ? {} : { title: t }
      }
    }
    await ctx.plugin(FlakyTitleService)
    const flaky = ctx.get('sessionTitle') as unknown as FlakyTitleService
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const home = tmpHome()
    apply(ctx, makeConfig({ sessionNodes: true, announce: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const session = replyingAgent(ctx)
    agents.agent = session
    ctx.emit('agent/created', { agent: session })
    await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
    const readCard = async (): Promise<{ sessionTeams: { name: string }[] }> =>
      await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as { sessionTeams: { name: string }[] }
    await readCard()
    // 0.6.23: each enveloped serve ALSO performs one verification self-fetch
    // (plain minimal GET), which re-derives session facts — the title
    // service is consulted twice per enveloped read.
    expect(flaky.calls).toBe(2)
    // The service recovers: the unchanged log still re-reads (undefined is
    // never pinned), so the next serve carries the real title.
    answer = 'Recovered title'
    const second = await readCard()
    expect(second.sessionTeams[0]?.name).toBe('Recovered title')
    // Third read's verification self-fetch may hit the card cache warm —
    // the count is either 3 or 4; the recovery assertion above is the point.
    expect(flaky.calls).toBeGreaterThanOrEqual(3)
    await ctx.fiber.dispose()
  })
})

describe('a2a plugin archive pruning (archived sessions leave the network)', () => {
  const archivedId = 'session-archiv01-0000-0000-0000-000000000000'
  const writeJoined = (home: string, ids: string[]): void => {
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ids }))
  }
  const readJoined = (home: string): string[] =>
    JSON.parse(readFileSync(join(home, 'a2a', 'joined.json'), 'utf8')).sessions

  it('retains the join intent when the registry reports the session archived (3081 wake-defect fix)', async () => {
    const home = tmpHome()
    writeJoined(home, [archivedId])
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId(archivedId) } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    ctx.provide('workspaceRegistry', { archivedSessionIds: [archivedId] })
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    // Boot settlement no longer deletes the intent: the cold row is hidden
    // by the state filter, the durable joined.json keeps the id (a transient
    // archived window must not wipe the network posture), and the prune is
    // visible in the audit face.
    const state = await (await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')).json() as { sessions: unknown[]; registry: { teamAudit: Array<{ action: string; id: string }> } }
    expect(state.sessions).toEqual([])
    expect(readJoined(home)).toEqual([archivedId])
    expect(state.registry.teamAudit.some(entry => entry.action === 'archive-prune' && entry.id === archivedId)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('hides the row on state reads when the archive happens mid-session, but keeps the intent', async () => {
    const home = tmpHome()
    writeJoined(home, [archivedId])
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: { id: SessionId(archivedId) } }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    const archived: string[] = []
    ctx.provide('workspaceRegistry', { get archivedSessionIds(): readonly string[] { return archived } })
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const readState = async (): Promise<{ sessions: { id: string; live?: boolean }[] }> =>
      await (await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')).json() as { sessions: { id: string; live?: boolean }[] }
    // Before the archive the cold joined row is listed as usual.
    await expect(readState()).resolves.toMatchObject({ sessions: [{ id: archivedId, joined: true, live: false }] })
    // The registry flips mid-session; the next poll hides the row while the
    // durable intent survives (the transient window no longer prunes it).
    archived.push(archivedId)
    await expect(readState()).resolves.toMatchObject({ sessions: [] })
    expect(readJoined(home)).toEqual([archivedId])
    await ctx.fiber.dispose()
  })

  it('never lists an archived live session as a join-surface row, joined or not', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const session = replyingAgent(ctx)
    agents.agent = session
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: tmpHome() }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    ctx.emit('agent/created', { agent: session })
    const readState = async (): Promise<{ sessions: { id: string }[] }> =>
      await (await globalThis.fetch('http://127.0.0.1:' + String(port) + '/__dsh_a2a/state')).json() as { sessions: { id: string }[] }
    // A live, never-joined root lists as the join surface normally.
    await expect(readState()).resolves.toMatchObject({ sessions: [{ id: 'agent-1', live: true, joined: false }] })
    // The registry reports it archived mid-session: archive is closure, so
    // the panel must stop listing it within one poll — no join was ever
    // involved, only the listing filter stands.
    ctx.provide('workspaceRegistry', { archivedSessionIds: ['agent-1'] })
    await expect(readState()).resolves.toMatchObject({ sessions: [] })
    await ctx.fiber.dispose()
  })
  it('never wakes an archived cold target: the async route fails without materializing', async () => {
    const home = tmpHome()
    writeJoined(home, [archivedId])
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    // The registry mounts after apply: boot pruning saw no registry and
    // kept the intent, so only the route-time guard stands between the
    // archived id and a wake.
    ctx.provide('workspaceRegistry', { archivedSessionIds: [archivedId] })
    const resolveAgent = vi.fn(() => new Promise<unknown>(() => {}))
    ctx.provide('sessionController', { resolveAgent } as never)
    const route = ctx.tools.get('a2a_route')
    const result = await route?.execute({ team: 'dsh/archiv01', message: 'hello', async: true }, runContext()) as { ok: boolean; error?: string }
    // Archive is closure: the wake face is never asked to materialize the
    // session, and the route names the archive remedy — the old no-acceptor
    // text read as "no cold match" and misdirected a double-host diagnosis
    // (2026-09-01).
    expect(result.ok).toBe(false)
    expect(result.error).toContain('it is archived')
    expect(result.error).toContain('workspace archive')
    expect(result.error).not.toContain('no cold joined session matches')
    expect(resolveAgent).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('wake-face route error split (no-match vs no-face)', () => {
  // id8() strips the 'session-' prefix: this id's team is dsh/coldface.
  const coldFaceId = 'session-coldface-0000-0000-0000-000000000000'
  const mountCold = async (ids: string[]): Promise<{ ctx: Context; port: number }> => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ids }))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ sessionNodes: true, dshHome: home }))
    return { ctx, port: (ctx as unknown as { webServer: WebServer }).webServer.port }
  }
  const direct = async (port: number, team: string): Promise<{ error?: string }> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team, message: 'probe the error shape' }),
    })).json() as { error?: string }

  it('a cold joined team with NO wake face composed names the missing face (not "no cold match")', async () => {
    const { ctx, port } = await mountCold([coldFaceId])
    // Deliberately no sessionController: the post-4f00a8b82a deployments'
    // exact shape before this fix — a cold match exists, yet no wake can
    // ever succeed. The error must say so (the old single text blamed
    // "no cold match" and cost hours of double-host diagnosis).
    const result = await direct(port, 'dsh/coldface')
    expect(result.error).toContain('no wake face')
    expect(result.error).toContain('sessionController')
    expect(result.error).not.toContain('no cold joined session matches')
    await ctx.fiber.dispose()
  })

  it('a team with no cold match at all keeps the no-match text', async () => {
    const { ctx, port } = await mountCold([])
    const result = await direct(port, 'dsh/coldface')
    expect(result.error).toContain('no cold joined session matches')
    expect(result.error).not.toContain('no wake face')
    await ctx.fiber.dispose()
  })
})

describe('idempotency window observability (0.5.36)', () => {
  it('the state route exposes the idempotency aggregate; counters move on real traffic', async () => {
    const { ctx, port } = await mountJoinHarness()
    try {
      const fetchState = async () => (await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
        idempotency?: { window: number; cap: number; pending: number; settled: number; claimsFresh: number; replays: number; conflicts: number }
      }).idempotency
      // Fresh boot: empty window, zeroed cumulative counters.
      await expect(fetchState()).resolves.toMatchObject({
        window: 0, cap: 256, pending: 0, settled: 0, claimsFresh: 0, replays: 0, conflicts: 0,
      })
      const pinned = JSON.stringify({ team: 'dsh/agent-1', message: 'pin me', caller_session: 'sess-1', task_id: 'obs-task' })
      const p1 = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pinned })
      expect(p1.status).toBe(200)
      const p2 = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pinned })
      expect(p2.status).toBe(409)
      // Tampered payload on the same key: the conflict verdict counts too.
      const p3 = await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ team: 'dsh/agent-1', message: 'tampered payload', caller_session: 'sess-1', task_id: 'obs-task' }),
      })
      expect(p3.status).toBe(409)
      await expect(fetchState()).resolves.toMatchObject({
        window: 1, cap: 256, claimsFresh: 1, replays: 1, conflicts: 1,
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a2a_status carries the idempotency segment', async () => {
    const { ctx } = await mountJoinHarness()
    try {
      const status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as {
        ok: boolean
        idempotency?: { window: number; cap: number; pending: number; settled: number; claimsFresh: number; replays: number; conflicts: number }
      }
      expect(status.ok).toBe(true)
      expect(status.idempotency).toMatchObject({ window: 0, cap: 256, pending: 0, settled: 0, claimsFresh: 0, replays: 0, conflicts: 0 })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
