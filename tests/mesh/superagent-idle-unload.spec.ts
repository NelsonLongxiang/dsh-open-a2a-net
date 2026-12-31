// @vitest-environment node
/**
 * #1488 (#990): a member the host unloaded for being idle, on the real plugin wiring. The plugin's own idle sweep unloads
 * it: a stand-in agent loop holds the lifecycle the sweep disposes, and a stand-in session controller is the host's wake
 * face. The member stays unloaded until work comes for it, and the work that comes wakes it and runs once.
 *
 * #1502: with a second member, the plugin's own wiring of `asleep` and `waking` into the team decides who is offered
 * the work, and the team's health says a wake the work needed and did not get.
 *
 * #990: the team's router and observer, and a session outside every team, sleep and are woken alike.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Routing and executor lifecycles only: a fixed capability read instead of an installed external CLI, as in superagent-host.spec.ts.
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return { ...actual, ensureTeamYglHome: async () => 'present', ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }) }
})
/** What each unload answered the sweep that asked for it. */
const released = vi.hoisted(() => [] as unknown[])
/** What asks V8 to collect: here it is only counted, and frees what the case says. */
const collect = vi.hoisted(() => ({ times: 0, frees: () => {}, result: undefined as undefined | { ok: true; beforeBytes: number; afterBytes: number; durationMs: number } | { ok: false; beforeBytes: number; durationMs: number; error: string } }))
vi.mock('../../src/wake-guard.ts', async importOriginal => ({ ...await importOriginal<typeof import('../../src/wake-guard.ts')>(), collectGarbage: () => { collect.times += 1; collect.frees(); return collect.result } }))
/** Whose last turns were kept when it was put to sleep: the events they were read from. */
const kept = vi.hoisted(() => [] as unknown[])
vi.mock('../../src/session-transcript.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/session-transcript.ts')>()
  return { ...actual, projectRecentTranscriptEvents: (...[events, limits]: Parameters<typeof actual.projectRecentTranscriptEvents>) => { kept.push(events); return actual.projectRecentTranscriptEvents(events, limits) } }
})
/** Once stopped, the next sweep never ends, and no other begins. One that fails does so once. */
const sweeps = vi.hoisted(() => ({
  stopped: false, fails: false, beforeRelease: undefined as undefined | ((id: string) => Promise<void>),
}))
/** How long a sweep that unloaded somebody waits before it has their memory given back; the product's is a second. */
const settle = vi.hoisted(() => ({ ms: 50 }))
vi.mock('../../src/superagent/host/member-idle-unload.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/member-idle-unload.ts')>()
  return {
    ...actual,
    // The sweep runs every 5 minutes; here every 50 ms, so a member past the threshold is unloaded at once.
    IDLE_UNLOAD_SWEEP_INTERVAL_MS: 50,
    // What is said to a sleeping member waits 30 seconds for its wake; here one.
    IDLE_UNLOAD_RESUME_TIMEOUT_MS: 1_000,
    // A sweep waits a minute for one unload; here a second.
    IDLE_UNLOAD_RELEASE_TIMEOUT_MS: 1_000,
    get IDLE_UNLOAD_SETTLE_MS() { return settle.ms },
    // A page's word that it holds a member open counts for three minutes; here for one second.
    OPEN_IN_PAGE_MS: 1_000,
    runIdleUnloadSweep: (deps: Parameters<typeof actual.runIdleUnloadSweep>[0]) => sweeps.fails ? (sweeps.fails = false, Promise.reject(new Error('disk full'))) : sweeps.stopped ? new Promise(() => {}) : actual.runIdleUnloadSweep({
      ...deps, release: async id => {
        if (sweeps.beforeRelease) await sweeps.beforeRelease(id)
        const out = await deps.release(id)
        released.push(out)
        return out
      },
    }),
  }
})
// The owner's releases are looked at once a minute; here every 50 ms.
vi.mock('../../src/user-session-release.ts', async importOriginal => ({ ...await importOriginal<typeof import('../../src/user-session-release.ts')>(), RELEASE_POLL_MS: 50 }))
import { AsyncLocalStorage } from 'node:async_hooks'
import { createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Service, symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as plugin from '../../src/index.ts'
import { apply, type Config } from '../../src/index.ts'
import { JOIN_CAP } from '../../src/joined-store.ts'
import { CanvasStore } from '../../src/canvas-store.ts'
import { signCard } from '../../src/card.ts'
import { CliDepositStore } from '../../src/cli-deposit.ts'
import type { DshHost } from '../../src/terminal/dsh.ts'
import type { TerminalDeps } from '../../src/terminal/service.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { RECEIPT_UNLOADED_RETRY_MS } from '../../src/receipt-outbox.ts'
import { REMINDER_MIN_MS, REMINDER_WARNING_MS } from '../../src/reconciliation-state.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { templatesQueue } from '../templates-queue.ts'
import { envelopeFor } from '../wire/envelope.ts'
import { MockGuiConnection, bootWebServerContext, mockGuiLogin, warned } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  /** Whose turn it is, as the host carries it into whatever the turn starts. */
  turn = new AsyncLocalStorage<Agent | undefined>()
  withoutInitiator<T>(operation: () => T): T { return this.turn.run(undefined, operation) }
  /** Subagents: the host lists them, and they are no roots. */
  subagents: Agent[] = []
  roots(): Agent[] { return [...this.map.values()] }
  list(): Agent[] { return [...this.map.values(), ...this.subagents] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) ?? this.subagents.find(agent => agent.id === id) }
}

interface TestAgent extends Agent { steered: string[]; mute?: boolean; host?: Context; status: string; session: { id: unknown; events: unknown[]; title: string; header?: { cwd: string } } }
/** What a node adds to the prompt of a session that carries it. */
const part = () => () => {}
function makeAgent(id: string, name: string): TestAgent {
  const agent = {
    id: SessionId(id), ctx: { of: id, get: (service: string) => service === 'systemPrompt' ? { section: part, context: part, variable: part } : undefined }, status: 'idle', session: { id: SessionId(id), events: [] as unknown[], title: name }, steered: [] as string[],
    inbox: { nextTurn: [], nextStep: [] },
    followup(message: unknown): void { queueMicrotask(() => { agent.host?.emit('agent/inbox/claimed', { agent, message, turn: 1 }); agent.steer(message) }) },
    steer(payload: unknown): void {
      const text = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
        ? ((payload as { content: Array<{ text?: string }> }).content.map(b => b.text ?? '').join(''))
        : String(payload)
      agent.steered.push(text)
      agent.session.events.push({ type: 'user/message', time: Date.now(), data: typeof payload === 'string' ? { content: [{ type: 'text', text }] } : payload })
      if (agent.mute !== true) agent.session.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: `noted by ${name}` }] } } })
      agent.host?.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as TestAgent
  return agent
}

const R_ID = 'session-a0000000aaaa1111', M_ID = 'session-b1111111bbbb2222', N_ID = 'session-c2222222cccc3333'
const O_ID = 'session-f6666666ffff7777', X_ID = 'session-a7777777bbbb8888', Y_ID = 'session-b8888888cccc9999'
const ASSIGNMENT = '[superagent assignment]'
const MiB = 1024 * 1024

interface MountOptions {
  setupTerminal?: (home: string) => void
  logBytes?: number; second?: 'loaded' | 'unloadable'; holdWake?: boolean; nativeTools?: boolean
  /** The teardown of every session, or of the one named, waits for `finishTeardown`. */
  holdTeardown?: boolean | string
  /** The host tells this plugin of a session it loads, and is done with loading it once `started` says so. */
  slowStart?: boolean
  /** The team has an observer. */
  observer?: boolean
  /** Two sessions outside the team, X and Y in this order, share the canvas `pair`. Where sessions have presets, X is a team builder. */
  pair?: boolean
  /** O is outside the team too, and first on that canvas. */
  first?: boolean
  /** The folder of a host that ran before: it is started again. */
  home?: string
  /** Who is loaded by the time that host starts this plugin; everybody, when it is left out. */
  loaded?: string[]
  /** What the host has stored; every session, when it is left out. */
  stored?: string[]
  /** The host has nothing that loads a session. */
  noWakeFace?: boolean
  /** The plugin has a life of its own on the host: `unplug` ends it, `restart` starts it anew, as a changed setting does. */
  asPlugin?: boolean
}

async function mount(extra: Partial<Config> = {}, opts: MountOptions = {}) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), 'sa-idle-unload-'))
  opts.setupTerminal?.(home)
  // The session logs as the host keeps them; only their size is read (the member's may be a large, sparse file).
  if (opts.home === undefined) for (const id of opts.stored ?? [R_ID, M_ID, N_ID, O_ID, X_ID, Y_ID]) {
    const dir = join(home, 'sessions', '2026-12', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.0001.jsonl.zstd'), '')
    if ([M_ID, X_ID].includes(id) && opts.logBytes !== undefined) truncateSync(join(dir, 'session.0001.jsonl.zstd'), opts.logBytes)
  }
  const ctx = await bootWebServerContext({ host: '127.0.0.1', port: 0 }, async c => {
    await c.plugin(ManyAgents)
    await c.plugin(MockGuiConnection)
    // A card waits for the member all the while: it is kept until the member's next step, so it holds nothing up.
    c.provide('promptTemplates' as never, { ...templatesQueue([M_ID]), castWithdraw: () => ({ ok: true, withdrawn: false }), castEnabled: () => true,
      castCapabilities: () => ({ modes: ['insert', 'queue'], origin: true, confirmedDelivery: true }), cast: () => ({ ok: true, queued: 1, id: 'cq_2' }) } as never)
    c.provide('sessionTitle' as never, {
      get: (session: { title: string }) => ({ title: session.title, source: { kind: 'generated' } }),
      rename: (session: { title: string }, title: string) => { session.title = title; return { title } },
    } as never)
    c.provide('sessionPersistence' as never, { list: async () => (opts.stored ?? [R_ID, M_ID, N_ID, O_ID, X_ID, Y_ID]).map(id => ({ header: { id: SessionId(id) } })) } as never)
  })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const agents = ctx.get('agents') as unknown as ManyAgents
  const R = makeAgent(R_ID, 'router'), M = makeAgent(M_ID, 'member')
  // #1502: a second member after M. Loaded: it holds no session events, so the sweep never finds it idle. Unloadable: like M.
  const N = opts.second === undefined ? undefined : makeAgent(N_ID, 'second')
  const O = makeAgent(O_ID, 'observer'), X = makeAgent(X_ID, 'outside'), Y = makeAgent(Y_ID, 'other')
  const team = [R, M, ...(N === undefined ? [] : [N]), ...(opts.observer === true ? [O] : [])]
  const all = [...team, ...(opts.first === true ? [O] : []), ...(opts.pair === true ? [X, Y] : [])]
  for (const a of all) { if (opts.loaded?.includes(String(a.id)) ?? true) agents.map.set(String(a.id), a); a.host = ctx }
  const config = {
    apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000,
    agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, dshHome: home, superagent: true, superagentIdleUnload: true, ...extra,
  } as unknown as Config
  const plugged = opts.asPlugin === true ? ctx.plugin(plugin as never, config as never) : undefined
  if (plugged === undefined) apply(ctx, config); else await plugged
  // Loaded three hours ago: a member is not idle before the threshold has passed since its load.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 3 * 3_600_000 })
  // One that is started again has them loaded before this plugin.
  if (opts.home === undefined) for (const a of all) ctx.emit('agent/created', { agent: a as unknown as Agent })
  vi.useRealTimers()
  const key = extra.apiKey === undefined ? {} : { 'X-API-Key': extra.apiKey }
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...key, ...headers }, body: JSON.stringify(body) })).json() as Record<string, any>
  if (opts.home === undefined) for (const a of all) await post('/__dsh_a2a/join', { id: String(a.id) })
  // A host that is started again has the canvases and the team's settings as it left them.
  if (opts.home === undefined) for (const [name, seats] of [['team', team], ['pair', all.filter(a => !team.includes(a))]] as const) {
    for (const a of seats) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name, id: String(a.id) })).toMatchObject({ ok: true })
  }
  const presetOf = (a: TestAgent): string => opts.observer !== true ? 'superagent-member' : a === R ? 'superagent-router' : a === O ? 'superagent-observer' : a === X ? 'superagent-builder' : 'superagent-member'
  if (opts.observer === true) {
    const presets = new Map<unknown, string>(all.map(a => [a.ctx, presetOf(a)]))
    ctx.provide('agentPresets' as never, { inspectCompositions: (of: unknown) => [{ id: presets.get(of) }] } as never)
  }
  if (opts.home === undefined && extra.superagent !== false) expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).toMatchObject({ ok: true })
  if (opts.nativeTools === true) {
    // #1529: from here the preset registry names a member preset for each session (the router is never checked as a seat;
    // the team was set up before, which takes a router preset), and the member's latest request this process built had bash.
    ctx.provide('agentPresets' as never, { inspectCompositions: () => [{ id: 'superagent-member' }] } as never)
    const header = { config: {}, tools: [{ name: 'bash' }] }
    Object.assign(M.session, { firstLifecycleSeq: 0, requestHeader: () => header })
    M.session.events.push({ type: 'request/header', header, reason: 'initial' })
  }
  // The host's wake face: resolve-or-resume puts the member back in the registry, as the host's own does.
  const resumed: string[] = []
  // Those whose log cannot be read, and those just being reset: for them the host throws at once.
  const broken = new Set<string>(), resetting = new Set<string>()
  // With holdWake a wake waits until the test lets it finish, as a long log replay does.
  let openWake: () => void = () => {}
  const wakeGate = new Promise<void>(resolve => { openWake = resolve })
  let started: () => void = () => {}
  const start = new Promise<void>(resolve => { started = resolve })
  if (opts.noWakeFace !== true) ctx.provide('sessionController', {
    resolveAgent: (id: unknown) => {
      resumed.push(String(id))
      // Asked without end, it would never let the case go on to its end.
      if (resumed.length > 1_000) throw new Error('asked for it again and again')
      if (resetting.has(String(id))) throw new Error('it is being reset')
      return (async () => {
        const agent = all.find(a => String(a.id) === String(id))
        if (agent === undefined) return { error: { message: 'not this session' } }
        // One that it has in its list it hands back as it is.
        if (agents.map.has(String(id))) return { agent }
        if (opts.holdWake === true) await wakeGate
        if (broken.has(String(id))) return { error: { message: 'its log cannot be read' } }
        agents.map.set(String(id), agent)
        ctx.emit('agent/created', { agent: agent as unknown as Agent })
        if (opts.slowStart === true) await start
        return { agent }
      })()
    },
    // The host's own list names a stored session without loading it.
    list: async () => ({ items: all.map(a => ({ sessionId: a.id, cwd: a.session.header?.cwd ?? `/work/${String(a.id).slice(-4)}`, projections: { values: { title: a.session.title, agentPreset: presetOf(a), inbox: { 'next-turn': a.inbox.nextTurn, 'next-step': [] } } } })) }),
  } as never)
  // The agent loop's lifecycle for each session: disposing it takes the session out of the registry, as the host's does.
  // With holdTeardown the teardown waits until the test lets it finish, as a slow one does.
  let tearingDown = false
  let finishTeardown: () => void = () => {}
  const teardown = new Promise<void>(resolve => { finishTeardown = resolve })
  // The open pages are told as the host tells them: the row once more without its agent, then that the session is gone.
  const pages: string[] = []
  ctx.on('api-session/added', summary => { pages.push(`added ${String(summary.sessionId)}`) })
  ctx.on('api-session/removed', id => { pages.push(`removed ${String(id)}`) })
  const lifecycles = all.flatMap(agent => [agent].flatMap(({ id }) => [
    Object.assign(async () => {
      if (opts.holdTeardown === true || opts.holdTeardown === String(id)) { tearingDown = true; await teardown }
      agents.map.delete(String(id)); ctx.emit('agent/disposed', { agent: agent as unknown as Agent })
      ctx.emit('api-session/added', { sessionId: id, agentAvailable: false } as never); ctx.emit('api-session/removed', id)
    }, { [symbols.effect]: { label: `agentLoop.lifecycle(${String(id)})` } }),
    Object.assign(() => {}, { [symbols.effect]: { label: `agentLoop.scope(${String(id)})` } }),
  ]))
  ctx.provide('agentLoop', { ctx: { fiber: { getEffects: () => [], _disposables: lifecycles } } } as never)
  const sa = async (body: unknown): Promise<Record<string, any>> => await post('/__dsh_a2a/superagent', body)
  const state = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/__dsh_a2a/superagent`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  /** The host's own state, with the wake guard's queue. */
  const hostState = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/__dsh_a2a/state`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  /** The card as a host of this team's network reads it. */
  const card = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { headers: { Connection: 'close', ...envelopeFor(home, port, 'dsh') } })).json() as Record<string, any>
  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> =>
    await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: from } as never) as Record<string, any>
  /** Idle for two hours, far past the threshold: the sweep unloads the sessions named, or the members, on its next pass. */
  const idle = (...seats: TestAgent[]): void => {
    for (const a of seats.length > 0 ? seats : opts.second === 'unloadable' && N !== undefined ? [M, N] : [M]) a.session.events.splice(0, a.session.events.length, { type: 'assistant/message', time: Date.now() - 2 * 3_600_000, data: {} })
  }
  /** The session is unloaded. */
  const gone = async (...seats: TestAgent[]): Promise<void> => {
    await vi.waitFor(() => { expect(seats.filter(a => agents.map.has(String(a.id)))).toEqual([]) }, { timeout: 5_000 })
  }
  /** The host lets go of sessions by itself. This plugin has no mark of them then, as of those a restarted host has not loaded. */
  const drop = (...seats: TestAgent[]): void => { for (const a of seats) { agents.map.delete(String(a.id)); ctx.emit('agent/disposed', { agent: a as unknown as Agent }) } }
  /** Work comes for the member, or for the member named: the router accepts a request, and the team hands it the assignment. */
  const work = async (member?: string): Promise<string> => {
    const ask = await sa({ action: 'request', text: '核对一份清单' })
    await vi.waitFor(() => { expect(R.steered.some(t => t.includes(ask.triggerId))).toBe(true) }, { timeout: 8_000 })
    const routed = await tool('superagent_route', R, { items: [{ trigger_id: ask.triggerId, kind: 'accept', title: '核对一份清单', scope: '核对一份清单', reason: '属主', acknowledgement: '收到', ...(member !== undefined ? { member } : {}) }] })
    return String(routed.results?.[0]?.ticket_id)
  }
  const assignmentsOf = (a: TestAgent): number => a.steered.filter(t => t.includes(ASSIGNMENT)).length
  const assignments = (): number => assignmentsOf(M)
  return {
    ctx, home, port, post, agents, R, M, N, O, X, Y, resumed, broken, resetting, sa, state, hostState, card, tool, idle, gone, drop, work, assignments, assignmentsOf, pages,
    /** What the signed-in owner reads. */
    read: async (path: string): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}${path}`, { headers: { Connection: 'close', ...key, ...mockGuiLogin() } })).json() as Record<string, any>,
    /** A message from another host of the network, in the name of a process that takes no answer. */
    tell: async (to: string, message: string): Promise<Record<string, any>> => {
      const callerUrl = `http://127.0.0.1:${port}`, privateKey = createPrivateKey(readFileSync(join(home, 'a2a', 'node-key.pem')))
      return await post('/a2a/direct', { team: to, message, caller_session: 'dsh-host-0a1b2c3d-cafe', task_id: 'just-so-you-know', wait: false },
        signOriginClaim({ url: `${callerUrl}/a2a/direct`, method: 'POST' }, { caller: 'dsh', callerUrl, privateKey, unbound: true, now: Date.now() }))
    },
    /** The owner, signed in to the browser. */
    owner: async (path: string, body: unknown): Promise<Record<string, any>> => await post(path, body, mockGuiLogin()),
    /** What the host keeps of the logs it read last, in its two places. */
    keeps: (memo: Map<string, unknown>, read: Map<string, unknown>): void => {
      Object.assign(ctx.get('sessionPersistence' as never) as object, { coldLogMemo: memo })
      ctx.provide('sessionQuery' as never, { _observations: { cache: read } } as never)
    },
    unplug: async () => { await plugged!.dispose() },
    restart: async () => { plugged!.update({ ...config, agentName: 'sa-host-anew' } as never); await plugged },
    tearingDown: () => tearingDown, finishTeardown: () => { finishTeardown() }, openWake: () => { openWake() }, started: () => { started() },
    dispose: async () => { finishTeardown(); openWake(); started(); await ctx.fiber.dispose() },
  }
}

const wait = async (ms: number): Promise<void> => { await new Promise(resolve => setTimeout(resolve, ms)) }

beforeEach(() => { released.length = 0; Object.assign(sweeps, { stopped: false, fails: false }); settle.ms = 50; Object.assign(collect, { times: 0, frees: () => {}, result: undefined }); vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })
/** From here on nothing is unloaded, and no sweep asks for a wake: what happens is what the session's load itself does. */
const noMoreSweeps = (): void => { sweeps.stopped = true }

// Use the real plugin, HTTP, signatures, membership, terminal service and unload sweep. Only the DSH shell is a stand-in.
const shell = vi.hoisted(() => ({ close: vi.fn(), send: vi.fn() }))
vi.mock('../../src/terminal/dsh.ts', () => ({
  dshOpen: (host: DshHost): TerminalDeps['open'] => async (team, binding) => {
    const agent = host.agent(team, binding.agent)
    if (!agent) throw new Error('asleep')
    return {
      online: () => host.agent(team, binding.agent) === agent,
      send: async text => { shell.send(text); return 'stdin_read' },
      read: async () => ({ text: 'same shell', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }),
      interrupt: async () => {},
      close: async () => { shell.close(); return { reason: 'closed' } },
    }
  },
}))

async function withTerminal() {
  const team = 'dsh/canvas/team'
  const writers = ['alpha', 'beta'].map((name, i) => ({
    name, handle: name + '/' + String(i + 1).repeat(16), privateKey: generateKeyPairSync('ed25519').privateKey,
  }))
  shell.send.mockClear()
  shell.close.mockClear()
  const m = await mount({}, { second: 'unloadable', asPlugin: true, setupTerminal: home => {
    const dir = join(home, 'a2a')
    mkdirSync(dir, { recursive: true })
    const roster = new CanvasStore(join(dir, 'canvas.json'))
    const deposits = new CliDepositStore(join(dir, 'cli-deposits.json'))
    roster.create('team')
    for (const { name, handle, privateKey } of writers) {
      const card = signCard({ name, team: handle, session: name, capabilities: { route: true, async: true }, expiresAt: Date.now() + 120_000 }, privateKey)
      expect(deposits.deposit(JSON.stringify(card)).ok).toBe(true)
      roster.addMember('team', handle, undefined, { ownerKey: card.publicKey })
    }
    const binding = { agent: M_ID, root: home, trusted: writers.map(w => w.handle) }
    writeFileSync(join(dir, 'shared-terminals.json'), JSON.stringify({ on: true, teams: { [team]: binding } }))
  } })
  const origin = 'http://127.0.0.1:' + m.port
  const client = ({ name, handle, privateKey }: typeof writers[number]) => (act: string, args: object = {}) => {
    const body = { act, requestId: randomUUID(), ...args }
    return m.post('/a2a/terminal', body, signOriginClaim({ url: origin + '/a2a/terminal', method: 'POST', body: JSON.stringify(body) },
      { caller: name, callerUrl: origin + '/a2a/cli/' + encodeURIComponent(handle), privateKey, unbound: false, now: Date.now() }))
  }
  const write = client(writers[0]!), watch = client(writers[1]!)
  return { ...m, write, watch, start: () => write('start', { team, folder: '.' }) }
}

describe('shared terminal host', () => {
  it('a terminal opens after the sweep picks the member but before the wake slot is held', async () => {
    const m = await withTerminal()
    const launched = Promise.withResolvers<string>()
    sweeps.beforeRelease = async id => {
      if (id !== M_ID) return
      sweeps.beforeRelease = undefined
      try {
        const opened = await m.start()
        if (!opened.ok) throw new Error('not opened')
        launched.resolve(opened.address)
      } catch (e) { launched.reject(e) }
    }
    try {
      m.idle(m.M)
      const address = await launched.promise
      await vi.waitFor(async () => {
        const rows = (await m.hostState()).sessions as Array<{ id: string; awake?: string[] }>
        expect(rows.find(r => r.id === M_ID)?.awake).toEqual(expect.arrayContaining(['shared-terminal']))
      }, { timeout: 2000 })
      expect(m.agents.map.has(M_ID)).toBe(true)
      expect(await m.watch('read', { address })).toMatchObject({ ok: true, running: true })
      expect(await m.write('stop', { address })).toMatchObject({ ok: true })
      await m.gone(m.M)
      expect(shell.close).toHaveBeenCalledTimes(1)
    } finally { sweeps.beforeRelease = undefined; await m.dispose() }
  })

  it('keeps only the hosting member awake through idle sweeps, then sleeps after stop; start never wakes it', async () => {
    const m = await withTerminal()
    try {
      const started = await m.start()
      expect(started).toMatchObject({ ok: true })
      const address = started.address
      m.idle(m.M, m.N!)
      await m.gone(m.N!)
      expect(await m.write('type', { address, epoch: 1, seq: 1, text: 'hello' })).toMatchObject({ ok: true })
      await wait(150)
      expect(await m.watch('read', { address })).toMatchObject({ ok: true, screen: { text: 'same shell' } })
      expect(shell.send).toHaveBeenCalledExactlyOnceWith('hello')
      expect(m.M.session.events).toHaveLength(1)
      expect(m.M.steered).toEqual([])
      expect(await m.write('stop', { address })).toMatchObject({ ok: true })
      await m.gone(m.M)
      expect(shell.close).toHaveBeenCalledTimes(1)
      expect(await m.start()).toMatchObject({ ok: false, code: 'unavailable' })
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  })

  it('warns once without copying a broken policy to logs and still lets the opener stop', async () => {
    const m = await withTerminal()
    try {
      const { address } = await m.start()
      const lines = warned(m.ctx)
      writeFileSync(join(m.home, 'a2a', 'shared-terminals.json'), '{ "private-directory":')
      for (let i = 0; i < 2; i++) expect(await m.start()).toMatchObject({ code: 'off' })
      expect(lines.filter(s => s.includes('shared-terminals.json'))).toHaveLength(1)
      expect(lines.join('')).not.toContain('private-directory')
      expect(await m.write('stop', { address })).toMatchObject({ ok: true })
    } finally { await m.dispose() }
  })

  it('closes the shell on plugin reload even while it is hosting', async () => {
    const m = await withTerminal()
    try {
      expect(await m.start()).toMatchObject({ ok: true })
      await m.restart()
      await vi.waitFor(() => expect(shell.close).toHaveBeenCalledTimes(1))
    } finally { await m.dispose() }
  })
})

/** The team memory's server: the session has its tools once it is up. */
const memoryOf = (m: Awaited<ReturnType<typeof mount>>, a: TestAgent): { up: boolean } => {
  const server = { up: false }
  Object.assign(a.ctx, { [Symbol('dsh.scope')]: a, tools: { schemas: () => [], restrict: () => () => {}, get: (name: string) => name.startsWith('mcp__ygl__') ? (server.up ? {} : undefined) : m.ctx.tools.get(name) } })
  return server
}
/** The team prepares each ticket in the folder of the member it goes to. The folders of the members named, in this order. */
const preparesIn = async (m: Awaited<ReturnType<typeof mount>>, ...members: TestAgent[]): Promise<string[]> => {
  expect(await m.owner('/__dsh_a2a/superagent', { action: 'settings', settings: { prepare: { command: 'echo ready > prepared' } } })).toMatchObject({ ok: true })
  return members.map(({ session }) => { const cwd = mkdtempSync(join(tmpdir(), 'sa-idle-unload-folder-')); Object.assign(session, { header: { cwd } }); return cwd })
}

describe('a member the host unloaded for being idle (#1488)', () => {
  it.each(['sleeps', 'is not loaded'])("#1529: keeps the seat's code-mode row while it %s (review of #1532, S3)", async how => {
    const m = await mount({}, { nativeTools: true })
    try {
      const rows = async (): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === 'member-code-mode-off')
      // The installed tools are the old ones (presentAs), so the reason is the tools row's mode.
      // One row for the host, naming the seat (second review of #1532, S2).
      const row = [expect.objectContaining({ reason: 'tools-row-mode', count: 1, detail: expect.stringMatching(/ \(bash\)$/) })]
      await vi.waitFor(async () => { expect(await rows()).toEqual(row) }, { timeout: 5_000 })
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      expect(await rows()).toEqual(row)
    } finally { await m.dispose() }
  })

  it('stays unloaded until work comes for it, and the work wakes it and runs once', async () => {
    const m = await mount()
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      // Nobody needs it: it is not loaded again.
      await wait(600)
      expect(m.resumed).toEqual([])
      expect(m.agents.map.has(M_ID)).toBe(false)
      // The team still counts it as a seat it can hand work to (no "open this session" health card, no hold for a named
      // dispatch): a card for it wakes it.
      expect((await m.state()).memberTools?.find((row: { session: string }) => row.session === M_ID)?.sessionLoaded).toBe(true)
      // Work comes for it: the router accepts a request for the member, and the assignment wakes it.
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([M_ID])
      // Once: no second copy of the turn.
      await wait(300)
      expect(m.assignments()).toBe(1)
    } finally { await m.dispose() }
  }, 30_000)

  it('stays on the open pages, and keeps its name, preset and folder, while it sleeps; opened again, it is not idle yet', async () => {
    const m = await mount()
    try {
      m.ctx.provide('agentPresets' as never, { inspectCompositions: () => [{ id: 'superagent-member' }] } as never)
      Object.assign(m.M.session, { header: { cwd: '/work/member' } })
      const shown = { name: 'member', workspace: '/work/member', preset: 'superagent-member' }
      const row = async (): Promise<Record<string, unknown>> => ((await m.hostState()).sessions as Array<Record<string, unknown>>).find(session => session.id === M_ID)!
      expect(await row()).toMatchObject({ live: true, ...shown })
      const slept = Date.now()
      m.idle()
      await vi.waitFor(() => { expect(m.pages).toEqual([`added ${M_ID}`, `removed ${M_ID}`, `added ${M_ID}`]) }, { timeout: 5_000 })
      const asleep = await row()
      expect(asleep).toMatchObject({ live: false, ...shown })
      expect(asleep.asleepSince).toBeGreaterThanOrEqual(slept)
      expect((await m.state()).memberTools?.find((tools: { session: string }) => tools.session === M_ID)).toMatchObject({ name: 'member (b1111111)' })
      expect(((await m.hostState()).canvas.teams as Array<{ members: unknown[] }>)[0]!.members).toContainEqual(expect.objectContaining({ id: M_ID, live: false }))
      expect((await m.card()).sessionTeams).toContainEqual(expect.objectContaining({ team: 'dsh/b1111111', name: 'member' }))
      // Somebody opens it and says nothing: its last event is two hours old, and it is left loaded.
      m.agents.map.set(M_ID, m.M)
      m.ctx.emit('agent/created', { agent: m.M as unknown as Agent })
      await wait(400)
      expect(m.agents.map.has(M_ID)).toBe(true)
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('is handed a ticket that the team prepares in its folder first (it %s)', async how => {
    const m = await mount()
    try {
      const [folder] = await preparesIn(m, m.M)
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(existsSync(join(folder!, 'prepared'))).toBe(true)
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([['is loaded', 'loaded', []], ['sleeps', 'unloadable', [N_ID]]] as const)('is passed over while it is never to be woken: the ticket is prepared for the member after it, which %s', async (_how, second, resumed) => {
    const m = await mount({ wakeExcludeSessions: [M_ID] } as Partial<Config>, { second })
    try {
      const [, folder] = await preparesIn(m, m.M, m.N!)
      m.drop(m.M)
      if (second === 'unloadable') { m.idle(m.N!); await m.gone(m.N!) }
      await m.work()
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 8_000 })
      expect(existsSync(join(folder!, 'prepared'))).toBe(true)
      expect(m.resumed).toEqual(resumed)
    } finally { await m.dispose() }
  }, 30_000)

  it('sleeps at the next look when one has failed, which is a line in the log', async () => {
    const m = await mount()
    try {
      const lines = warned(m.ctx)
      sweeps.fails = true
      await vi.waitFor(() => { expect(lines).toEqual([expect.stringMatching(/^a2a: the look for idle sessions failed: Error: disk full\n +at /)]) })
      m.idle()
      await m.gone(m.M)
    } finally { await m.dispose() }
  })

  it('stays loaded on a host where nobody is to sleep', async () => {
    const m = await mount({ superagentIdleUnload: false })
    try {
      const memo = new Map([[X_ID, {}]])
      m.keeps(memo, new Map())
      m.idle()
      await wait(400)
      expect([m.agents.map.has(M_ID), memo.size]).toEqual([true, 1])
    } finally { await m.dispose() }
  }, 30_000)

  it('sleeps after fifteen minutes without anything happening, or after as many as the host is given', async () => {
    for (const [minutes, extra] of [[15, {}], [40, { superagentIdleUnloadMinutes: 40 }]] as const) {
      const m = await mount({ ...extra })
      const last = (ago: number): void => { m.M.session.events.splice(0, m.M.session.events.length, { type: 'assistant/message', time: Date.now() - ago * 60_000, data: {} }) }
      try {
        last(minutes - 1)
        await wait(400)
        expect(m.agents.map.has(M_ID)).toBe(true)
        last(minutes + 1)
        await m.gone(m.M)
      } finally { await m.dispose() }
    }
  }, 30_000)

  it('stays loaded while a page holds it open, which its row in the state says, and is unloaded once the page is gone', async () => {
    const m = await mount()
    const say = async (): Promise<unknown> => await m.owner('/__dsh_a2a/open-in-page', { sessions: [M_ID] })
    const awake = async (id: string): Promise<unknown> => ((await m.hostState()).sessions as Array<Record<string, unknown>>).find(row => row.id === id)!.awake
    try {
      expect(await say()).toEqual({ ok: true })
      const page = setInterval(() => { void say().catch(() => {}) }, 100)
      try {
        m.idle()
        await wait(1_500)
        expect(m.agents.map.has(M_ID)).toBe(true)
        expect(await awake(M_ID)).toEqual(['open-in-page'])
        // The router has done nothing yet: how long it has been idle is not known.
        expect(await awake(R_ID)).toEqual(['idle-unknown'])
      } finally { clearInterval(page) }
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      expect(await awake(M_ID)).toBeUndefined()
    } finally { await m.dispose() }
  }, 30_000)

  it('is woken by what the owner says to it, and hears it once', async () => {
    const m = await mount()
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      const said = { id: M_ID, mode: 'queue', text: '看一下清单', request_id: 'owner-1' }
      expect(await m.owner('/__dsh_a2a/user/session/prompt', said)).toMatchObject({ ok: true, delivered: 'queued' })
      expect(m.resumed).toEqual([M_ID])
      await vi.waitFor(() => { expect(m.M.steered.filter(text => text.includes('看一下清单'))).toHaveLength(1) }, { timeout: 5_000 })
      expect(await m.owner('/__dsh_a2a/user/session/prompt', said)).toMatchObject({ ok: true, replayed: true })
      expect(m.M.steered.filter(text => text.includes('看一下清单'))).toHaveLength(1)
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['work of its team', async m => { await m.work() }, ASSIGNMENT],
    ['what the owner says', async m => { expect(await m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })).toMatchObject({ ok: true }) }, '看一下清单'],
  ] as ReadonlyArray<[string, (m: Awaited<ReturnType<typeof mount>>) => Promise<void>, string]>)('hears %s once while the host is just loading it itself, for a page that opened it, and the host goes on answering', async (_what, send, text) => {
    // A node is written with the host's key only.
    const m = await mount({ apiKey: 'the-host-key' })
    try {
      for (const action of ['create', 'bind']) expect(await m.owner('/__dsh_a2a/nodes', { action, name: 'chief', session: M_ID })).toMatchObject({ ok: true })
      m.drop(m.M)
      const parts: string[] = [], section = (one: { name: string }) => { parts.push(one.name); return () => {} }
      Object.assign(m.M.ctx, { get: (service: string) => service === 'systemPrompt' ? { section, context: part, variable: part } : undefined })
      // The host has it in its list before anybody is told, and another plugin, told first, takes its time over it.
      let ready!: () => void
      const first = new Promise<void>(resolve => { ready = resolve })
      m.ctx.on('agent/created', async () => { await first; return undefined }, { prepend: true })
      m.agents.map.set(M_ID, m.M)
      const told = m.ctx.serial('agent/created', { agent: m.M as unknown as Agent, source: 'resume' } as never)
      const hears = (): number => m.M.steered.filter(said => said.includes(text)).length
      await send(m)
      await vi.waitFor(() => { expect(hears()).toBe(1) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([M_ID])
      ready()
      await told
      await wait(300)
      expect([hears(), m.resumed]).toEqual([1, [M_ID]])
      // What its node says is in its prompt, and stands there once.
      expect(parts.sort()).toEqual(['a2a:node:core', 'a2a:node:mutable'])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['its teardown takes too long', {}, { holdTeardown: true }, [], { why: 'loading', error: expect.stringContaining('within 1 s;') }],
    ['its wake takes too long', {}, { holdWake: true }, [M_ID], { why: 'loading', error: expect.stringContaining('within 1 s') }],
    ['its wake is refused', { wakeMemoryBudgetMiB: 100 }, {}, [], { why: 'memory', error: expect.stringContaining('wakeMemoryBudgetMiB (100 MiB)') }],
  ] as const)('is told nothing, then or later, when %s: the owner hears that it is not running, and why', async (_case, config, opts, resumed, told) => {
    const m = await mount({ ...config } as Partial<Config>, opts)
    try {
      m.idle()
      await vi.waitFor(() => { expect('holdTeardown' in opts ? m.tearingDown() : !m.agents.map.has(M_ID)).toBe(true) }, { timeout: 5_000 })
      expect(await m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })).toMatchObject({ ok: false, code: 'not-live', ...told })
      expect(m.resumed).toEqual(resumed)
      m.finishTeardown()
      m.openWake()
      await wait(300)
      expect(m.M.steered).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('is still being loaded for whoever speaks to it, however long that takes after an unload; then it is told what was said', async () => {
    const m = await mount({}, { holdTeardown: true, holdWake: true })
    try {
      const say = async () => await m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单', request_id: 'r1' }), loading = { ok: false, code: 'not-live', why: 'loading', error: expect.stringContaining('within 1 s;') }
      m.idle()
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      // The host begins to load it when the first has waited for a while: the second hears how long that took, not how long it waited itself.
      const first = say(); await wait(600); m.finishTeardown()
      expect(await first).toMatchObject(loading); expect(await say()).toMatchObject(loading); expect(m.resumed).toEqual([M_ID])
      m.openWake()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(true) }, { timeout: 5_000 })
      expect(await say()).toMatchObject({ ok: true }); expect(m.M.steered.filter(text => text.includes('看一下清单'))).toHaveLength(1)
    } finally { m.openWake(); await m.dispose() }
  }, 30_000)

  it('is not loaded by a host that has no way to: whoever speaks to it hears that', async () => {
    const m = await mount({}, { noWakeFace: true })
    try {
      m.drop(m.M)
      expect(await m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })).toMatchObject({ ok: false, code: 'not-live', why: 'failed', error: 'this host has no way to load a session' })
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['loaded again for what was said meanwhile', true, []],
    ['asleep, because that load failed', false, [`added ${M_ID}`]],
  ] as const)('keeps one row on the open pages when its unload leaves it %s', async (_case, loads, putBack) => {
    const m = await mount({}, { holdTeardown: true })
    try {
      if (!loads) m.broken.add(M_ID)
      m.idle()
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      const said = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await wait(100)
      m.finishTeardown()
      expect((await said).ok).toBe(loads)
      await wait(100)
      expect(m.agents.map.has(M_ID)).toBe(loads)
      expect(m.pages).toEqual([`added ${M_ID}`, `removed ${M_ID}`, ...putBack])
      // Either way the unload itself went through.
      expect(released).toEqual([{ ok: true }])
    } finally { await m.dispose() }
  }, 30_000)

  it('loads no session for what is said to it when it has not joined, or is archived', async () => {
    const m = await mount()
    try {
      const registry = { archivedSessionIds: [] as string[] }
      m.ctx.provide('workspaceRegistry' as never, registry as never)
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      const say = async (id: string): Promise<unknown> => await m.owner('/__dsh_a2a/user/session/prompt', { id, mode: 'queue', text: '看一下清单' })
      expect(await say(N_ID)).toMatchObject({ ok: false, code: 'unknown-session' })
      registry.archivedSessionIds = [M_ID]
      expect(await say(M_ID)).toMatchObject({ ok: false, code: 'archived' })
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('is not loaded when it was archived while its wake waited behind another', async () => {
    const m = await mount({ wakeMaxConcurrent: 1 } as Partial<Config>, { pair: true, holdWake: true })
    try {
      const registry = { archivedSessionIds: [] as string[] }
      m.ctx.provide('workspaceRegistry' as never, registry as never)
      m.drop(m.M, m.X)
      const said = [M_ID, X_ID].map(async id => await m.owner('/__dsh_a2a/user/session/prompt', { id, mode: 'queue', text: '看一下清单' }))
      await vi.waitFor(async () => { expect((await m.hostState()).wakeGuard).toMatchObject({ active: 1, queued: 1 }) }, { timeout: 5_000 })
      expect(m.resumed).toHaveLength(1)
      const waits = m.resumed[0] === M_ID ? X_ID : M_ID
      registry.archivedSessionIds = [waits]
      m.openWake()
      await Promise.all(said)
      await vi.waitFor(async () => { expect((await m.hostState()).wakeGuard).toMatchObject({ active: 0, queued: 0 }) }, { timeout: 5_000 })
      expect(m.resumed).not.toContain(waits)
    } finally { await m.dispose() }
  }, 30_000)

  it('stays loaded while a subagent under it runs, in the host or outside it, and while an owner release is armed for it', async () => {
    const m = await mount()
    const child = (id: string) => ({ id: SessionId(id), status: 'idle', session: { id: SessionId(id), events: [], header: { origin: 'subagent' } } }) as unknown as Agent
    const creator = child('session-d4444444dddd5555'), inner = child('session-e5555555eeee6666')
    // As the host does: the top of the tree of a session it has loaded, and an error for any other.
    const top = new Map<Agent, Agent>([[m.R, m.R], [creator, m.M], [inner, m.M]])
    m.ctx.provide('subagents' as never, { rootOf: (agent: Agent) => { if (m.agents.get(agent.id) !== agent) throw new Error('not loaded'); return top.get(agent) } } as never)
    const run = (edge: 'start' | 'end', runId: string, id: unknown, parentSessionId: unknown): void => { m.ctx.emit(`subagent/${edge}` as never, { runId, id, parentSessionId } as never) }
    try {
      // One of the router's own runs all along: it is not the member's.
      run('start', 'router-run', 'codex-1', R_ID)
      // The member's subagent starts one more in the host and one outside it, and is done before both.
      m.agents.subagents = [creator, inner]
      run('start', 'inner-run', inner.id, creator.id)
      run('start', 'outside-run', 'codex-2', creator.id)
      m.agents.subagents = [inner]
      m.idle()
      await wait(400)
      expect(m.agents.map.has(M_ID)).toBe(true)
      m.agents.subagents = []
      run('end', 'inner-run', inner.id, creator.id)
      await wait(400)
      expect(m.agents.map.has(M_ID)).toBe(true)
      const armed = await m.owner('/__dsh_a2a/user/session/release', { action: 'arm', id: M_ID, then: 'queue', when: 'idle:600', text: '再看一遍' })
      expect(armed).toMatchObject({ ok: true, state: 'armed' })
      run('end', 'outside-run', 'codex-2', creator.id)
      await wait(600)
      expect(m.agents.map.has(M_ID)).toBe(true)
      expect(await m.owner('/__dsh_a2a/user/session/release', { action: 'withdraw', release: armed.release })).toMatchObject({ ok: true, state: 'withdrawn' })
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['its log alone would fill the wake budget', { wakeMemoryBudgetMiB: 100 }, 60 * MiB],
    ['it is listed in wakeExcludeSessions', { wakeExcludeSessions: [M_ID] }, undefined],
  ] as const)('stays loaded when the wake guard would not load it again: %s', async (_case, config, logBytes) => {
    const m = await mount({ ...config } as Partial<Config>, logBytes === undefined ? {} : { logBytes })
    try {
      m.idle()
      // Many sweeps go by: none unloads it, since nothing could load it again for the work that comes.
      await wait(600)
      expect(m.agents.map.has(M_ID)).toBe(true)
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('has the team\'s health say of its large log that it is not in memory (it %s)', async how => {
    const m = await mount({ sessionLogWarnMiB: 1 } as Partial<Config>, { logBytes: 2 * MiB })
    try {
      const said = async (): Promise<Array<string | undefined>> => ((await m.state()).health as Array<{ code: string; detail?: string }>).filter(row => row.code === 'session-log-oversized').map(row => row.detail)
      expect(await said()).toEqual([expect.stringContaining('当前常驻内存')])
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      expect(await said()).toEqual([expect.stringContaining('当前未加载')])
    } finally { await m.dispose() }
  }, 30_000)

  it('sleeps with a very large log too, which costs the most memory, and the work wakes it', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { logBytes: 93 * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed: 500 * MiB, heapSizeLimit: 4_288 * MiB })) as never)
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['is collected a moment later, once, when it was much', 13, 1],
    ['waits for more when it was little', 12, 0],
  ] as const)('gives its memory back when it sleeps: the host lets go of its log too, and what nobody holds then %s', async (_what, size, times) => {
    settle.ms = 400
    const m = await mount({}, { logBytes: size * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed: 500 * MiB, heapSizeLimit: 4_288 * MiB })) as never)
      const memo = new Map([[M_ID, {}], [R_ID, {}]]), read = new Map([[M_ID, { refs: 0 }], [Y_ID, { refs: 1 }]])
      m.keeps(memo, read)
      m.idle()
      await m.gone(m.M)
      await vi.waitFor(() => { expect([[...memo.keys()], [...read.keys()]]).toEqual([[R_ID], [Y_ID]]) }, { timeout: 5_000 })
      expect(collect.times).toBe(0)
      await wait(700)
      expect(collect.times).toBe(times)
    } finally { await m.dispose() }
  }, 30_000)

  it('has nothing collected by itself when nobody is to sleep', async () => {
    const m = await mount({ superagentIdleUnload: false }, { pair: true, logBytes: 93 * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed: 500 * MiB, heapSizeLimit: 4_288 * MiB })) as never)
      m.drop(m.X)
      await wait(300)
      expect(collect.times).toBe(0)
    } finally { await m.dispose() }
  }, 30_000)

  it('what one of them left counts with what the next leaves: together it is much, and is collected', async () => {
    const m = await mount({}, { pair: true, logBytes: 7 * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed: 500 * MiB, heapSizeLimit: 4_288 * MiB })) as never)
      m.idle(m.M)
      await m.gone(m.M)
      await wait(300)
      expect(collect.times).toBe(0)
      m.idle(m.X)
      await m.gone(m.X)
      await vi.waitFor(() => { expect(collect.times).toBe(1) }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 30_000)

  it('logs gc before/after/ms numbers (without session ids) to a2a/plugin.log, and warns on gc failure', async () => {
    const m = await mount({}, { pair: true, logBytes: 15 * MiB })
    try {
      let heapUsed = 500 * MiB
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      collect.frees = () => { heapUsed = 220 * MiB }
      collect.result = { ok: true, beforeBytes: 500 * MiB, afterBytes: 220 * MiB, durationMs: 14 }
      m.idle(m.M)
      await m.gone(m.M)
      await vi.waitFor(() => { expect(collect.times).toBe(1) }, { timeout: 5_000 })
      const logPath = join(m.home, 'a2a', 'plugin.log')
      const lines1 = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('heap gc'))
      expect(lines1).toEqual([expect.stringMatching(/a2a: heap gc before=500\.0MiB after=220\.0MiB ms=14/)])
      expect(lines1[0]).not.toContain(M_ID)
      expect(lines1[0]).not.toContain('member')

      collect.frees = () => {}
      collect.result = { ok: false, beforeBytes: 220 * MiB, durationMs: 3, error: 'expose-gc denied' }
      m.idle(m.X)
      await m.gone(m.X)
      await vi.waitFor(() => { expect(collect.times).toBe(2) }, { timeout: 5_000 })
      const lines2 = readFileSync(logPath, 'utf8').split('\n').filter(line => line.includes('heap gc failed'))
      expect(lines2).toEqual([expect.stringContaining('expose-gc denied')])
    } finally { await m.dispose() }
  }, 30_000)

  it('reading GET /user/session/reset on an asleep session uses fresh sessionProjectionCache, falls back on stale cache, and drops cold-read caches immediately', async () => {
    const m = await mount({}, { pair: true, logBytes: 15 * MiB })
    try {
      const memo = new Map<string, unknown>(), read = new Map<string, unknown>()
      let cachedAsOfSeq = 9
      const observeSession = vi.fn(async (id: string) => {
        memo.set(id, { raw: 'from-observe' })
        read.set(id, { refs: 0 })
        return {
          projections: { values: { goal: undefined, modelSelection: undefined, inbox: undefined, permissions: undefined, plan: undefined } },
          events: [],
          [Symbol.dispose]: () => {},
        }
      })
      Object.assign(m.ctx.get('sessionPersistence' as never) as object, {
        coldLogMemo: memo,
        stat: async (id: string) => ({ header: { id }, eventCount: 10 }),
      })
      m.ctx.provide('sessionQuery' as never, { _observations: { cache: read }, observeSession } as never)
      m.ctx.provide('sessionProjectionCache' as never, {
        cachedSnapshot: () => ({ asOfSeq: cachedAsOfSeq, values: { goal: undefined, modelSelection: undefined, inbox: undefined, permissions: undefined, plan: undefined } }),
      } as never)
      const dryRun = vi.fn(async (id: string) => {
        // Simulate an external reset plugin populating DSH cold-read caches during dry-run.
        memo.set(id, { raw: true })
        read.set(id, { refs: 0 })
        return { canReset: true, totalTurns: 5, messages: 10, k: 4 }
      })
      m.ctx.provide('sessionReset' as never, {
        version: '0.14.1',
        sessionResetDryRun: dryRun,
        sessionResetRecoveryStatus: () => ({ operations: [], issues: [] }),
        sessionResetExecute: async () => ({ forkId: 'session-backup' }),
        sessionResetResume: async () => ({}),
      } as never)

      m.idle(m.X)
      await m.gone(m.X)

      // 1) Fresh projection cache (asOfSeq === eventCount - 1) -> hits cache, skips observeSession, runs dryRun, evicts cold caches via afterLook
      const freshRes = await m.read(`/__dsh_a2a/user/session/reset?id=${X_ID}`) as { can?: boolean; turns?: number }
      expect(freshRes.can).toBe(true)
      expect(freshRes.turns).toBe(5)
      expect(dryRun).toHaveBeenCalledTimes(1)
      expect(observeSession).not.toHaveBeenCalled()
      expect(memo.has(X_ID)).toBe(false)
      expect(read.has(X_ID)).toBe(false)

      // 2) Stale projection cache (asOfSeq < eventCount - 1) -> falls back to observeSession, still evicts cold caches in finally/afterLook
      cachedAsOfSeq = 8
      const staleRes = await m.read(`/__dsh_a2a/user/session/reset?id=${X_ID}`) as { can?: boolean; turns?: number }
      expect(staleRes.can).toBe(true)
      expect(observeSession).toHaveBeenCalledTimes(1)
      expect(memo.has(X_ID)).toBe(false)
      expect(read.has(X_ID)).toBe(false)
    } finally { await m.dispose() }
  }, 30_000)

  it('armAsyncNudge does not leak permanent Cordis effects on the plugin fiber', async () => {
    const m = await mount({ asyncNudgeDelayMs: 25 } as Partial<Config>, { pair: true })
    try {
      m.X.status = 'running'
      const sent1 = await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: 'busy-target-nudge-1', async: true })
      const sent2 = await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: 'busy-target-nudge-2', async: true })
      expect([sent1.ok, sent2.ok]).toEqual([true, true])
      await wait(80)
      const perTaskNudgeEffects = m.ctx.fiber.getEffects().filter(e => e.label.startsWith('a2a: async nudge '))
      expect(perTaskNudgeEffects).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['while its runtime is being torn down', 'in the moment after that'])('ends quietly when the plugin is unloaded %s', async when => {
    settle.ms = 300
    const during = when !== 'in the moment after that'
    const m = await mount({}, { holdTeardown: during, asPlugin: true, logBytes: 93 * MiB }), lost: unknown[] = [], seen = (error: unknown): void => { lost.push(error) }
    process.on('unhandledRejection', seen)
    try {
      m.idle()
      if (during) await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 }); else await m.gone(m.M)
      await m.unplug()
      m.finishTeardown()
      await m.gone(m.M)
      await wait(600)
      expect([lost, collect.times]).toEqual([[], 0])
    } finally { process.off('unhandledRejection', seen); await m.dispose() }
  }, 30_000)

  it('is handed nothing while its runtime is being torn down: the card is refused, not put on the disposing agent', async () => {
    const m = await mount({}, { holdTeardown: true })
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      // The registry still answers with the disposing agent while the team offers it the card.
      expect(m.agents.map.has(M_ID)).toBe(true)
      await m.work()
      await wait(500)
      expect(m.assignments()).toBe(0)
      m.finishTeardown()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      // The refused card waits for the team's retry, which wakes the member; nothing reached the disposed agent.
      await wait(200)
      expect(m.assignments()).toBe(0)
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('is offered the work only after a loaded member while it is being loaded for something else', async () => {
    const m = await mount({}, { second: 'loaded', slowStart: true })
    try {
      m.idle()
      await m.gone(m.M)
      const said = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(true) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 2_000 })
      m.started()
      expect(await said).toMatchObject({ ok: true })
      expect(m.assignments()).toBe(0)
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('#1502: is offered the work only after a loaded member, and stays unloaded when that member takes it (it %s)', async how => {
    const m = await mount({}, { second: 'loaded' })
    try {
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      // M comes first in the team, but it is cold: the loaded member takes the work and M is not woken.
      await m.work()
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 8_000 })
      await wait(300)
      expect(m.resumed).toEqual([])
      expect(m.assignments()).toBe(0)
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['its card', false],
    ['the ticket to prepare for it', true],
  ])('#1502: has the work wait for the unloaded member %s is waking, rather than wake the next one too', async (_what, prepares) => {
    const m = await mount({}, { second: 'unloadable', holdWake: true })
    try {
      if (prepares) await preparesIn(m, m.M, m.N!)
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID) || m.agents.map.has(N_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.resumed).toEqual([M_ID]) }, { timeout: 8_000 })
      // M's wake is still under way: the work waits for it, and the other unloaded member is left alone.
      await wait(500)
      expect(m.resumed).toEqual([M_ID])
      m.openWake()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.assignmentsOf(m.N!)).toBe(0)
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('#1502: has the team\'s health say a wake its work needed was refused, until it is loaded (it %s)', async how => {
    // A budget the test process is always over: every wake for the member's work is refused as memory-budget.
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>)
    try {
      const refused = async (): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === 'member-wake-refused')
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      expect(await refused()).toEqual([])
      await m.work()
      await vi.waitFor(async () => { expect(await refused()).toEqual([expect.objectContaining({ session: M_ID, detail: 'memory-budget' })]) }, { timeout: 8_000 })
      expect(m.assignments()).toBe(0)
      expect(m.resumed).toEqual([])
      // Loaded some other way (the owner opens it): the problem goes, though the failed wake is still recent, and stays
      // gone. Its last event is two hours old, and the sweep, every 50 ms here, leaves it loaded.
      m.agents.map.set(M_ID, m.M)
      m.ctx.emit('agent/created', { agent: m.M as unknown as Agent })
      await vi.waitFor(async () => { expect(await refused()).toEqual([]) }, { timeout: 5_000 })
      await wait(600)
      expect(m.agents.map.has(M_ID)).toBe(true)
      expect(await refused()).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

})

describe('any session that joined sleeps, and is woken by what comes for it (#990)', () => {
  const heard = (agent: TestAgent, text: string): string[] => agent.steered.filter(said => said.includes(text) && !said.startsWith('[A2A reconciliation reminder]'))
  const rowOf = async (m: Awaited<ReturnType<typeof mount>>, id: string): Promise<Record<string, unknown>> => ((await m.hostState()).sessions as Array<Record<string, unknown>>).find(row => row.id === id)!

  it('the router: a request for the team wakes it, and is put to it once', async () => {
    const m = await mount()
    try {
      m.idle(m.R)
      await m.gone(m.R)
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([R_ID])
      expect(heard(m.R, '[superagent candidate]')).toHaveLength(1)
    } finally { await m.dispose() }
  }, 30_000)

  it('one that waits for a person\'s answer stays loaded, however long that takes, and goes on with it', async () => {
    const m = await mount({}, { pair: true })
    try {
      let answer!: (value: unknown) => void
      const asking = m.X as TestAgent; asking.status = 'running'; m.idle(asking, m.Y as TestAgent)
      const asked = (m.ctx as unknown as { waterfall(...args: unknown[]): Promise<unknown> }).waterfall('user-questions/request', { agent: asking, questions: [{ id: 'q', question: 'which side first?' }] }, () => new Promise(go => { answer = go }))
      // Another that has rested as long is gone by then.
      await m.gone(m.Y as TestAgent); await wait(200)
      expect(m.agents.map.get(String(asking.id))).toBe(asking)
      expect((await m.read('/__dsh_a2a/user/sessions')).sessions.find((row: { id: string }) => row.id === String(asking.id))).toMatchObject({ live: true, state: 'stopped', why: 'dialog', waiting: [{ what: 'which side first?' }] })
      const left = { answers: [{ id: 'q', selected: ['left'] }] }; answer(left); expect(await asked).toBe(left)
    } finally { await m.dispose() }
  }, 30_000)

  it('while the router is being loaded, what comes for the team waits for that: each card names the team memory, whose server comes up last', async () => {
    const m = await mount({}, { slowStart: true })
    try {
      const server = memoryOf(m, m.R)
      m.idle(m.R)
      await m.gone(m.R)
      const asked = [await m.sa({ action: 'request', text: '核对一份清单' })]
      await vi.waitFor(() => { expect(m.agents.map.has(R_ID)).toBe(true) }, { timeout: 5_000 })
      asked.push(await m.sa({ action: 'request', text: '再核对一份' }))
      await wait(200)
      expect(m.R.steered).toEqual([])
      server.up = true
      m.started()
      for (const { triggerId } of asked) {
        await vi.waitFor(() => { expect(m.R.steered.some(text => text.includes(triggerId))).toBe(true) }, { timeout: 2_000 })
        expect(m.R.steered.find(text => text.includes(triggerId))).toContain('this team\'s ygl-trees project is')
      }
    } finally { await m.dispose() }
  }, 30_000)

  it('while a member is being loaded for something else, its team\'s work waits for that, and goes to it at once then: the card names the team memory', async () => {
    const m = await mount({}, { slowStart: true })
    try {
      const server = memoryOf(m, m.M)
      m.idle()
      await m.gone(m.M)
      const said = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(true) }, { timeout: 5_000 })
      await m.work()
      await wait(200)
      expect(m.assignments()).toBe(0)
      server.up = true
      m.started()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 2_000 })
      expect(await said).toMatchObject({ ok: true })
      expect(m.M.steered.map(text => text.includes(ASSIGNMENT))).toEqual([false, true])
      expect(m.M.steered[1]).toContain('team memory (ygl-trees), as part of this ticket')
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['other work comes', 'the wake in front is over'])('a member whose wake waits in line behind another: its team\'s work waits for it alone, also when the host is loading it by itself; it has the work when %s, and the card names the team memory', async when => {
    const m = await mount({ wakeMaxConcurrent: 1 } as Partial<Config>, { pair: true, second: 'unloadable', holdWake: true })
    try {
      const server = memoryOf(m, m.M)
      m.idle(m.M, m.N!, m.X)
      await m.gone(m.M, m.N!, m.X)
      const say = async (id: string) => await m.owner('/__dsh_a2a/user/session/prompt', { id, mode: 'queue', text: '看一下清单' }), first = m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '看一下清单' })
      await vi.waitFor(() => { expect(m.resumed).toEqual([X_ID]) }, { timeout: 5_000 })
      const others = [say(M_ID), say(M_ID)], inLine = async (): Promise<unknown> => (await m.hostState()).wakeGuard.queued
      await vi.waitFor(async () => { expect(await inLine()).toBe(1) }, { timeout: 5_000 })
      await m.work()
      await wait(300)
      expect(await inLine()).toBe(1)
      m.agents.map.set(M_ID, m.M)
      m.ctx.emit('agent/created', { agent: m.M as unknown as Agent })
      for (const other of others) expect(await other).toMatchObject({ ok: true })
      await wait(200)
      expect(m.assignments()).toBe(0)
      server.up = true
      if (when === 'other work comes') await m.work(); else m.openWake()
      await vi.waitFor(() => { expect(m.assignments()).toBe(when === 'other work comes' ? 2 : 1) }, { timeout: 2_000 })
      for (const card of m.M.steered.filter(text => text.includes(ASSIGNMENT))) expect(card).toContain('team memory (ygl-trees), as part of this ticket')
      expect([await inLine(), m.resumed]).toEqual([0, [X_ID]])
      m.openWake()
      expect(await first).toMatchObject({ ok: true })
    } finally { await m.dispose() }
  }, 30_000)

  it.each([false, true])('whose wake waits in line behind another: once the host has loaded it by itself, who asked has it at once, however short memory is, unless it was archived meanwhile (%s)', async archived => {
    const m = await mount({ wakeMaxConcurrent: 1, wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { pair: true, holdWake: true })
    try {
      let heapUsed = 500 * MiB
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 900 * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      m.idle(m.M, m.X)
      await m.gone(m.M, m.X)
      const first = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await vi.waitFor(() => { expect(m.resumed).toEqual([M_ID]) }, { timeout: 5_000 })
      const asked = m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '醒一醒' })
      await vi.waitFor(async () => { expect((await m.hostState()).wakeGuard.queued).toBe(1) }, { timeout: 5_000 })
      if (archived) m.ctx.provide('workspaceRegistry' as never, { archivedSessionIds: [X_ID] } as never)
      heapUsed = 3_300 * MiB
      m.agents.map.set(X_ID, m.X)
      m.ctx.emit('agent/created', { agent: m.X as unknown as Agent })
      if (!archived) expect(await Promise.race([asked, wait(1_000)])).toMatchObject({ ok: true })
      m.openWake()
      expect(await first).toMatchObject({ ok: true })
      // The host starts no turn in an archived one.
      expect(await asked).toMatchObject({ ok: !archived })
      expect([heard(m.X, '醒一醒').length, m.resumed]).toEqual([archived ? 0 : 1, [M_ID]])
    } finally { await m.dispose() }
  }, 30_000)

  it('a member that is being loaded for something else and then cannot be: the work waited for it alone, and the next member has it at once', async () => {
    const m = await mount({}, { second: 'unloadable', holdWake: true })
    try {
      m.idle()
      await m.gone(m.M, m.N!)
      const said = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await vi.waitFor(() => { expect(m.resumed).toEqual([M_ID]) }, { timeout: 5_000 })
      await m.work()
      await wait(300)
      expect(m.resumed).toEqual([M_ID])
      m.broken.add(M_ID)
      m.openWake()
      expect((await said).ok).not.toBe(true)
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 3_000 })
    } finally { await m.dispose() }
  }, 30_000)

  it('the router, while a member works: it hears what the member reported meanwhile once, in order, when it is loaded', async () => {
    const m = await mount({}, { holdWake: true })
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await m.gone(m.R)
      noMoreSweeps()
      m.R.steered.length = 0
      for (const [state, summary] of [['progress', '核对到一半'], ['ready', '核对完了']]) expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state, summary })).toMatchObject({ ok: true })
      await wait(100)
      expect([m.resumed, m.R.steered]).toEqual([[R_ID], []])
      m.openWake()
      const reports = [expect.stringContaining('核对到一半'), expect.stringContaining('核对完了')]
      await vi.waitFor(() => { expect(heard(m.R, '[superagent report]')).toEqual(reports) }, { timeout: 5_000 })
      await wait(200)
      expect([m.resumed, heard(m.R, '[superagent report]')]).toEqual([[R_ID], reports])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['', ' when memory is short'])('the router, told something while its runtime is being torn down%s: it is asked awake after that, and hears it once', async short => {
    const m = await mount(short === '' ? {} : { wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { holdTeardown: true })
    try {
      if (short !== '') {
        // What it takes itself is the most of what is in use.
        let heapUsed = 2_000 * MiB
        truncateSync(join(m.home, 'sessions', '2026-12', R_ID, 'session.0001.jsonl.zstd'), 80 * MiB)
        // The host holds it for a moment after its end.
        settle.ms = 400
        let ended = Infinity
        m.ctx.on('agent/disposed', ({ agent }) => { if (String(agent.id) === R_ID) ended = Date.now() })
        collect.frees = () => { if (Date.now() > ended + 150) heapUsed = 480 * MiB }
        m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 2_100 * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      }
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      m.R.steered.length = 0
      expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'ready', summary: '核对完了' })).toMatchObject({ ok: true })
      await wait(100)
      expect([m.resumed, m.R.steered]).toEqual([[], []])
      m.finishTeardown()
      await vi.waitFor(() => { expect(heard(m.R, '核对完了')).toHaveLength(1) }, { timeout: 5_000 })
      await wait(200)
      expect([m.resumed, heard(m.R, '核对完了').length]).toEqual([[R_ID], 1])
    } finally { await m.dispose() }
  }, 30_000)

  it('the router, when its wake is refused: the team\'s health says so, and loaded some other way it hears what it missed first', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>)
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await m.gone(m.R)
      m.R.steered.length = 0
      expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'progress', summary: '核对到一半' })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { expect((await m.state()).health).toContainEqual(expect.objectContaining({ code: 'member-wake-refused', session: R_ID, detail: 'memory-budget' })) }, { timeout: 5_000 })
      // A request waits with the team: it was not put to the router, so the time to decide on it does not run.
      expect(await m.tool('a2a_ticket_request', m.M, { text: '再核一份' })).toMatchObject({ ok: true })
      await wait(200)
      expect(((await m.state()).threads as Array<{ evaluating: { delivered: unknown } | null }>).flatMap(thread => thread.evaluating ?? []).map(row => row.delivered)).toEqual([null])
      expect([m.resumed, m.R.steered]).toEqual([[], []])
      noMoreSweeps()
      m.agents.map.set(R_ID, m.R)
      m.ctx.emit('agent/created', { agent: m.R as unknown as Agent })
      expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'ready', summary: '核对完了' })).toMatchObject({ ok: true })
      await wait(200)
      expect(heard(m.R, '[superagent report]')).toEqual([expect.stringContaining('核对到一半'), expect.stringContaining('核对完了')])
    } finally { await m.dispose() }
  }, 30_000)

  it('the router, when its wake is refused all the while: no more than the last hundred of what it was told are kept', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>)
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await m.gone(m.R)
      m.R.steered.length = 0
      for (let i = 1; i <= 102; i++) expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'progress', summary: `核对到第 ${String(i)} 行` })).toMatchObject({ ok: true })
      m.agents.map.set(R_ID, m.R)
      m.ctx.emit('agent/created', { agent: m.R as unknown as Agent })
      await vi.waitFor(() => { expect(heard(m.R, '[superagent report]')).toHaveLength(100) }, { timeout: 5_000 })
      expect([heard(m.R, '第 2 行'), heard(m.R, '第 3 行').length, heard(m.R, '第 102 行').length]).toEqual([[], 1, 1])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['asleep as it was', {}],
    ['not loaded, and nobody is to sleep any longer', { superagentIdleUnload: false }],
    // What is kept is said as the host starts, not by a sweep.
    ['loaded already', {}],
  ])('the router, when the host is started again before it could be woken, %s: it hears what it was told, once', async (how, config) => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>)
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await m.gone(m.R)
      expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'progress', summary: '核对到一半' })).toMatchObject({ ok: true })
      await m.dispose()
      if (how === 'loaded already') noMoreSweeps()
      again = await mount({ ...config } as Partial<Config>, { home: m.home, ...(how === 'loaded already' ? {} : { loaded: [M_ID] }) })
      const { R } = again
      await vi.waitFor(() => { expect(heard(R, '核对到一半')).toHaveLength(1) }, { timeout: 5_000 })
      expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'kept-words.json'), 'utf8'))).toEqual({})
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it.each([
    ['', {}],
    [', though nobody is to sleep any longer', { superagentIdleUnload: false }],
  ])('nobody is loaded because the host was started again, whether it slept or was awake when it went down: what comes for one wakes it%s', async (_how, config) => {
    const m = await mount({}, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    const row = async (host: typeof m, id: string): Promise<unknown> => ((await host.hostState()).sessions as Array<Record<string, unknown>>).find(session => session.id === id)
    try {
      m.idle(m.X, m.M)
      await m.gone(m.X, m.M)
      const before = await row(m, X_ID)
      expect(before).toMatchObject({ name: 'outside', live: false, asleepSince: expect.any(Number) })
      // What was said in it stays out of the file.
      expect(Object.keys(JSON.parse(readFileSync(join(m.home, 'a2a', 'asleep.json'), 'utf8'))[X_ID]).sort()).toEqual(['name', 'since', 'title'])
      await m.dispose()
      // The host itself has loaded the member by then.
      again = await mount({ ...config } as Partial<Config>, { pair: true, home: m.home, loaded: [R_ID, M_ID] })
      const { resumed, X } = again
      await wait(600)
      expect(resumed).toEqual([])
      expect(await row(again, X_ID)).toEqual(before)
      expect(await row(again, Y_ID)).toMatchObject({ name: 'other', live: false, asleepSince: expect.any(Number) })
      expect(await row(again, M_ID)).toMatchObject({ live: true })
      expect(Object.keys(JSON.parse(readFileSync(join(m.home, 'a2a', 'asleep.json'), 'utf8')))).toEqual([X_ID])
      expect(await again.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '还在吗' })).toMatchObject({ ok: true })
      expect([resumed, heard(X, '还在吗').length]).toEqual([[X_ID], 1])
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  /** What the team's health says once the host counts as started, which takes two minutes. */
  const healthLater = async (host: Awaited<ReturnType<typeof mount>>): Promise<string[]> => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 60_000 })
    try { return ((await host.state()).health as Array<{ code: string }>).map(row => row.code) } finally { vi.useRealTimers() }
  }

  it('a member that was awake when the host went down sleeps too once it is started again: the work that comes wakes it, and runs once', async () => {
    const m = await mount()
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      await m.dispose()
      const started = Date.now()
      again = await mount({}, { home: m.home, loaded: [R_ID] })
      const { resumed, assignments } = again
      await wait(300)
      // Nobody has to open it, and the pages list it asleep since the host was started.
      expect([resumed, await healthLater(again)]).toEqual([[], []])
      expect((await rowOf(again, M_ID)).asleepSince).toBeGreaterThanOrEqual(started)
      // They name it as the host's own list does, and so does the card.
      const shown = { name: 'member', workspace: `/work/${M_ID.slice(-4)}` }
      await vi.waitFor(async () => { expect(await rowOf(again!, M_ID)).toMatchObject({ ...shown, preset: 'superagent-member', live: false }) })
      expect(JSON.stringify(await again.card())).toContain(JSON.stringify(shown).slice(1, -1))
      await again.work()
      await vi.waitFor(() => { expect(assignments()).toBe(1) }, { timeout: 8_000 })
      await wait(300)
      expect([resumed, assignments()]).toEqual([[M_ID], 1])
      // One the host lets go of later has slept since then, and has the name it was given meanwhile.
      const dropped = Date.now()
      again.M.session.title = 'renamed'
      again.drop(again.M)
      expect((await rowOf(again, M_ID)).asleepSince).toBeGreaterThanOrEqual(dropped)
      await vi.waitFor(async () => { expect(await rowOf(again!, M_ID)).toMatchObject({ ...shown, name: 'renamed' }) })
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it('a member in the middle of its work when the host went down is woken once the host is started again, and is given that work again, once', async () => {
    const m = await mount()
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      // Its turn goes on until the host is gone.
      m.M.steer = (() => { m.M.status = 'running'; m.ctx.emit('agent/status', { agent: m.M as unknown as Agent, status: 'running' }) }) as never
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.M.status).toBe('running') }, { timeout: 8_000 })
      await m.dispose()
      again = await mount({}, { home: m.home, loaded: [R_ID] })
      const { resumed, M, assignments } = again
      await vi.waitFor(() => { expect(assignments()).toBe(1) }, { timeout: 8_000 })
      await wait(300)
      expect([resumed, heard(M, ticket_id).length]).toEqual([[M_ID], 1])
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it('a router that was awake when the host went down sleeps too once it is started again: what it is told wakes it, and it hears it once', async () => {
    const m = await mount()
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      await m.dispose()
      again = await mount({}, { home: m.home, loaded: [M_ID] })
      const { resumed, R } = again
      expect(await again.tool('a2a_ticket_report', again.M, { ticket_id, state: 'progress', summary: '核对到一半' })).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(heard(R, '核对到一半')).toHaveLength(1) }, { timeout: 5_000 })
      await wait(300)
      expect([resumed, heard(R, '核对到一半').length]).toEqual([[R_ID], 1])
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it.each([
    ['is never to be woken', { wakeExcludeSessions: [M_ID] }, {}, [], []],
    ['has a log the wake guard does not load', { wakeMemoryBudgetMiB: 100 }, { logBytes: 60 * 1024 * 1024 }, [], ['member-not-loaded', 'session-log-oversized']],
    ['has no log any longer', {}, {}, [M_ID], ['member-not-loaded']],
    ['cannot be loaded, as the host has no way to', {}, { noWakeFace: true }, [], ['member-not-loaded']],
  ])('a member that was awake when the host went down and %s stays as it is once the host is started again', async (what, config, opts, tried, said) => {
    const m = await mount({ ...config } as Partial<Config>, opts)
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      await m.dispose()
      if (what === 'has no log any longer') rmSync(join(m.home, 'sessions', '2026-12', M_ID), { recursive: true })
      again = await mount({ ...config } as Partial<Config>, { ...opts, home: m.home, loaded: [R_ID] })
      for (const id of tried) again.broken.add(id)
      await again.work()
      await wait(500)
      expect([again.resumed, again.assignments()]).toEqual([tried, 0])
      expect(await healthLater(again)).toEqual(said)
      expect((await rowOf(again, M_ID))?.asleepSince).toBeUndefined()
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it('a session is listed as asleep while the host replaces what loads a session, and to read that throws', async () => {
    const m = await mount({}, { noWakeFace: true })
    try {
      m.ctx.provide('sessionController', { get resolveAgent(): never { throw new Error('it is being replaced') }, list: async () => ({ items: [] }) } as never)
      m.drop(m.M)
      expect(await rowOf(m, M_ID)).toMatchObject({ asleepSince: expect.any(Number) })
    } finally { await m.dispose() }
  }, 30_000)

  it.each([['sleeps', 'insert'], ['sleeps', 'trigger'], ['is not loaded', 'trigger']])('a member that %s when a card waiting for it is released (%s): it is told of the card, once', async (how, then) => {
    const looks = vi.spyOn(SuperagentHost.prototype, 'castCard')
    const m = await mount({}, { observer: true })
    try {
      expect(await m.owner('/__dsh_a2a/superagent', { action: 'settings', settings: { observerCast: true } })).toMatchObject({ ok: true })
      expect(await m.tool('a2a_card_cast', m.O, { session_id: M_ID, template_id: 't', reason: '核对', basis: 'none: 属主要求', mode: 'release', when: 'idle:10', then })).toMatchObject({ ok: true, mode: 'release' })
      const team = looks.mock.contexts[0] as SuperagentHost
      if (how === 'sleeps') m.idle(); else m.drop(m.M)
      await m.gone(m.M)
      team.releaseTick()
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 })
      team.releaseTick()
      vi.useRealTimers()
      expect((await m.tool('a2a_card_queue', m.O, {})).releases).toEqual([expect.objectContaining({ state: 'released' })])
      await vi.waitFor(() => { expect(heard(m.M, '[superagent card]')).toHaveLength(1) }, { timeout: 5_000 })
      await wait(200)
      expect([m.resumed, heard(m.M, '[superagent card]').length]).toEqual([[M_ID], 1])
    } finally { vi.useRealTimers(); looks.mockRestore(); await m.dispose() }
  }, 30_000)

  it('out of the network, a session counts as asleep no longer, and what the router was told meanwhile is kept no longer', async () => {
    const m = await mount({}, { pair: true })
    const kept = (): string[][] => ['kept-words.json', 'asleep.json'].map(file => Object.keys(JSON.parse(readFileSync(join(m.home, 'a2a', file), 'utf8'))).sort())
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R, m.X)
      await m.gone(m.R, m.X)
      m.broken.add(R_ID)
      await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'progress', summary: '核对到一半' })
      await m.dispose()
      // While nobody can tell who has joined, nobody is taken to have left.
      const joined = join(m.home, 'a2a', 'joined.json'), who = readFileSync(joined, 'utf8')
      writeFileSync(joined, 'not json')
      again = await mount({}, { pair: true, home: m.home, loaded: [M_ID] })
      await wait(300)
      expect(kept()).toEqual([[R_ID], [R_ID, X_ID].sort()])
      await again.dispose()
      writeFileSync(joined, who)
      // The router is not even marked as asleep: its log could not be read when it was asked for.
      const marks = join(m.home, 'a2a', 'asleep.json'), { [R_ID]: _, ...others } = JSON.parse(readFileSync(marks, 'utf8')) as Record<string, unknown>
      writeFileSync(marks, JSON.stringify(others))
      again = await mount({}, { pair: true, home: m.home, loaded: [M_ID] })
      again.broken.add(R_ID)
      await wait(300)
      expect(kept()).toEqual([[R_ID], [X_ID]])
      for (const id of [R_ID, X_ID]) expect(await again.owner('/__dsh_a2a/leave', { id })).toEqual({ id })
      await vi.waitFor(() => { expect(kept()).toEqual([[], []]) }, { timeout: 5_000 })
      expect(readFileSync(join(m.home, 'a2a', 'plugin.log'), 'utf8')).toContain('left the network, and what was kept for it is dropped (1)\n')
      // Its log is still there, but nothing the team has for it wakes it.
      expect(await healthLater(again)).toEqual(['router-not-loaded'])
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it('while two do not finish their unload no other is begun: the router still hears, and its member gets the work', async () => {
    const m = await mount({}, { pair: true, holdTeardown: true })
    try {
      m.idle(m.R, m.M, m.X, m.Y)
      const why = async (): Promise<unknown> => Object.fromEntries(((await m.hostState()).sessions as Array<{ id: string; awake?: unknown }>).map(row => [row.id, row.awake]))
      await vi.waitFor(async () => { expect(await why()).toEqual({ [X_ID]: ['unloading'], [Y_ID]: ['unloading'], [R_ID]: ['unloads-stuck'], [M_ID]: ['unloads-stuck'] }) }, { timeout: 8_000 })
      // Nor when one of the two leaves the network meanwhile.
      expect(await m.owner('/__dsh_a2a/leave', { id: X_ID })).toEqual({ id: X_ID })
      await wait(300)
      expect(await why()).toMatchObject({ [R_ID]: ['unloads-stuck'], [M_ID]: ['unloads-stuck'] })
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.finishTeardown()
      await m.gone(m.X, m.Y)
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('the watchers the host opens on a session\'s folder are opened for no session: one that sleeps would stay in memory for them', async () => {
    const m = await mount()
    try {
      const asked: unknown[] = []
      const load = (): void => { m.agents.turn.run(m.M, () => { m.ctx.emit('agent/created', { agent: m.M as unknown as Agent }) }) }
      m.ctx.provide('workingDirectory' as never, { get: (session: unknown) => session === m.M.session ? '/work/member' : '/' } as never)
      const skills = { list: async (of: { cwd: string; scope: unknown }): Promise<unknown[]> => { asked.push([of.cwd, of.scope === m.M, m.agents.turn.getStore()]); return [] } }
      m.ctx.provide('skills' as never, skills as never)
      load()
      await vi.waitFor(() => { expect(asked).toEqual([['/work/member', true, undefined]]) }, { timeout: 5_000 })
      // A host that cannot tell loads the session all the same.
      skills.list = () => { throw new Error('no skills') }
      expect(load).not.toThrow()
      // Nor does the host, which waits for whoever listens, wait for a list that never comes.
      skills.list = () => new Promise(() => {})
      expect(await Promise.race([m.ctx.serial('agent/created', { agent: m.M as unknown as Agent } as never).then(() => 'loaded'), wait(2_000)])).toBe('loaded')
    } finally { await m.dispose() }
  }, 30_000)

  it('the router, archived while it sleeps: nothing is kept for it', async () => {
    const m = await mount()
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.R)
      await m.gone(m.R)
      m.ctx.provide('workspaceRegistry' as never, { archivedSessionIds: [R_ID] } as never)
      await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'progress', summary: '核对到一半' })
      await wait(200)
      expect([m.resumed, existsSync(join(m.home, 'a2a', 'kept-words.json'))]).toEqual([[], false])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['its router passes the answer on, and nobody is woken', 'router-note', []],
    ['it is woken to hear the answer, when the router cannot be told', 'note', [X_ID]],
  ])('who asked a session that is a team\'s member by the time it answers: %s', async (_, receipt, resumed) => {
    const m = await mount({}, { pair: true })
    try {
      m.Y.mute = true
      const sent = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '核对一份清单', async: true })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect(await m.owner('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id: Y_ID })).toMatchObject({ ok: true })
      m.idle(m.X)
      await m.gone(m.X)
      if (receipt === 'note') Reflect.deleteProperty(m.R, 'followup')
      const said = { team: 'dsh/a7777777', message: `[A2A receipt] task ${String(sent.task_id)} 核对完了` }
      const answered = await m.ctx.tools.execute({ callId: 'answer' as never, name: 'a2a_route', arguments: said, agent: m.Y, signal: new AbortController().signal }) as { value?: unknown }
      expect(answered.value, JSON.stringify(answered)).toMatchObject({ ok: true, receipt, settled: false })
      await vi.waitFor(() => { expect(heard(receipt === 'note' ? m.X : m.R, '核对完了')).toHaveLength(1) }, { timeout: 5_000 })
      expect(m.resumed).toEqual(resumed)
    } finally { await m.dispose() }
  }, 30_000)

  it('who asked for the work, when its wake is refused: the answer waits with the team, and is said once when it is loaded', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>, { second: 'loaded' })
    try {
      const { trigger_id } = await m.tool('a2a_ticket_request', m.M, { text: '核对一份清单' })
      await vi.waitFor(() => { expect(heard(m.R, String(trigger_id))).toHaveLength(1) }, { timeout: 8_000 })
      const routed = await m.tool('superagent_route', m.R, { items: [{ trigger_id, kind: 'accept', title: '核对一份清单', scope: '核对一份清单', reason: '成员要的', member: N_ID }] })
      const ticket_id = String(routed.results?.[0]?.ticket_id)
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 8_000 })
      expect(await m.tool('a2a_ticket_report', m.N!, { ticket_id, state: 'ready', summary: '核对完了' })).toMatchObject({ ok: true })
      m.idle(m.M)
      await m.gone(m.M)
      noMoreSweeps()
      expect(await m.tool('superagent_reply', m.R, { purpose: 'result', ticket_id, text: '清单没有缺项' })).toMatchObject({ ok: true })
      await vi.waitFor(async () => { expect((await m.state()).health).toContainEqual(expect.objectContaining({ code: 'reply-undelivered', session: M_ID, count: 1 })) }, { timeout: 5_000 })
      m.agents.map.set(M_ID, m.M)
      m.ctx.emit('agent/created', { agent: m.M as unknown as Agent })
      await vi.waitFor(() => { expect(heard(m.M, '清单没有缺项')).toHaveLength(1) }, { timeout: 5_000 })
      await wait(200)
      expect([m.resumed, heard(m.M, '清单没有缺项').length]).toEqual([[], 1])
    } finally { await m.dispose() }
  }, 30_000)

  it('a member, as the observer reads it: idle, with its last turns, and it is not loaded for that', async () => {
    const m = await mount({}, { observer: true })
    try {
      const time = Date.now() - 2 * 3_600_000
      m.M.session.events.splice(0, m.M.session.events.length,
        { type: 'turn/start', time, data: { turn: 3 } },
        { type: 'tool/call', time, data: { callId: 'c1', name: 'bash' } },
        { type: 'tool/result', time, data: { message: { toolCallId: 'c1', isError: true }, error: { code: 'exit-1' } } },
        { type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text: '清单缺一页' }] } } },
        { type: 'turn/end', time, data: { turn: 3, reason: { kind: 'completed' } } })
      await m.gone(m.M)
      const read = async (view: string): Promise<Record<string, any>> => await m.tool('a2a_ticket_read', m.O, { kind: 'context', session_id: M_ID, view })
      const summary = await read('summary')
      expect(summary).toMatchObject({ ok: true, state: 'idle', lastStopReason: 'completed' })
      expect(Math.round(summary.idleMs / 60_000)).toBe(120)
      expect(await read('turns')).toMatchObject({ ok: true, turns: [{ turnIndex: 3, assistantText: '清单缺一页' }] })
      expect(await read('errors')).toMatchObject({ ok: true, errors: [{ tool: 'bash', code: 'exit-1' }] })
      expect(m.resumed).toEqual([])
      // Its observer reads them, and nobody else: the state shows who it is.
      expect(Object.keys(await rowOf(m, M_ID)).sort()).toEqual(['accepting', 'asleepSince', 'canvasTeams', 'id', 'joined', 'label', 'live', 'memberRef', 'name', 'preset', 'team'])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('a member with a tool that only its own session has: the team\'s health does not call the tool missing (it %s)', async how => {
    const m = await mount()
    try {
      Object.assign(m.M.ctx, { [Symbol('dsh.scope')]: {}, tools: { schemas: () => [{ name: 'seat_notes' }] } })
      const missing = async (): Promise<unknown[]> => (await m.state()).health.filter((row: Record<string, unknown>) => row.code === 'extra-tool-unresolved')
      expect(await m.owner('/__dsh_a2a/superagent', { action: 'settings', settings: { extraTools: { member: ['seat_notes'] } } })).toMatchObject({ ok: true })
      expect(await missing()).toEqual([])
      if (how === 'sleeps') m.idle(m.M); else m.drop(m.M)
      await m.gone(m.M)
      expect(await missing()).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('the observer: it is still the team\'s observer, and a member\'s question wakes it first', async () => {
    const m = await mount({}, { observer: true })
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.O)
      await m.gone(m.O)
      noMoreSweeps()
      expect((await m.state()).settings).toMatchObject({ observers: [O_ID] })
      expect(await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'blocked', summary: '缺一份原件', question: '用哪一份清单？', options: ['旧的', '新的'], recommended: '新的' })).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(heard(m.O, '用哪一份清单？')).toHaveLength(1) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([O_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it('the observer, when its wake is refused: the team\'s health says so', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>, { observer: true })
    try {
      const ticket_id = await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      m.idle(m.O)
      await m.gone(m.O)
      await m.tool('a2a_ticket_report', m.M, { ticket_id, state: 'blocked', summary: '缺一份原件', question: '用哪一份清单？', options: ['旧的', '新的'], recommended: '新的' })
      await vi.waitFor(async () => { expect((await m.state()).health).toContainEqual(expect.objectContaining({ code: 'member-wake-refused', session: O_ID, detail: 'memory-budget' })) }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('a team builder that %s: what the owner asks of it and answers it wakes it, it hears each once, and its thread shows what it said', async how => {
    const m = await mount({}, { observer: true, pair: true })
    const face = '/__dsh_a2a/superagent/builder'
    /** Two hours go by. */
    const sleep = async (): Promise<void> => {
      if (how === 'is not loaded') { m.drop(m.X); m.resumed.length = 0; return }
      for (const event of m.X.session.events as Array<{ time: number }>) event.time -= 2 * 3_600_000
      m.drop(m.X)
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 2 * 3_600_000 })
      m.agents.map.set(X_ID, m.X)
      m.ctx.emit('agent/created', { agent: m.X as unknown as Agent })
      vi.useRealTimers()
      await m.gone(m.X)
      m.resumed.length = 0
    }
    try {
      if (how === 'sleeps') m.idle(m.X); else m.drop(m.X)
      await m.gone(m.X)
      m.X.session.events.length = 0
      await vi.waitFor(async () => { expect((await m.read(`${face}?view=builders`)).builders).toEqual([expect.objectContaining({ session: X_ID, name: 'outside', live: true })]) }, { timeout: 5_000 })
      const asked = await m.owner(face, { action: 'request', builder: X_ID, scene: 'new-team', text: '起草一个团队' })
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: true, delivered: true })
      expect([m.resumed, heard(m.X, '起草一个团队').length]).toEqual([[X_ID], 1])
      await sleep()
      expect(await m.owner(face, { action: 'answer', id: asked.id, text: '两席就够' })).toMatchObject({ ok: true })
      expect([m.resumed, heard(m.X, '两席就够').length]).toEqual([[X_ID], 1])
      await sleep()
      const { thread } = await m.read(`${face}?view=thread&id=${String(asked.id)}`)
      expect((thread.replies as Array<{ text: string }>).map(reply => reply.text)).toEqual(['noted by outside', 'noted by outside'])
      expect(m.resumed).toEqual([X_ID])
      // One that cannot be loaded is not running, as the owner is told, and hears nothing later.
      await sleep()
      m.broken.add(X_ID)
      expect(await m.owner(face, { action: 'request', builder: X_ID, scene: 'new-team', text: '再加一席' })).toMatchObject({ ok: false, code: 'not-live' })
      expect(heard(m.X, '再加一席')).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('a team builder whose teardown takes too long is told nothing, then or later: the owner hears that it is not running', async () => {
    const m = await mount({}, { observer: true, pair: true, holdTeardown: true })
    try {
      m.idle(m.X)
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      expect(await m.owner('/__dsh_a2a/superagent/builder', { action: 'request', builder: X_ID, scene: 'new-team', text: '起草一个团队' })).toMatchObject({ ok: false, code: 'not-live' })
      m.finishTeardown()
      await wait(300)
      expect(m.X.steered).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([['sleeps', '「other」（自动生成）'], ['is not loaded', '「other」']])('a session that %s and gets a title from a blueprint: it is loaded when the blueprint is carried out, and has the title', async (how, before) => {
    const m = await mount({}, { observer: true, pair: true })
    try {
      if (how === 'sleeps') m.idle(m.Y); else m.drop(m.Y)
      await m.gone(m.Y)
      const proposed = await m.tool('superagent_blueprint_propose', m.X, { summary: '改一个标题', ops: [{ op: 'session.title.set', params: { session: Y_ID, title: '对账席' } }] })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      // Whether a person set the title it has is not known of one the host has not loaded: nothing is said of that.
      await vi.waitFor(async () => { expect(JSON.stringify(await m.read(`/__dsh_a2a/superagent/builder?view=blueprint&id=${String(proposed.id)}`))).toContain(`现在：${before}\\n`) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([])
      expect(await m.owner('/__dsh_a2a/superagent/consent', { kind: 'blueprint', proposalId: proposed.id, contentHash: proposed.consentHash, decision: 'approve' })).toMatchObject({ ok: true })
      const applied = await m.tool('superagent_blueprint_apply', m.X, { id: proposed.id })
      expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true })
      expect([m.resumed, m.Y.session.title]).toEqual([[Y_ID], '对账席'])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['sleeps', false],
    ['is being unloaded', true],
  ])('a session bound to a node, when what the node waited for is done and it %s: it is woken, and hears that once', async (_, holdTeardown) => {
    let pull: Record<string, unknown> = { state: 'open' }, asked: Promise<void> = Promise.resolve(), answer: () => void = () => {}
    const real = globalThis.fetch
    vi.stubEnv('GITHUB_TOKEN', 'test-token')
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!url.startsWith('https://api.github.com/')) return await real(url, init)
      await asked
      return new Response(JSON.stringify(pull))
    })
    // A node is written with the host's key only.
    const keyed = { apiKey: 'the-host-key' }
    let m = await mount(keyed, { pair: true })
    try {
      for (const body of [{ action: 'create', name: 'chief' }, { action: 'bind', name: 'chief', session: X_ID }, { action: 'track', name: 'chief', ref: 'o/r#172' }]) {
        const done = await m.owner('/__dsh_a2a/nodes', body)
        expect(done, JSON.stringify(done)).toMatchObject({ ok: true })
      }
      await vi.waitFor(async () => { expect((await m.read('/__dsh_a2a/nodes?name=chief')).tasks).toEqual([expect.objectContaining({ state: 'open' })]) }, { timeout: 5_000 })
      await m.dispose()
      // The host checks again when it starts; by the time GitHub answers, the session sleeps.
      pull = { state: 'closed', pull_request: { merged_at: new Date().toISOString() } }
      asked = new Promise(resolve => { answer = resolve })
      m = await mount(keyed, { pair: true, home: m.home, holdTeardown })
      m.idle(m.X)
      if (holdTeardown) await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 }); else await m.gone(m.X)
      answer()
      await wait(200)
      m.finishTeardown()
      await vi.waitFor(() => { expect(heard(m.X, '[节点复盘] o/r#172 已合并')).toHaveLength(1) }, { timeout: 5_000 })
      await wait(200)
      expect([m.resumed, heard(m.X, '[节点复盘]').length, heard(m.Y, '[节点复盘]')]).toEqual([[X_ID], 1, []])
      // Nothing is owed that the next session with this node would be told once more.
      expect((await m.read('/__dsh_a2a/nodes?name=chief')).tasks).toEqual([expect.not.objectContaining({ remind_pending: true })])
    } finally { answer(); await m.dispose() }
  }, 30_000)

  it.each([true, false])('two sessions outside the team: a task wakes the one, which stays loaded until it has answered, and the answer wakes the other (superagent: %s)', async superagent => {
    const m = await mount({ superagent } as Partial<Config>, { pair: true })
    try {
      m.Y.mute = true
      m.idle(m.Y)
      await m.gone(m.Y)
      const sent = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect([m.resumed, heard(m.Y, '看一下清单').length]).toEqual([[Y_ID], 1])
      // X waits for the answer, and sleeps meanwhile.
      m.idle(m.X)
      await m.gone(m.X)
      expect((await rowOf(m, Y_ID)).awake).toContain('unsettled-tasks')
      const answered = await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: `[A2A receipt] task ${String(sent.task_id)} 看过了`, async: true })
      expect(answered, JSON.stringify(answered)).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(heard(m.X, '看过了')).toHaveLength(1) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([Y_ID, X_ID])
      await vi.waitFor(async () => { expect((await rowOf(m, Y_ID)).awake).not.toContain('unsettled-tasks') }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['sleeps', false],
    ['is being unloaded', true],
    ['is not loaded', false],
  ])('a session that waits for an answer and %s, once the other was reminded of it in vain: it is woken to be told, and told once', async (how, holdTeardown) => {
    const m = await mount({}, { pair: true, holdTeardown })
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      m.Y.mute = true
      expect(await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })).toMatchObject({ ok: true })
      if (holdTeardown) {
        m.idle(m.X)
        await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      } else {
        // So is the router, which has nothing to do with it.
        if (how === 'sleeps') m.idle(m.X, m.R); else m.drop(m.X, m.R)
        await m.gone(m.X, m.R)
      }
      // The host looks for overdue receipts once a minute, and whenever a session falls idle.
      const look = async (later = 0): Promise<void> => { now += later; m.ctx.emit('agent/status', { agent: m.Y as unknown as Agent, status: 'idle' }); await wait(50) }
      for (const later of [0, REMINDER_MIN_MS, 600_000]) await look(later)
      expect([m.Y.steered.filter(said => said.startsWith('[A2A reconciliation reminder]')).length, m.resumed]).toEqual([3, []])
      await look(REMINDER_WARNING_MS)
      if (holdTeardown) {
        m.finishTeardown()
        await m.gone(m.X)
        expect(heard(m.X, '[A2A reconciliation notice]')).toEqual([])
        await look()
      }
      await vi.waitFor(() => { expect(m.resumed).toEqual([X_ID]) }, { timeout: 5_000 })
      for (let i = 0; i < 3; i++) await look()
      expect(heard(m.X, '[A2A reconciliation notice]')).toHaveLength(1)
    } finally { clock.mockRestore(); await m.dispose() }
  }, 30_000)

  it('a session whose answer could not be delivered stays loaded: the answer goes out in its name once the other can be woken', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>, { pair: true })
    try {
      m.Y.mute = true
      const sent = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      m.idle(m.X)
      await m.gone(m.X)
      expect(await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: `[A2A receipt] task ${String(sent.task_id)} 看过了`, async: true })).toMatchObject({ ok: false })
      m.idle(m.Y)
      await wait(300)
      expect([m.resumed, (await rowOf(m, Y_ID)).awake]).toEqual([[], ['unsettled-tasks']])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['at', 'idle:10'])('a session the owner armed a release for (%s) is loaded for it once the host is started again, and hears it once', async when => {
    const m = await mount({}, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    const clock = vi.spyOn(Date, 'now')
    try {
      const start = Date.now(), releases = async (host: typeof m): Promise<unknown[]> => (await host.read('/__dsh_a2a/user/session/releases')).releases.map((row: { state: string }) => row.state)
      expect(await m.owner('/__dsh_a2a/user/session/release', { action: 'arm', id: Y_ID, then: 'queue', when: when === 'at' ? `at:${new Date(start + 600_000).toISOString()}` : when, text: '再看一遍' })).toMatchObject({ ok: true, state: 'armed' })
      await m.dispose()
      clock.mockImplementation(() => start + 11 * 60_000)
      again = await mount({}, { pair: true, home: m.home, loaded: [R_ID, M_ID, X_ID] })
      const { resumed, Y } = again
      await vi.waitFor(() => { expect(resumed).toEqual([Y_ID]) }, { timeout: 5_000 })
      await wait(200)
      clock.mockImplementation(() => start + 22 * 60_000)
      await vi.waitFor(async () => { expect(await releases(again!)).toEqual(['released']) }, { timeout: 5_000 })
      await wait(200)
      expect([resumed, heard(Y, '再看一遍').length]).toEqual([[Y_ID], 1])
    } finally { clock.mockRestore(); await (again ?? m).dispose() }
  }, 30_000)

  it('a session that is just being reset throws when it is asked awake: one failed try, and the next ten minutes later (#756)', async () => {
    const clock = vi.spyOn(Date, 'now'), m = await mount({}, { pair: true })
    try {
      const start = Date.now()
      expect(await m.owner('/__dsh_a2a/user/session/release', { action: 'arm', id: Y_ID, then: 'queue', when: `at:${new Date(start + 600_000).toISOString()}`, text: '再看一遍' })).toMatchObject({ ok: true, state: 'armed' })
      m.resetting.add(Y_ID)
      m.drop(m.Y)
      await vi.waitFor(() => { expect(m.resumed).toEqual([Y_ID]) }, { timeout: 5_000 })
      await wait(400)
      expect(m.resumed).toEqual([Y_ID])
      m.resetting.delete(Y_ID)
      clock.mockImplementation(() => start + 11 * 60_000)
      await vi.waitFor(() => { expect(heard(m.Y, '再看一遍')).toHaveLength(1) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([Y_ID, Y_ID])
    } finally { clock.mockRestore(); await m.dispose() }
  }, 30_000)

  it('a message left queued in a session that went down with the host is listed though the session is not loaded, and loads nobody', async () => {
    const m = await mount({ parkedFollowupGraceMs: 0 }, { pair: true })
    try {
      (m.Y.inbox as unknown as { nextTurn: unknown[] }).nextTurn.push({ id: 'a2a-followup-left', role: 'user', content: [], source: { kind: 'a2a-relay', taskId: 'task-left' } })
      m.drop(m.Y)
      await vi.waitFor(async () => { expect((await m.hostState()).parkedFollowups).toEqual([expect.objectContaining({ sessionId: Y_ID, messageId: 'a2a-followup-left', taskId: 'task-left' })]) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('a session that owed an answer when the host went down is woken once the host is started again, and reminded', async () => {
    const m = await mount({}, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    const clock = vi.spyOn(Date, 'now')
    try {
      m.Y.mute = true
      expect(await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(heard(m.Y, '看一下清单')).toHaveLength(1) }, { timeout: 5_000 })
      await m.dispose()
      const later = Date.now() + 3 * 3_600_000
      clock.mockImplementation(() => later)
      again = await mount({}, { pair: true, home: m.home, loaded: [R_ID, M_ID, X_ID] })
      const { ctx, resumed, X, Y } = again
      Y.mute = true
      // The host looks for overdue receipts once a minute, and whenever a session falls idle.
      const look = async (): Promise<void> => { ctx.emit('agent/status', { agent: X as unknown as Agent, status: 'idle' }); await wait(100) }
      await look()
      await vi.waitFor(() => { expect(resumed).toEqual([Y_ID]) }, { timeout: 5_000 })
      for (let i = 0; i < 3; i++) await look()
      expect([resumed, Y.steered.filter(said => said.startsWith('[A2A reconciliation reminder]')).length]).toEqual([[Y_ID], 1])
    } finally { clock.mockRestore(); await (again ?? m).dispose() }
  }, 30_000)

  it('an answer goes out as soon as who waits for it is loaded, when it could not be woken before', async () => {
    const m = await mount({}, { pair: true })
    try {
      m.Y.mute = true
      const sent = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })
      m.idle(m.X)
      await m.gone(m.X)
      m.broken.add(X_ID)
      expect(await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: `[A2A receipt] task ${String(sent.task_id)} 看过了`, async: true })).toMatchObject({ ok: false })
      m.broken.delete(X_ID)
      expect(await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '还在吗' })).toMatchObject({ ok: true })
      await vi.waitFor(() => { expect(heard(m.X, '看过了')).toHaveLength(1) }, { timeout: 5_000 })
      await vi.waitFor(async () => { expect((await rowOf(m, Y_ID)).awake).not.toContain('unsettled-tasks') }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 30_000)

  it('an answer that could not be delivered goes out once the host is started again, though who gave it is not loaded', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    const clock = vi.spyOn(Date, 'now')
    try {
      m.Y.mute = true
      const sent = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      m.idle(m.X)
      await m.gone(m.X)
      expect(await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: `[A2A receipt] task ${String(sent.task_id)} 看过了`, async: true })).toMatchObject({ ok: false })
      await m.dispose()
      const later = Date.now() + RECEIPT_UNLOADED_RETRY_MS
      clock.mockImplementation(() => later)
      again = await mount({}, { pair: true, home: m.home, loaded: [R_ID, M_ID] })
      const { ctx, resumed, R, X } = again
      ctx.emit('agent/status', { agent: R as unknown as Agent, status: 'idle' })
      await vi.waitFor(() => { expect(heard(X, '看过了')).toHaveLength(1) }, { timeout: 5_000 })
      expect(resumed).toEqual([Y_ID, X_ID])
    } finally { clock.mockRestore(); await (again ?? m).dispose() }
  }, 30_000)

  it('a session that took over another\'s task stays loaded until it has answered, and the other sleeps', async () => {
    const m = await mount({}, { pair: true })
    try {
      m.X.mute = m.Y.mute = true
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/canvas/pair', message: '看一下清单' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      const over = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '你来看', handoff_task_id: String(sent.task_id), async: true })
      expect(over, JSON.stringify(over)).toMatchObject({ ok: true })
      m.idle(m.X, m.Y)
      await m.gone(m.X)
      await wait(200)
      expect((await rowOf(m, Y_ID)).awake).toEqual(['unsettled-tasks'])
      // The host looks for overdue answers whenever a session falls idle: who handed the task on owes nothing, and is left asleep.
      for (let i = 0; i < 3; i++) { m.ctx.emit('agent/status', { agent: m.R as unknown as Agent, status: 'idle' }); await wait(100) }
      expect(m.resumed).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it('a session that took over another\'s task is the one woken for it once the host is started again, and the one reminded, though the other had been before', async () => {
    const m = await mount({}, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    const clock = vi.spyOn(Date, 'now')
    const reminders = (agent: TestAgent): number => agent.steered.filter(said => said.startsWith('[A2A reconciliation reminder]')).length
    try {
      m.X.mute = m.Y.mute = true
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/canvas/pair', message: '看一下清单' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      const first = Date.now() + 3 * 3_600_000
      clock.mockImplementation(() => first)
      m.ctx.emit('agent/status', { agent: m.X as unknown as Agent, status: 'idle' })
      await vi.waitFor(() => { expect(reminders(m.X)).toBe(1) }, { timeout: 5_000 })
      const over = await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '你来看', handoff_task_id: String(sent.task_id), async: true })
      expect(over, JSON.stringify(over)).toMatchObject({ ok: true })
      await m.dispose()
      clock.mockImplementation(() => first + 3_600_000)
      again = await mount({}, { pair: true, home: m.home, loaded: [R_ID, M_ID] })
      const { ctx, resumed, R, X, Y } = again
      Y.mute = true
      const look = async (): Promise<void> => { ctx.emit('agent/status', { agent: R as unknown as Agent, status: 'idle' }); await wait(100) }
      await look()
      await vi.waitFor(() => { expect(resumed).toEqual([Y_ID]) }, { timeout: 5_000 })
      for (let i = 0; i < 3; i++) await look()
      expect([resumed, reminders(X), reminders(Y)]).toEqual([[Y_ID], 0, 1])
    } finally { clock.mockRestore(); await (again ?? m).dispose() }
  }, 30_000)

  it('a session outside the team: a message nobody expects a receipt for does not keep it loaded', async () => {
    const m = await mount({}, { pair: true })
    try {
      m.X.mute = true
      expect(await m.tell('dsh/a7777777', '知会一声')).toMatchObject({ delivered: true, receipt: 'none' })
      await vi.waitFor(async () => { expect((await m.hostState()).tasks).toContainEqual(expect.objectContaining({ taskId: 'just-so-you-know', receiptExpected: false, status: 'pending' })) }, { timeout: 5_000 })
      expect(heard(m.X, '知会一声')).toHaveLength(1)
      m.idle(m.X)
      await m.gone(m.X)
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['another session sends it', 'dsh/a7777777'],
    ['another session sends its canvas', 'dsh/canvas/pair'],
    ['the owner sends its canvas', 'dsh/canvas/pair'],
  ])('is handed what %s while its runtime is being torn down once that is done, on the runtime loaded after it', async (by, team) => {
    const m = await mount({}, { pair: true, holdTeardown: true })
    try {
      m.idle(m.X)
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      const sent = by.startsWith('the owner') ? m.owner('/__dsh_a2a/dispatch', { team, message: '看一下清单' }) : m.tool('a2a_route', m.Y, { team, message: '看一下清单', async: true })
      await wait(100)
      expect([m.resumed, m.X.steered]).toEqual([[], []])
      m.finishTeardown()
      expect(await sent).toMatchObject({ ok: true })
      expect([m.resumed, heard(m.X, '看一下清单').length]).toEqual([[X_ID], 1])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['sleeps', 'is not loaded'])('is listed where the loaded ones are while it %s, and keeps its place on its canvas', async how => {
    const m = await mount({ teamScope: true } as Partial<Config>, { pair: true })
    try {
      const cwd = mkdtempSync(join(tmpdir(), 'sa-idle-unload-seat-'))
      for (const a of [m.X, m.M]) Object.assign(a.session, { header: { cwd } })
      if (how === 'sleeps') m.idle(m.X, m.M); else m.drop(m.X, m.M)
      await m.gone(m.X, m.M)
      const listed = async (): Promise<Array<Record<string, unknown>>> => (await m.tool('a2a_teams', m.Y, {})).teams
      await vi.waitFor(async () => { expect(await listed()).toContainEqual(expect.objectContaining({ team: 'dsh/a7777777', name: 'outside', workspace: cwd, description: 'cold — not loaded; routing here wakes the session' })) }, { timeout: 5_000 })
      const teams = await listed()
      expect(teams.find(row => row.name === 'pair')).toMatchObject({ description: 'canvas team — 2 members, 2 live' })
      // Another session's row shows only to one that shares a canvas with it.
      expect(teams.map(row => row.team)).not.toContain('dsh/b1111111')
      expect((await m.read('/__dsh_a2a/user/sessions?team=dsh/a7777777')).sessions).toEqual([expect.objectContaining({ id: X_ID, name: 'outside', team: 'dsh/a7777777' })])
      expect((await m.read('/__dsh_a2a/superagent/builder')).candidates).toContainEqual(expect.objectContaining({ session: X_ID, name: 'outside' }))
      expect((await m.read('/__dsh_a2a/superagent/ticket-dirs')).roots).toEqual([expect.objectContaining({ path: cwd })])
      expect(m.resumed).toEqual([])
      // It comes first on the canvas, and what is sent to the canvas is its to take.
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/canvas/pair', message: '轮到谁' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect([m.resumed, heard(m.X, '轮到谁').length, heard(m.Y, '轮到谁').length]).toEqual([[X_ID], 1, 0])
    } finally { await m.dispose() }
  }, 30_000)

  it('keeps its place when as many joined as can: the oldest that the host has no log of goes', async () => {
    const m = await mount({}, { pair: true })
    let again: Awaited<ReturnType<typeof mount>> | undefined
    try {
      // On no canvas and in no team, and nobody joined before it. X joins once more, as the one too many.
      expect(await m.owner('/__dsh_a2a/canvas', { action: 'remove-member', name: 'pair', id: Y_ID })).toMatchObject({ ok: true })
      await m.dispose()
      const file = join(m.home, 'a2a', 'joined.json'), unknown = Array.from({ length: JOIN_CAP - 3 }, (_, i) => `no-log-${String(i)}`)
      writeFileSync(file, JSON.stringify({ sessions: [R_ID, M_ID, ...unknown, Y_ID] }))
      again = await mount({}, { pair: true, home: m.home, loaded: [R_ID, M_ID, X_ID] })
      expect(await again.owner('/__dsh_a2a/join', { id: X_ID })).toMatchObject({ id: X_ID })
      expect(JSON.parse(readFileSync(file, 'utf8')).sessions).toEqual([X_ID, R_ID, M_ID, ...unknown.slice(0, -1), Y_ID])
      expect(again.resumed).toEqual([])
    } finally { await (again ?? m).dispose() }
  }, 30_000)

  it('is listed as soon as it sleeps, also when it was created after the host last read what it has stored', async () => {
    const m = await mount({}, { pair: true, stored: [X_ID] })
    try {
      const asleep = async (): Promise<unknown[]> => ((await m.hostState()).sessions as Array<Record<string, unknown>>).filter(row => row.asleepSince !== undefined).map(row => row.id)
      m.idle(m.X)
      await m.gone(m.X)
      expect(await asleep()).toEqual([X_ID])
      m.idle(m.Y)
      await m.gone(m.Y)
      expect(await asleep()).toContain(Y_ID)
    } finally { await m.dispose() }
  }, 30_000)

  it('joins without being loaded: the host names who could, it is in the network at once by its name, and a message wakes it', async () => {
    const m = await mount({}, { pair: true })
    try {
      const host = m.ctx.get('sessionController') as unknown as { list(): Promise<{ items: unknown[] }> }, own = host.list
      host.list = async () => ({ items: [...(await own()).items, { sessionId: 'session-sub', cwd: '/w', origin: 'subagent' }, { sessionId: 'session-blank', cwd: '/w', blank: true }, { sessionId: 'session-shelved', cwd: '/w' }] })
      m.ctx.provide('workspaceRegistry' as never, { archivedSessionIds: ['session-shelved'] } as never)
      expect(await m.owner('/__dsh_a2a/leave', { id: Y_ID })).not.toHaveProperty('code')
      m.drop(m.Y)
      expect(await m.read('/__dsh_a2a/join')).toEqual({ sessions: [{ id: Y_ID, label: 'host-sess-b8888888', name: 'other', workspace: '/work/9999' }] })
      for (const id of ['session-sub', 'session-blank', 'session-shelved', 'session-nobody', undefined]) expect(await m.owner('/__dsh_a2a/join', { id })).toMatchObject({ code: 'join-session' })
      expect(await m.owner('/__dsh_a2a/join', { id: Y_ID })).toEqual({ id: Y_ID, label: 'host-sess-b8888888', team: 'dsh/b8888888' })
      expect(await rowOf(m, Y_ID)).toMatchObject({ name: 'other', joined: true, live: false, asleepSince: expect.any(Number) })
      expect(await m.owner('/__dsh_a2a/canvas', { action: 'add-member', name: 'pair', id: Y_ID })).toMatchObject({ ok: true })
      expect(m.resumed).toEqual([])
      expect(await m.tool('a2a_route', m.X, { team: 'dsh/b8888888', message: '看一下清单', async: true })).toMatchObject({ ok: true })
      expect([m.resumed, heard(m.Y, '看一下清单').length]).toEqual([[Y_ID], 1])
    } finally { await m.dispose() }
  }, 30_000)

  it('loaded while the host is asked for it, it joins as one that is loaded', async () => {
    const m = await mount({}, { pair: true })
    try {
      const host = m.ctx.get('sessionController') as unknown as { list(): Promise<unknown>; resolveAgent(id: string): Promise<unknown> }, own = host.list
      await m.owner('/__dsh_a2a/leave', { id: Y_ID })
      m.drop(m.Y)
      host.list = async () => { await host.resolveAgent(Y_ID); return await own() }
      expect(await m.owner('/__dsh_a2a/join', { id: Y_ID })).toMatchObject({ id: Y_ID, team: 'dsh/b8888888' })
      expect(await rowOf(m, Y_ID)).toMatchObject({ joined: true, live: true })
    } finally { await m.dispose() }
  }, 30_000)

  it('where the host does not list its sessions, who is loaded joins all the same, and the others are not made up', async () => {
    const m = await mount({}, { pair: true, noWakeFace: true })
    try {
      for (const id of [X_ID, Y_ID]) await m.owner('/__dsh_a2a/leave', { id })
      m.drop(m.Y)
      expect(await m.read('/__dsh_a2a/join')).toMatchObject({ code: 'join-list' })
      expect(await m.owner('/__dsh_a2a/join', { id: Y_ID })).toMatchObject({ code: 'join-session' })
      expect(await m.owner('/__dsh_a2a/join', { id: X_ID })).toMatchObject({ id: X_ID })
    } finally { await m.dispose() }
  }, 30_000)

  it('is refused while memory is really in use, and loaded once what the host only keeps can be given back', async () => {
    let heapUsed = 500 * MiB, rss = 900 * MiB
    collect.frees = () => { heapUsed = 500 * MiB }
    const m = await mount({ wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { pair: true, logBytes: 60 * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      const read = new Map<string, unknown>()
      m.keeps(new Map(), read)
      m.idle(m.X)
      await m.gone(m.X)
      await vi.waitFor(() => { expect(collect.times).toBe(1) }, { timeout: 5_000 })
      noMoreSweeps()
      await wait(100)
      heapUsed = 2_900 * MiB
      const send = async (): Promise<unknown> => (await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: '现在能加载吗', async: true })).ok
      expect([await send(), collect.times, m.resumed]).toEqual([false, 1, []])
      // Somebody read its log meanwhile, and the host keeps that; while it is less than a tenth of what is in use, it is not worth the wait.
      read.set(X_ID, { refs: 0 })
      heapUsed = 13_000 * MiB
      expect([await send(), collect.times, m.resumed]).toEqual([false, 1, []])
      // The process shows what it gives back for some seconds more.
      heapUsed = 11_900 * MiB; rss = 12_400 * MiB
      expect([await send(), collect.times, m.resumed]).toEqual([true, 2, [X_ID]])
    } finally { await m.dispose() }
  }, 30_000)

  it('is loaded when what went from memory can be given back, also when the plugin was started anew since that went', async () => {
    let heapUsed = 2_500 * MiB
    collect.frees = () => { heapUsed = 1_500 * MiB }
    const m = await mount({ wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { pair: true, asPlugin: true, logBytes: 40 * MiB })
    try {
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 2_600 * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      m.idle(m.X)
      await m.gone(m.X)
      await wait(200)
      expect(collect.times).toBe(0)
      await m.restart()
      expect(await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '醒一醒' })).toMatchObject({ ok: true })
      expect([collect.times, m.resumed]).toEqual([1, [X_ID]])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['while the same sweep still unloads another', { holdTeardown: M_ID }, 50, 2_100, m => { m.idle(m.X, m.M) }],
    ['in the moment before the sweep has its memory given back', {}, 60_000, 2_100, m => { m.idle(m.X) }],
    ['in the seconds the process needs to shrink after that', {}, 50, 3_300, m => { m.idle(m.X) }],
    ['when the host let go of it by itself', {}, 50, 2_100, m => { m.drop(m.X) }],
  ] as Array<[string, MountOptions, number, number, (m: Awaited<ReturnType<typeof mount>>) => void]>)('is woken %s: what it took itself is no reason to refuse it', async (_when, opts, ms, rss, goes) => {
    let heapUsed = 2_000 * MiB
    settle.ms = ms
    const m = await mount({ wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { pair: true, logBytes: 80 * MiB, ...opts })
    try {
      collect.frees = () => { if (!m.agents.map.has(X_ID)) heapUsed = 480 * MiB }
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: rss * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      goes(m)
      await m.gone(m.X)
      await wait(300)
      expect((await m.tool('a2a_route', m.Y, { team: 'dsh/a7777777', message: '醒一醒', async: true })).ok).toBe(true)
      expect(m.resumed).toEqual([X_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([false, true])('is refused while the host still does what it does at its end, and holds it; it counts as gone after that all the same, and the next wake loads it (the plugin was started anew in between: %s)', async anew => {
    let heapUsed = 2_000 * MiB, held = true
    settle.ms = anew ? 60_000 : 600
    const m = await mount({ wakeMemoryBudgetMiB: 3_216 } as Partial<Config>, { pair: true, asPlugin: true, logBytes: 80 * MiB })
    try {
      collect.frees = () => { if (!held) heapUsed = 480 * MiB }
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => ({ rss: 2_100 * MiB, heapUsed, heapSizeLimit: 4_288 * MiB })) as never)
      const send = async (): Promise<unknown> => (await m.owner('/__dsh_a2a/user/session/prompt', { id: X_ID, mode: 'queue', text: '醒一醒' })).ok
      m.idle(m.X)
      await m.gone(m.X)
      if (anew) {
        noMoreSweeps()
        await m.restart()
      }
      expect([await send(), collect.times, m.resumed]).toEqual([false, 1, []])
      held = false
      if (!anew) await vi.waitFor(() => { expect(collect.times).toBe(2) }, { timeout: 5_000 })
      expect([await send(), collect.times, m.resumed]).toEqual([true, 2, [X_ID]])
    } finally { await m.dispose() }
  }, 30_000)

  it('while it is being loaded, the host keeps what it read of it', async () => {
    const m = await mount({}, { pair: true, holdWake: true })
    try {
      const read = new Map<string, unknown>()
      m.keeps(new Map(), read)
      m.idle(m.X)
      await m.gone(m.X)
      const sent = m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '醒一醒' })
      await vi.waitFor(() => { expect(m.resumed).toEqual([X_ID]) }, { timeout: 5_000 })
      read.set(X_ID, { refs: 0 })
      await wait(300)
      expect(read.size).toBe(1)
      m.openWake()
      expect(await sent).toMatchObject({ ok: true })
    } finally { await m.dispose() }
  }, 30_000)

  it('of its last turns, only those of a session on a team are kept while it sleeps: its observer reads them', async () => {
    const m = await mount({}, { pair: true })
    try {
      kept.length = 0
      const [events, others] = [m.M.session.events, m.X.session.events]
      m.idle(m.M, m.X)
      await m.gone(m.M, m.X)
      expect([kept.includes(events), kept.includes(others)]).toEqual([true, false])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([['unloaded', 0], ['started anew', 1]] as const)('is not taken up by the plugin that asked for it when that was %s meanwhile: whoever came after it does that, once', async (how, times) => {
    // A node is written with the host's key only.
    const m = await mount({ apiKey: 'the-host-key' }, { pair: true, holdWake: true, asPlugin: true })
    try {
      for (const action of ['create', 'bind']) expect(await m.owner('/__dsh_a2a/nodes', { action, name: 'chief', session: X_ID })).toMatchObject({ ok: true })
      const parts: string[] = [], section = (one: { name: string }) => { parts.push(one.name); return () => {} }
      Object.assign(m.X.ctx, { get: (service: string) => service === 'systemPrompt' ? { section, context: part, variable: part } : undefined })
      m.idle(m.X)
      await m.gone(m.X)
      const sent = m.owner('/__dsh_a2a/dispatch', { team: 'dsh/a7777777', message: '醒一醒' }).catch(() => undefined)
      await vi.waitFor(() => { expect(m.resumed).toEqual([X_ID]) }, { timeout: 5_000 })
      await (how === 'unloaded' ? m.unplug() : m.restart())
      parts.length = 0
      m.openWake()
      await sent
      await vi.waitFor(() => { expect(m.agents.map.has(X_ID)).toBe(true) }, { timeout: 5_000 })
      await wait(100)
      expect([parts.length > 0, parts.filter(name => name === parts[0]).length]).toEqual([times > 0, times])
    } finally { await m.dispose() }
  }, 30_000)

  it('gives way on its canvas to the next member while the host has no memory to load it', async () => {
    const m = await mount({ wakeMemoryBudgetMiB: 100 } as Partial<Config>, { pair: true })
    try {
      m.idle(m.X)
      await m.gone(m.X)
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/canvas/pair', message: '轮到谁' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect([m.resumed, m.X.steered, heard(m.Y, '轮到谁').length]).toEqual([[], [], 1])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['the next one, which is loaded, hears what is sent to the canvas when the one that sleeps cannot be loaded', {}, [X_ID], [], [X_ID], Y_ID],
    ['the first is woken, whether the host put it to sleep or has not loaded it', { first: true }, [], [O_ID], [O_ID], O_ID],
    ['nobody hears it when none can be loaded: each was tried once, in order', {}, [X_ID, Y_ID], [Y_ID], [X_ID, Y_ID], undefined],
    ['the last is woken when those before it cannot be loaded', { first: true }, [O_ID, X_ID], [O_ID, Y_ID], [O_ID, X_ID, Y_ID], Y_ID],
  ] as const)('on its canvas: %s', async (_case, opts, broken, cold, tried, hears) => {
    const m = await mount({}, { pair: true, ...opts })
    try {
      m.drop(...[m.O, m.X, m.Y].filter(({ id }) => (cold as readonly string[]).includes(String(id))))
      for (const id of broken) m.broken.add(id)
      m.idle(m.X)
      await m.gone(m.X)
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/canvas/pair', message: '轮到谁' })
      expect(sent.ok, JSON.stringify(sent)).toBe(hears !== undefined)
      expect([m.resumed, [m.O, m.X, m.Y].flatMap(a => heard(a, '轮到谁').map(() => String(a.id)))]).toEqual([tried, hears === undefined ? [] : [hears]])
    } finally { await m.dispose() }
  }, 30_000)

  it.each(['every session sleeps', 'no session is loaded'])('on a host where %s, work the owner sends wakes the one it is for, and its answer wakes nobody', async how => {
    const m = await mount({}, { pair: true })
    try {
      m.Y.mute = true
      const all = [m.R, m.M, m.X, m.Y]
      if (how === 'no session is loaded') m.drop(...all); else m.idle(...all)
      await m.gone(...all)
      const sent = await m.owner('/__dsh_a2a/dispatch', { team: 'dsh/b8888888', message: '都睡着也能派' })
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true })
      expect(heard(m.Y, '都睡着也能派')).toHaveLength(1)
      const answered = await m.tool('a2a_route', m.Y, { team: 'dsh', message: `[A2A receipt] task ${String(sent.task_id)} 看过了`, async: true })
      expect(answered, JSON.stringify(answered)).toMatchObject({ ok: true })
      await vi.waitFor(async () => { expect((await m.hostState()).archived).toContainEqual(expect.objectContaining({ taskId: sent.task_id, endedBy: 'receipt', summary: '看过了' })) }, { timeout: 5_000 })
      expect(m.resumed).toEqual([Y_ID])
    } finally { await m.dispose() }
  }, 30_000)
})
