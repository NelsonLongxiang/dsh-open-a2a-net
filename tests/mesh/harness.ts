/**
 * Cross-machine mesh harness: N REAL plugin nodes over REAL HTTP, each with
 * its own DSH home (own Ed25519 node key, own peers.json), plus ghost-node
 * primitives for wire-level fault injection. A loopback mesh is faithful to
 * the cross-machine protocol path — separate homes, separate keys, real
 * signed cards, real sockets — which is exactly the depth the wire layer
 * (one node + fake or stubbed peers) cannot see. Layer contract:
 * docs/testing-layers.md.
 */
import { mkdtempSync, cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import * as net from 'node:net'
import { format } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { signCard, encodePublicKey } from '../../src/card.ts'
import { cliDepositActionPayload } from '../../src/cli-deposit.ts'
import type { A2aPeerCard } from '../../src/types.ts'
import { scopeKeyOf, type ToolSource } from '../../src/superagent/host/role-tools.ts'
import * as plugin from '../../src/index.ts'
import { apply, type Config } from '../../src/index.ts'

// DSH looks at every answer of a tool before the model gets it, and refuses it whole for a symbol key, an undefined value or
// what the tool's own schema does not allow. The cases call `execute` themselves, so the same look is taken there.
const { register } = ToolRuntime.prototype
ToolRuntime.prototype.register = function (tool) {
  return register.call(this, { ...tool, execute: async (args, exec) => {
    const value = await tool.execute(args, exec), wrong = validateJsonSchemaValue(tool.output.schema, value)
    if (wrong.length > 0) throw new Error(`DSH refuses this answer of ${tool.name}: ${wrong.join('; ')}`)
    return value
  } })
}

/** Fake agents registry: one recoverable root agent or none. */
export class FakeAgentsService extends Service {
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

export type ReplyFn = (message: string, caller: string) => string

export interface MeshNodeOptions extends Partial<Config> {
  /** Card name and default home/session/team label base. */
  name: string
  /** Distinct signed session label: two nodes sharing one label look like one identity to gossip. */
  session: string
  /** The process team this node publishes on its card. */
  team: string
  /** Seed peer base URLs (config-time; use reserved ports for mutual links). */
  peers?: string[]
  /** Listen host; use '0.0.0.0' when a test reaches this node under several loopback spellings. */
  host?: string
  /** Fixed listen port (pair with {@link reservePort} for mutual seeds). */
  port?: number
  /** Compute config fields (or wire peer fixtures) once WebServer binds its actual port, before `apply()` runs. */
  resolveConfig?: (port: number) => Partial<Config> | void
  /** Reuse a home directory (key + peers.json survive restarts). */
  home?: string
  /** This node's agent reply behavior; defaults to `ok from <name>: <message>`. */
  reply?: ReplyFn
  /** The fake agent's session id (default session-0123456789abcdef): two hosts need distinct ones to tell their sessions apart. */
  agentId?: string
  /** #306-era: record steers but never answer — inbound rows stay owed (queue caps, owed-state pins). */
  silent?: boolean
  /** Real lifecycle state for boot-only reminder tests; omitted preserves legacy fixture behavior. */
  initialStatus?: 'idle' | 'running'
  /** The tool registry the node runs on: {@link ToolsOf030} for a host on DSH 0.3.0. */
  Tools?: typeof ToolRuntime
  /** Mount the plugin as a host does; changed settings then reach it through {@link MeshNode.configure}. */
  asPlugin?: boolean
}

export interface MeshNode {
  name: string
  session: string
  team: string
  baseUrl: string
  port: number
  home: string
  ctx: Context
  agents: FakeAgentsService
  /** Swap the live agent's reply behavior after boot. */
  setReply(reply: ReplyFn): void
  /** Every steered payload this node's agent has received, in order. */
  steered: unknown[]
  /** What a host does about two seconds after its settings files changed: hand the plugin its configuration as it is now. */
  configure(changes: Partial<Config>): Promise<void>
  dispose(): Promise<void>
}

/** Fresh per-node DSH home so keygen and peers.json never touch the developer's home. */
/**
 * Environment for a spawned `a2a-net` CLI: the parent environment minus every `A2A_*` variable, plus the
 * test's own `A2A_CLI_HOME`. The CLI ranks `A2A_HOME` above its saved home and reads `A2A_KEY` /
 * `A2A_TOKEN` / `A2A_POCKET_TOKEN` from the environment, so an operator's exported values would send the
 * test's routes to their real host with their real credentials (#303).
 */
export function cliEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith('A2A_')) env[name] = value
  // Every identity names its harness; what the run of the tests itself was started from is not to count.
  return { ...env, A2A_HARNESS: 'script', ...extra, A2A_CLI_HOME: home }
}

export function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-a2a-mesh-'))
}

/**
 * Pre-create a node's Ed25519 key at the exact path announce reads, so a
 * test can know the node's public key BEFORE the delegating node boots
 * (zone delegation binds the delegate's key inside its own config).
 */
export function preseedNodeKey(home: string): string {
  const pemPath = join(home, 'a2a', 'node-key.pem')
  if (!existsSync(pemPath)) {
    const { privateKey } = generateKeyPairSync('ed25519')
    mkdirSync(dirname(pemPath), { recursive: true })
    writeFileSync(pemPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  }
  const privateKey = createPrivateKey(readFileSync(pemPath, 'utf8'))
  return encodePublicKey(createPublicKey(privateKey))
}

/** A tool-run context with an abort signal; pass the node's live agent when
 * the test exercises the caller-label/receipt contract (a route from a real
 * initiating session resolves a routable callback address). */
export function runContext(agent?: Agent): ToolRunContext {
  return { signal: new AbortController().signal, ...(agent !== undefined ? { agent } : {}) } as unknown as ToolRunContext
}

const RECENT_PORT_COOLDOWN_MS = 15_000
const RECENT_PORT_RETRY_LIMIT = 64
const BOOT_ADDRINUSE_DELAYS_MS = [25, 50, 100, 200, 400] as const
const recentReservedPorts = new Map<number, number>()

function pruneRecentPorts(now: number): void {
  for (const [port, until] of recentReservedPorts) {
    if (until <= now) recentReservedPorts.delete(port)
  }
}

/** True when an error (or its cause chain) is a TCP bind EADDRINUSE failure. */
export function isAddrInUseError(error: unknown): boolean {
  let cur: unknown = error
  for (let depth = 0; depth < 6 && cur !== null && cur !== undefined; depth += 1) {
    if (typeof cur === 'object') {
      const code = (cur as { code?: unknown }).code
      if (code === 'EADDRINUSE') return true
      const message = (cur as { message?: unknown }).message
      if (typeof message === 'string' && message.includes('EADDRINUSE')) return true
      cur = (cur as { cause?: unknown }).cause
      continue
    }
    if (typeof cur === 'string' && cur.includes('EADDRINUSE')) return true
    break
  }
  return false
}

/**
 * Below what any system gives out by itself (Linux from 32768, macOS and Windows from 49152): between the probe's end and
 * the host's start nobody is given such a port. Where a process begins is left to chance, so that two at once seldom meet.
 */
let nextPort = 20_000 + Math.floor(Math.random() * 12_000)

function bindProbeServer(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer(), at = nextPort
    nextPort = at < 31_999 ? at + 1 : 20_000
    // Windows keeps some ranges for itself (EACCES).
    probe.once('error', error => { if (isAddrInUseError(error) || (error as NodeJS.ErrnoException).code === 'EACCES') resolve(bindProbeServer()); else reject(error) })
    probe.listen(at, '127.0.0.1', () => {
      const address = probe.address() as net.AddressInfo
      resolve({ server: probe, port: address.port })
    })
  })
}

function closeProbeServer(server: net.Server): Promise<void> {
  return new Promise(resolve => {
    server.close(() => resolve())
  })
}

/**
 * Reserve `count` distinct ports simultaneously: all probe sockets stay bound until every
 * port is picked (preventing the OS from recycling a just-closed port within the same batch or
 * cooldown window), then every probe closes before returning.
 */
export async function reservePorts(count: number): Promise<number[]> {
  if (!Number.isInteger(count) || count < 0) throw new RangeError(`reservePorts: invalid count ${String(count)}`)
  if (count === 0) return []
  const now = Date.now()
  pruneRecentPorts(now)
  const held: net.Server[] = []
  const picked: number[] = []
  const batchSet = new Set<number>()
  try {
    let attempts = 0
    while (picked.length < count) {
      const { server, port } = await bindProbeServer()
      held.push(server)
      attempts += 1
      if (batchSet.has(port)) continue
      if (recentReservedPorts.has(port) && attempts < count + RECENT_PORT_RETRY_LIMIT) continue
      batchSet.add(port)
      picked.push(port)
    }
    const until = Date.now() + RECENT_PORT_COOLDOWN_MS
    for (const port of picked) recentReservedPorts.set(port, until)
    return picked
  } finally {
    await Promise.all(held.map(closeProbeServer))
  }
}

/** Reserve one port, deduplicated across the short cooldown window so sequential calls cannot collide. */
export async function reservePort(): Promise<number> {
  return (await reservePorts(1))[0]!
}

/**
 * Retry a multi-node fixture setup when an external process steals a pre-reserved port (`EADDRINUSE`).
 * Callers must dispose any partially booted nodes before letting `EADDRINUSE` escape.
 */
export async function bootWithRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn()
    } catch (error) {
      if (!isAddrInUseError(error) || attempt === maxAttempts) throw error
      lastError = error
    }
  }
  throw lastError
}

/** Extract comparable text from a steer payload (string or structured object). */
export function steerText(payload: unknown): string {
  return typeof payload === 'string' ? payload : JSON.stringify(payload)
}

/** Mesh-wide timing defaults: fast card-cache churn so fault and recovery windows stay short. */
const MESH_TIMING: Partial<Config> = {
  cardCacheTtlMs: 60,
  cardCacheNegativeTtlMs: 40,
  remoteRowsTtlMs: 100,
  routeTimeoutMs: 4_000,
  flushTimeoutMs: 4_000,
  superagentA2aPollSeconds: 0.2,
}

/**
 * Full parsed-config defaults (apply receives post-schema config; a plain
 * object must carry every defaulted field, mirroring wire/apply.spec.ts's
 * makeConfig) plus the mesh timing knobs. Scope defaults match production;
 * scope-off scenarios must set teamScope: false explicitly.
 */
function meshConfig(options: MeshNodeOptions): Config {
  return {
    apiKey: '',
    session: options.session,
    team: options.team,
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: true,
    forwardDirect: true,
    agentName: options.name,
    peers: options.peers ?? [],
    delegates: options.delegates ?? [],
    peerAllowlist: options.peerAllowlist ?? [],
    referralLearning: options.referralLearning ?? true,
    sessionNodes: options.sessionNodes ?? false,
    teamScope: options.teamScope ?? true,
    // #64 step 1: production closes the OriginClaim window by default; mesh fixtures post unsigned deliveries straight at
    // a node to play a caller, so they keep it open unless a test closes it (origin-claim-window.spec.ts pins closed).
    originClaimWindow: options.originClaimWindow ?? true,
    stateColdRowsTtlMs: options.stateColdRowsTtlMs ?? 5_000,
    cardCacheTtlMs: 60,
    cardCacheNegativeTtlMs: 40,
    remoteRowsTtlMs: 100,
    dshHome: options.home ?? tmpHome(),
    cardTtlMs: options.cardTtlMs ?? 172_800_000,
    ...MESH_TIMING,
    ...options,
  } as Config
}

/**
 * Start a Cordis `Context` with `SystemPrompt`, `ToolRuntime` and `WebServer`,
 * retrying transient `EADDRINUSE` with backoff when binding a fixed (`port !== 0`) listener.
 * Shared by `bootNode` and custom mesh fixtures (`mount` / `bootHost`), including same-port restarts.
 */
export async function bootWebServerContext(
  listen: { host?: string; port?: number } = {},
  extraPlugins?: (ctx: Context) => Promise<void>,
  Tools: typeof ToolRuntime = ToolRuntime,
): Promise<Context> {
  const fixedPort = listen.port !== undefined && listen.port !== 0
  const maxAttempts = fixedPort ? BOOT_ADDRINUSE_DELAYS_MS.length + 1 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidate = new Context()
    try {
      await candidate.plugin(SystemPrompt)
      await candidate.plugin(Tools)
      await candidate.plugin(WebServer, { host: listen.host ?? '127.0.0.1', port: listen.port ?? 0 })
      if (extraPlugins !== undefined) await extraPlugins(candidate)
      return candidate
    } catch (error) {
      await candidate.fiber.dispose().catch(() => {})
      if (!fixedPort || !isAddrInUseError(error) || attempt === maxAttempts) throw error
      await new Promise(resolve => setTimeout(resolve, BOOT_ADDRINUSE_DELAYS_MS[attempt - 1]))
    }
  }
  throw new Error('bootWebServerContext: unreachable')
}

/** Boot ONE real plugin node: full fiber, real web server, real announce key. */
export async function bootNode(options: MeshNodeOptions): Promise<MeshNode> {
  const home = options.home ?? tmpHome()
  const reply: ReplyFn = options.reply ?? ((message) => `ok from ${options.name}: ${message}`)
  const activeCtx = await bootWebServerContext({ host: options.host ?? '127.0.0.1', port: options.port ?? 0 }, undefined, options.Tools)
  cleanupBeforeTempDirs(() => activeCtx.fiber.dispose())
  await activeCtx.plugin(FakeAgentsService)
  const agents = activeCtx.get('agents') as unknown as FakeAgentsService
  const agent = {
    // A real-shaped session id: id8() strips the `session-` prefix and
    // slices 8 hex chars, so the published session team is `<team>/01234567`
    // — and `01234567` satisfies the routable-caller regex a bare word
    // like `agent-1` does not.
    id: SessionId(options.agentId ?? 'session-0123456789abcdef'),
    session: { events: [] as unknown[] },
    ...(options.initialStatus ? {status:options.initialStatus} : {}),
    steer: (payload: unknown) => {
      // #306: a real session logs the steered user message before its reply — the
      // attributed sync waiter reads the turn that consumed the task.
      const blocks = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
        ? (payload as { content: Array<{ type: string; text?: string }> }).content
        : [{ type: 'text', text: steerText(payload) }]
      agent.session.events.push({ type: 'user/message', data: { content: blocks } })
      const out = reply(steerText(payload), options.name)
      agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: out }] } } })
      activeCtx.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as Agent & { session: { events: unknown[] } }
  agents.agent = agent
  // The agent is live from boot (the session-node face tracks live roots via
  // this event); unjoined sessions stay network-invisible by design.
  activeCtx.emit('agent/created', { agent: agent as unknown as Agent })
  const steerCalls: unknown[] = []
  const originalSteer = agent.steer.bind(agent)
  // #306-era fixture honesty: with the default reply the target answers every steer, and its
  // auto-receipt settles the inbound rows on-chain (correctly). Queue-cap and work-status
  // cases pin the OWED state, so they boot silent: the steer is recorded, never answered.
  if (options.silent === true) {
    ;(agent as unknown as { steer: (payload: unknown) => void }).steer = (payload: unknown) => {
      steerCalls.push(payload)
    }
  } else {
    ;(agent as unknown as { steer: (payload: unknown) => void }).steer = (payload: unknown) => {
      steerCalls.push(payload)
      originalSteer(payload)
    }
  }
  // Most historical mesh cases script Agent.steer as their fake consumption seam.
  // followup defers that script to a next microtask; real FIFO/maintenance is tested by the host-loop fixture.
  // Readable durable-queue facade for reminder backpressure; ordinary scripted turns still consume at the next microtask.
  const pending: import('@deepseek-ai/dsh-llm').UserMessage[] = []
  ;(agent as any).inbox = {nextTurn:pending,nextStep:[],remove:(id:unknown)=>{const i=pending.findIndex(m=>m.id===id);if(i<0)return false;pending.splice(i,1);return true}}
  agent.followup = payload => {pending.push(payload);queueMicrotask(()=>{const i=pending.indexOf(payload);if(i<0)return;pending.splice(i,1);activeCtx.emit('agent/inbox/claimed',{agent,message:payload,turn:1});agent.steer(payload)})}
  const port = (activeCtx as unknown as { webServer: WebServer }).webServer.port
  const { agentId: _agentId, silent: _silent, Tools: _tools, asPlugin, resolveConfig, ...configOptions } = options
  void _agentId; void _tools
  const dynamicConfig = resolveConfig?.(port) ?? {}
  let config = meshConfig({ ...configOptions, ...dynamicConfig, home })
  const fiber = asPlugin === true ? activeCtx.plugin(plugin as never, config as never) : undefined
  if (fiber === undefined) apply(activeCtx, config); else await fiber
  return {
    name: options.name,
    session: options.session,
    team: options.team,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    port,
    home,
    ctx: activeCtx,
    agents,
    setReply(next: ReplyFn) {
      ;(agent as unknown as { steer: (payload: unknown) => void }).steer = (payload: unknown) => {
        steerCalls.push(payload)
        // #306: a real session logs the steered user message before its reply — the
        // attributed sync waiter reads the turn that consumed the task.
        const blocks = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
          ? (payload as { content: Array<{ type: string; text?: string }> }).content
          : [{ type: 'text', text: steerText(payload) }]
        agent.session.events.push({ type: 'user/message', data: { content: blocks } })
        const out = next(steerText(payload), options.name)
        agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: out }] } } })
        activeCtx.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
      }
    },
    steered: steerCalls,
    configure: async changes => {
      if (fiber === undefined) throw new Error('configure needs a node booted with asPlugin')
      config = { ...config, ...changes }
      fiber.update(config)
      await fiber
    },
    dispose: async () => {
      await activeCtx.fiber.dispose()
    },
  }
}

/** What the plugin warns of in its host's log from here on, a text each. */
export function warned(ctx: Context): string[] {
  const texts: string[] = []
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export: ({ name, type, args }: { name: string; type: string; args: unknown[] }) => { if (name === 'a2a' && type === 'warn') texts.push(format(...args)) } } as never)
  return texts
}

/** POST one JSON body to a node's route. */
export const postJson = (url: string, path: string, body: unknown): Promise<Response> =>
  globalThis.fetch(`${url}${path}`, { method: 'POST', body: JSON.stringify(body) })

/** Sign a `cli-deposit` `inbox`, `revoke` or `publish` request body with the handle's Ed25519 private key. */
export function signedCliDepositAction(
  key: KeyObject,
  action: 'inbox' | 'revoke' | 'publish',
  handle: string,
  extra: { readonly after_seq?: number; readonly ts?: number } = {},
): Record<string, unknown> {
  const ts = extra.ts ?? Date.now()
  const afterSeq = action === 'inbox' ? extra.after_seq : undefined
  const sig = sign(null, Buffer.from(cliDepositActionPayload(action, handle, ts, afterSeq)), key).toString('base64')
  return { action, handle, ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}), ts, sig }
}

/**
 * Ghost node: a raw HTTP server publishing one hand-crafted card at the
 * well-known URL. No fiber, no plugin — the wire-level fault injector for
 * cards that are genuinely signed but expired on the verifier's clock
 * (clock-skew surrogate), or signed-then-tampered (bad-signature path).
 */
export interface GhostNode {
  baseUrl: string
  port: number
  close(): Promise<void>
}

export async function ghostNode(card: A2aPeerCard | (() => A2aPeerCard), delayMs = 0): Promise<GhostNode> {
  const server: Server = createServer(async (req, res) => {
    if (req.url === '/.well-known/agent-card.json') {
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs)) // a slow peer (#61 probe verdict)
      const body = JSON.stringify(typeof card === 'function' ? card() : card)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo
      resolve(address.port)
    })
  })
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    port,
    close: () => new Promise((resolve, reject) => server.close(error => (error === undefined ? resolve() : reject(error)))),
  }
}

/** Craft a fully signed ghost card with caller-chosen core fields. */
export function craftCard(core: {
  name: string
  session: string
  team: string
  capabilities?: Record<string, boolean>
  expiresAt: number
}): { card: A2aPeerCard; publicKey: string } {
  const { privateKey } = generateKeyPairSync('ed25519')
  const card = signCard(
    {
      name: core.name,
      session: core.session,
      team: core.team,
      capabilities: core.capabilities ?? { route: true, async: true },
      expiresAt: core.expiresAt,
    },
    privateKey,
  )
  return { card, publicKey: card.publicKey }
}

/**
 * Explicit fake of Host Connection's admission contract. It is not a cookie implementation or real DSH login: callers
 * install it only in owned test contexts. No global fetch replacement or status-only authentication probe is used.
 */
export class MockGuiConnection extends Service {
  readonly browserPeer = { id: 'fixture-browser-owner' }
  readonly requests: Array<Pick<IncomingMessage, 'headers'>> = []
  constructor(ctx: Context, private readonly options: { origin?: string } = {}) { super(ctx, 'connection') }
  admit(request: Pick<IncomingMessage, 'headers'>): { peer: { id: string } } | { rejection: 401 | 403 } {
    this.requests.push(request)
    if (this.options.origin !== undefined) {
      const origin = new URL(this.options.origin)
      if (request.headers.host !== origin.host || (request.headers.origin !== undefined && request.headers.origin !== origin.origin)) return { rejection: 403 }
    }
    if (request.headers.cookie === 'dsh-auth-test=1') return { peer: this.browserPeer }
    if (request.headers.cookie === 'fixture-api-operator=1') return { peer: { id: 'fixture-api-operator' } }
    return { rejection: 401 }
  }
}

/**
 * Host Connection as DSH 0.3.0 has it (#1450): `admit` reaches the sign-in service through whoever calls it, and throws
 * for a caller that did not ask for that service; each browser login has a Peer of its own, which the device directory
 * knows; `browserPeer` is nobody's login. A sign-in plugin may also let in somebody who is not the owner.
 * @param name - what the sign-in service is called: from DSH 0.4.0 on with a colon.
 * @returns what opens the device directory, which may come up after the plugin.
 */
export async function mockSignInOf030(ctx: Context, name = 'connection.authentication'): Promise<() => void> {
  const owner = { kind: 'owner' }, api = { id: 'fixture-api-client', principal: owner }
  const logins = new Map([['dsh-auth-test=1', { id: 'fixture-login', principal: owner }], ['fixture-guest=1', { id: 'fixture-guest', principal: { kind: 'guest' } }], ['fixture-api-operator=1', api]])
  class SignIn extends Service {
    constructor(owner: Context) { super(owner, name as never) }
    authenticate(request: Pick<IncomingMessage, 'headers'>): { peer: { id: string } } | { rejection: 401 } {
      const peer = logins.get(request.headers.cookie ?? '')
      return peer === undefined ? { rejection: 401 } : { peer }
    }
  }
  class Connection extends Service {
    static override inject = [name]
    readonly browserPeer = { id: 'fixture-in-process' }
    readonly authentication: SignIn
    constructor(owner: Context) { super(owner, 'connection'); this.authentication = owner[name as never] }
    admit(request: Pick<IncomingMessage, 'headers'>): ReturnType<SignIn['authenticate']> { return this.authentication.authenticate(request) }
  }
  await ctx.plugin(SignIn)
  await ctx.plugin(Connection)
  return () => { ctx.provide('deviceHub' as never, { lookup: (peer: unknown) => peer === api ? undefined : { kind: 'desktop' } } as never) }
}

/**
 * The tool registry as DSH 0.3.0 has it (#1450), over the one the tests run on: it answers with the entries the model
 * sees, `run_code` alone for a scope in code mode, and hands what each scope has to its root registries, one to a scope.
 */
export class ToolsOf030 extends ToolRuntime {
  readonly inCodeMode = new Set<unknown>()
  readonly roots = new Map<object | undefined, object>()
  constructor(ctx: Context, config?: ConstructorParameters<typeof ToolRuntime>[1]) {
    super(ctx, config)
    Object.defineProperty(this, 'schemas', { value: undefined })
  }
  private program(scope?: object): readonly { readonly name: string }[] | undefined { return this.inCodeMode.has(scope) ? [{ name: 'run_code' }] : undefined }
  override get(name: string, scope?: object): ReturnType<ToolRuntime['get']> {
    const program = this.program(scope)
    return program === undefined ? super.get(name, scope) : program.find(entry => entry.name === name) as ReturnType<ToolRuntime['get']>
  }
  getAll(scope?: object): readonly { readonly name: string }[] { return this.program(scope) ?? ToolRuntime.prototype.schemas.call(this, scope) }
  setRoot(registry: { include(source: ToolSource): () => void }): void {
    const scope = scopeKeyOf(this.ctx)
    if (this.roots.has(scope)) throw new Error('Only one root tool registry may be installed in each scope')
    this.roots.set(scope, registry)
    registry.include({ get: (name, viewer) => super.get(name, viewer), getAll: viewer => ToolRuntime.prototype.schemas.call(this, viewer) })
  }
}

/** The credential sentinel understood only by an explicitly installed MockGuiConnection. Never a real browser cookie. */
export function mockGuiLogin(): { Cookie: string } { return { Cookie: 'dsh-auth-test=1' } }

/** The API-operator sentinel MockGuiConnection admits as a non-owner Peer (authenticated, but never the browser owner). */
export function mockApiLogin(): { Cookie: string } { return { Cookie: 'fixture-api-operator=1' } }
