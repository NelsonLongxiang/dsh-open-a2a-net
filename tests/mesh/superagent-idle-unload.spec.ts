// @vitest-environment node
/**
 * #1488 (#990): a member the host unloaded for being idle, on the real plugin wiring. The plugin's own idle sweep unloads
 * it: a stand-in agent loop holds the lifecycle the sweep disposes, and a stand-in session controller is the host's wake
 * face. Then the reconciler and a team handover decide whether the member is loaded again.
 *
 * The member stays unloaded until work comes for it, whether or not the host reconciles cold sessions, and the work that
 * comes wakes it and runs once, whether or not the host wakes cold members for handovers.
 *
 * #1502: with a second member, the plugin's own wiring of `idleReleased` and `waking` into the team decides who is offered
 * the work, and the team's health says a wake the work needed and did not get.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// Routing and executor lifecycles only: a fixed capability read instead of an installed external CLI, as in superagent-host.spec.ts.
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return { ...actual, ensureTeamYglHome: async () => 'present', ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) => actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }) }
})
vi.mock('../../src/superagent/host/member-idle-unload.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/member-idle-unload.ts')>(),
  // The sweep runs every 5 minutes; here every 50 ms, so a member past the threshold is unloaded at once.
  IDLE_UNLOAD_SWEEP_INTERVAL_MS: 50,
  // What is said to a sleeping member waits 30 seconds for its wake; here one.
  IDLE_UNLOAD_RESUME_TIMEOUT_MS: 1_000,
  // A page's word that it holds a member open counts for three minutes; here for one second.
  OPEN_IN_PAGE_MS: 1_000,
}))
import { existsSync, mkdirSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Service, symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { templatesQueue } from '../templates-queue.ts'
import { envelopeFor } from '../wire/envelope.ts'
import { MockGuiConnection, bootWebServerContext, mockGuiLogin } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  /** Subagents: the host lists them, and they are no roots. */
  subagents: Agent[] = []
  roots(): Agent[] { return [...this.map.values()] }
  list(): Agent[] { return [...this.map.values(), ...this.subagents] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) ?? this.subagents.find(agent => agent.id === id) }
}

interface TestAgent extends Agent { steered: string[]; host?: Context; status: string; session: { id: unknown; events: unknown[]; title: string } }
function makeAgent(id: string, name: string): TestAgent {
  const agent = {
    id: SessionId(id), status: 'idle', session: { id: SessionId(id), events: [] as unknown[], title: name }, steered: [] as string[],
    inbox: { nextTurn: [], nextStep: [] },
    followup(message: unknown): void { queueMicrotask(() => { agent.host?.emit('agent/inbox/claimed', { agent, message, turn: 1 }); agent.steer(message) }) },
    steer(payload: unknown): void {
      const text = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
        ? ((payload as { content: Array<{ text?: string }> }).content.map(b => b.text ?? '').join(''))
        : String(payload)
      agent.steered.push(text)
      agent.session.events.push({ type: 'user/message', time: Date.now(), data: { content: [{ type: 'text', text }] } })
      agent.session.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: `noted by ${name}` }] } } })
      agent.host?.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as TestAgent
  return agent
}

const R_ID = 'session-a0000000aaaa1111', M_ID = 'session-b1111111bbbb2222', N_ID = 'session-c2222222cccc3333'
const ASSIGNMENT = '[superagent assignment]'

async function mount(extra: Partial<Config>, opts: { logBytes?: number; holdTeardown?: boolean; second?: 'loaded' | 'unloadable'; holdWake?: boolean; nativeTools?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sa-idle-unload-'))
  if (opts.logBytes !== undefined) {
    // The member's session log as the host keeps it; only its size is read (a sparse file).
    const dir = join(home, 'sessions', '2026-12', M_ID)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.0001.jsonl.zstd'), '')
    truncateSync(join(dir, 'session.0001.jsonl.zstd'), opts.logBytes)
  }
  const ctx = await bootWebServerContext({ host: '127.0.0.1', port: 0 }, async c => {
    await c.plugin(ManyAgents)
    await c.plugin(MockGuiConnection)
    // A card waits for the member all the while: it is kept until the member's next step, so it holds nothing up.
    c.provide('promptTemplates' as never, templatesQueue([M_ID]) as never)
    c.provide('sessionTitle' as never, { get: (session: { title: string }) => ({ title: session.title }) } as never)
    c.provide('sessionPersistence' as never, { list: async () => [R_ID, M_ID, N_ID].map(id => ({ header: { id: SessionId(id) } })) } as never)
  })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const agents = ctx.get('agents') as unknown as ManyAgents
  const R = makeAgent(R_ID, 'router'), M = makeAgent(M_ID, 'member')
  // #1502: a second member after M. Loaded: it holds no session events, so the sweep never finds it idle. Unloadable: like M.
  const N = opts.second === undefined ? undefined : makeAgent(N_ID, 'second')
  const all = N === undefined ? [R, M] : [R, M, N]
  for (const a of all) { agents.map.set(String(a.id), a); a.host = ctx }
  apply(ctx, {
    apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000,
    agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true,
    wakePrewarmDelayMs: 0, wakePrewarmQuietMs: 0, wakeBootStaggerMs: 3_000, wakeReconcileIntervalMs: 50, wakeReconcileBackoffBaseMs: 5_000,
    wakeReconcileMaxBackoffMs: 600_000, superagentIdleUnload: true, superagentIdleUnloadHours: 1, ...extra,
  } as unknown as Config)
  // Loaded three hours ago: a member is not idle before the threshold has passed since its load.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 3 * 3_600_000 })
  for (const a of all) ctx.emit('agent/created', { agent: a as unknown as Agent })
  vi.useRealTimers()
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers }, body: JSON.stringify(body) })).json() as Record<string, any>
  for (const a of all) await post('/__dsh_a2a/join', { id: String(a.id) })
  for (const id of all.map(a => String(a.id))) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
  expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).toMatchObject({ ok: true })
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
  // With holdWake a wake waits until the test lets it finish, as a long log replay does.
  let openWake: () => void = () => {}
  const wakeGate = new Promise<void>(resolve => { openWake = resolve })
  ctx.provide('sessionController', {
    resolveAgent: async (id: unknown) => {
      resumed.push(String(id))
      const agent = String(id) === M_ID ? M : N !== undefined && String(id) === N_ID ? N : undefined
      if (agent === undefined) return { error: { message: 'not this session' } }
      if (opts.holdWake === true) await wakeGate
      agents.map.set(String(id), agent)
      ctx.emit('agent/created', { agent: agent as unknown as Agent })
      return { agent }
    },
  } as never)
  // The agent loop's lifecycle for the member: disposing it takes the member out of the registry, as the host's does.
  // With holdTeardown the teardown waits until the test lets it finish, as a slow one does.
  let tearingDown = false
  let finishTeardown: () => void = () => {}
  const teardown = opts.holdTeardown === true ? new Promise<void>(resolve => { finishTeardown = resolve }) : Promise.resolve()
  // The open pages are told as the host tells them: the row once more without its agent, then that the session is gone.
  const row = { sessionId: SessionId(M_ID), agentAvailable: false }
  const pages: string[] = []
  ctx.on('api-session/added', summary => { pages.push(`added ${String(summary.sessionId)}`) })
  ctx.on('api-session/removed', id => { pages.push(`removed ${String(id)}`) })
  const lifecycle = Object.assign(async () => {
    tearingDown = true; await teardown; agents.map.delete(M_ID)
    ctx.emit('api-session/added', row as never); ctx.emit('api-session/removed', row.sessionId)
  }, { [symbols.effect]: { label: `agentLoop.lifecycle(${M_ID})` } })
  const scope = Object.assign(() => {}, { [symbols.effect]: { label: `agentLoop.scope(${M_ID})` } })
  const second = opts.second === 'unloadable' ? [
    Object.assign(async () => { agents.map.delete(N_ID) }, { [symbols.effect]: { label: `agentLoop.lifecycle(${N_ID})` } }),
    Object.assign(() => {}, { [symbols.effect]: { label: `agentLoop.scope(${N_ID})` } }),
  ] : []
  ctx.provide('agentLoop', { ctx: { fiber: { getEffects: () => [], _disposables: [lifecycle, scope, ...second] } } } as never)
  const sa = async (body: unknown): Promise<Record<string, any>> => await post('/__dsh_a2a/superagent', body)
  const state = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/__dsh_a2a/superagent`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  /** The host's own state, with the wake guard's queue. */
  const hostState = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/__dsh_a2a/state`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  /** The card as a host of this team's network reads it. */
  const card = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { headers: { Connection: 'close', ...envelopeFor(home, port, 'dsh') } })).json() as Record<string, any>
  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> =>
    await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: from } as never) as Record<string, any>
  /** Past the one-hour threshold: the sweep unloads the member on its next pass. */
  const idle = (): void => {
    for (const a of opts.second === 'unloadable' && N !== undefined ? [M, N] : [M]) a.session.events.splice(0, a.session.events.length, { type: 'assistant/message', time: Date.now() - 2 * 3_600_000, data: {} })
  }
  /** Work comes for the member, or for the member named: the router accepts a request, and the team hands it the assignment. */
  const work = async (member?: string): Promise<void> => {
    const ask = await sa({ action: 'request', text: '核对一份清单' })
    await vi.waitFor(() => { expect(R.steered.some(t => t.includes(ask.triggerId))).toBe(true) }, { timeout: 8_000 })
    await tool('superagent_route', R, { items: [{ trigger_id: ask.triggerId, kind: 'accept', title: '核对一份清单', scope: '核对一份清单', reason: '属主', acknowledgement: '收到', ...(member !== undefined ? { member } : {}) }] })
  }
  const assignmentsOf = (a: TestAgent): number => a.steered.filter(t => t.includes(ASSIGNMENT)).length
  const assignments = (): number => assignmentsOf(M)
  return {
    ctx, agents, R, M, N, resumed, sa, state, hostState, card, tool, idle, work, assignments, assignmentsOf, pages,
    /** The owner, signed in to the browser. */
    owner: async (path: string, body: unknown): Promise<Record<string, any>> => await post(path, body, mockGuiLogin()),
    tearingDown: () => tearingDown, finishTeardown: () => { finishTeardown() }, openWake: () => { openWake() },
    dispose: async () => { finishTeardown(); openWake(); await ctx.fiber.dispose() },
  }
}

const wait = async (ms: number): Promise<void> => { await new Promise(resolve => setTimeout(resolve, ms)) }

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('a member the host unloaded for being idle (#1488)', () => {
  it("#1529: keeps the seat's code-mode row while the host has it unloaded (review of #1532, S3)", async () => {
    const m = await mount({ superagentWakeColdMembers: false }, { nativeTools: true })
    try {
      const rows = async (): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === 'member-code-mode-off')
      // The installed tools are the old ones (presentAs), so the reason is the tools row's mode.
      // One row for the host, naming the seat (second review of #1532, S2).
      const row = [expect.objectContaining({ reason: 'tools-row-mode', count: 1, detail: expect.stringMatching(/ \(bash\)$/) })]
      await vi.waitFor(async () => { expect(await rows()).toEqual(row) }, { timeout: 5_000 })
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      expect(await rows()).toEqual(row)
    } finally { await m.dispose() }
  })

  it.each([
    ['the host reconciles cold sessions (the default)', { wakeReconcile: true }],
    ['the host reconciles nothing (the #990 stop-gap)', { wakeReconcile: false }],
  ])('stays unloaded until work comes for it, and the work wakes it and runs once: %s', async (_case, config) => {
    const m = await mount({ superagentWakeColdMembers: false, ...config })
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      // Nobody needs it: it is not loaded again (the reconciler does not undo the unload).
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
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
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

  it('is handed a ticket that the team prepares in its folder first', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
    try {
      const cwd = mkdtempSync(join(tmpdir(), 'sa-idle-unload-folder-'))
      Object.assign(m.M.session, { header: { cwd } })
      expect(await m.owner('/__dsh_a2a/superagent', { action: 'settings', settings: { prepare: { command: 'echo ready > prepared' } } })).toMatchObject({ ok: true })
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(existsSync(join(cwd, 'prepared'))).toBe(true)
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it('stays loaded while a page holds it open, which its row in the state says, and is unloaded once the page is gone', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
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
        // Only members are unloaded: there is nothing to say about the router.
        expect(await awake(R_ID)).toBeUndefined()
      } finally { clearInterval(page) }
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      expect(await awake(M_ID)).toBeUndefined()
    } finally { await m.dispose() }
  }, 30_000)

  it('is woken by what the owner says to it, and hears it once', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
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
    ['its teardown takes too long', {}, { holdTeardown: true }, []],
    ['its wake takes too long', {}, { holdWake: true }, [M_ID]],
    ['its wake is refused', { wakeMemoryBudgetMiB: 100 }, {}, []],
  ] as const)('is told nothing, then or later, when %s: the owner hears that it is not running', async (_case, config, opts, resumed) => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, ...config } as Partial<Config>, opts)
    try {
      m.idle()
      await vi.waitFor(() => { expect('holdTeardown' in opts ? m.tearingDown() : !m.agents.map.has(M_ID)).toBe(true) }, { timeout: 5_000 })
      expect(await m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })).toMatchObject({ ok: false, code: 'not-live' })
      expect(m.resumed).toEqual(resumed)
      m.finishTeardown()
      m.openWake()
      await wait(300)
      expect(m.M.steered).toEqual([])
    } finally { await m.dispose() }
  }, 30_000)

  it.each([
    ['loaded again for what was said meanwhile', true, []],
    ['asleep, because that load failed', false, [`added ${M_ID}`]],
  ] as const)('keeps one row on the open pages when its unload leaves it %s', async (_case, loads, putBack) => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false }, { holdTeardown: true })
    try {
      if (!loads) (m.ctx.get('sessionController' as never) as { resolveAgent: unknown }).resolveAgent = async () => ({ error: { message: 'its log cannot be read' } })
      m.idle()
      await vi.waitFor(() => { expect(m.tearingDown()).toBe(true) }, { timeout: 5_000 })
      const said = m.owner('/__dsh_a2a/user/session/prompt', { id: M_ID, mode: 'queue', text: '看一下清单' })
      await wait(100)
      m.finishTeardown()
      expect((await said).ok).toBe(loads)
      await wait(100)
      expect(m.agents.map.has(M_ID)).toBe(loads)
      expect(m.pages).toEqual([`added ${M_ID}`, `removed ${M_ID}`, ...putBack])
    } finally { await m.dispose() }
  }, 30_000)

  it('loads no session for what is said to it when it has not joined, or is archived', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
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

  it('stays loaded while a subagent under it runs, in the host or outside it, and while an owner release is armed for it', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false })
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

  const MiB = 1024 * 1024
  it.each([
    ['its log is over wakeMaxLogMiB under the default policy (queue)', { wakeMaxLogMiB: 50, wakeOverLimitPolicy: 'queue' }, 60 * MiB],
    ['its log is over wakeMaxLogMiB under policy skip', { wakeMaxLogMiB: 50, wakeOverLimitPolicy: 'skip' }, 60 * MiB],
    ['it is listed in wakeExcludeSessions', { wakeExcludeSessions: [M_ID] }, undefined],
  ] as const)('stays loaded when the wake guard would not load it again: %s', async (_case, config, logBytes) => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, ...config } as Partial<Config>, logBytes === undefined ? {} : { logBytes })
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

  it('is unloaded with a log over wakeMaxLogMiB under policy defer, which lets the work wake it', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, wakeMaxLogMiB: 50, wakeOverLimitPolicy: 'defer' } as Partial<Config>, { logBytes: 60 * MiB })
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([M_ID])
    } finally { await m.dispose() }
  }, 30_000)

  it('is handed nothing while its runtime is being torn down: the card is refused, not put on the disposing agent', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false }, { holdTeardown: true })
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

  it('#1502: is offered the work only after a loaded member, and stays unloaded when that member takes it', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false }, { second: 'loaded' })
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      // M comes first in the team, but it is cold: the loaded member takes the work and M is not woken.
      await m.work()
      await vi.waitFor(() => { expect(m.assignmentsOf(m.N!)).toBe(1) }, { timeout: 8_000 })
      await wait(300)
      expect(m.resumed).toEqual([])
      expect(m.assignments()).toBe(0)
    } finally { await m.dispose() }
  }, 30_000)

  it('#1502: has the work wait for the unloaded member its card is waking, rather than wake the next one too', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false }, { second: 'unloadable', holdWake: true })
    try {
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

  it('#1502: has the team\'s health say a wake its work needed was refused, until it is loaded', async () => {
    // A budget the test process is always over: every wake for the member's work is refused as memory-budget.
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, wakeMemoryBudgetMiB: 100 } as Partial<Config>)
    try {
      const refused = async (): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === 'member-wake-refused')
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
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

  it.each(['skip', 'defer'] as const)('#1512: under %s, has the team\'s health say a wake its work needed is held in the queue, until it starts', async policy => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, wakeMaxConcurrent: 1, wakeOverLimitPolicy: policy, wakeMemoryBudgetMiB: 100 } as Partial<Config>, { second: 'unloadable', holdWake: true })
    try {
      // The host's memory as the wake guard reads it: under the 100 MiB budget to begin with.
      const memory = { rss: 0 }
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => memory.rss) as never)
      const rows = async (code: string): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === code)
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID) || m.agents.map.has(N_ID)).toBe(false) }, { timeout: 5_000 })
      // Work named to the second member wakes it first, and its wake holds the one slot.
      await m.work(N_ID)
      await vi.waitFor(() => { expect(m.resumed).toEqual([N_ID]) }, { timeout: 8_000 })
      // Work comes for M: its wake waits for the slot.
      await m.work()
      await vi.waitFor(async () => { expect((await m.hostState()).wakeGuard?.queuedIds).toEqual([M_ID]) }, { timeout: 8_000 })
      expect(await rows('member-wake-held')).toEqual([])
      // The host goes over its budget, and the second member's wake ends and frees the slot.
      memory.rss = 200 * 1024 * 1024
      m.openWake()
      await vi.waitFor(async () => { expect(await rows('member-wake-held')).toEqual([expect.objectContaining({ session: M_ID, detail: 'memory-budget' })]) }, { timeout: 8_000 })
      expect(await rows('member-wake-refused')).toEqual([])
      expect(m.resumed).toEqual([N_ID])
      // Host memory is back under the budget: the held wake starts on the guard's next retry, and the row goes. (The
      // work itself went to the second member once it was loaded, as the team prefers a loaded member.)
      memory.rss = 0
      await vi.waitFor(() => { expect(m.resumed).toEqual([N_ID, M_ID]) }, { timeout: 12_000 })
      await vi.waitFor(async () => { expect(await rows('member-wake-held')).toEqual([]) }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 40_000)

  it('#1524: has the held row go once the member is loaded some other way, though its wake is still in the queue', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: false, wakeMaxConcurrent: 1, wakeOverLimitPolicy: 'skip', wakeMemoryBudgetMiB: 100 } as Partial<Config>, { second: 'unloadable', holdWake: true })
    try {
      const memory = { rss: 0 }
      m.ctx.provide('a2aWakeMemoryReader' as never, (() => memory.rss) as never)
      const rows = async (code: string): Promise<unknown[]> => ((await m.state()).health as Array<Record<string, unknown>>).filter(row => row.code === code)
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID) || m.agents.map.has(N_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work(N_ID)
      await vi.waitFor(() => { expect(m.resumed).toEqual([N_ID]) }, { timeout: 8_000 })
      await m.work()
      await vi.waitFor(async () => { expect((await m.hostState()).wakeGuard?.queuedIds).toEqual([M_ID]) }, { timeout: 8_000 })
      memory.rss = 200 * 1024 * 1024
      m.openWake()
      await vi.waitFor(async () => { expect(await rows('member-wake-held')).toEqual([expect.objectContaining({ session: M_ID, detail: 'memory-budget' })]) }, { timeout: 8_000 })
      // Loaded some other way, as in the #1502 case (the owner opens it): the row goes, though the wake stays in the
      // queue until memory falls.
      m.agents.map.set(M_ID, m.M)
      m.ctx.emit('agent/created', { agent: m.M as unknown as Agent })
      await vi.waitFor(async () => { expect(await rows('member-wake-held')).toEqual([]) }, { timeout: 5_000 })
      expect((await m.hostState()).wakeGuard?.queuedIds).toEqual([M_ID])
      expect(await rows('member-wake-refused')).toEqual([])
    } finally { await m.dispose() }
  }, 40_000)

  it('is the host\'s like any other once woken: unloaded later by something else, the reconciler loads it as usual', async () => {
    const m = await mount({ superagentWakeColdMembers: false, wakeReconcile: true })
    try {
      m.idle()
      await vi.waitFor(() => { expect(m.agents.map.has(M_ID)).toBe(false) }, { timeout: 5_000 })
      await m.work()
      await vi.waitFor(() => { expect(m.assignments()).toBe(1) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([M_ID])
      // The host closes it some other way than the idle unload.
      m.agents.map.delete(M_ID)
      m.ctx.emit('agent/disposed', { agent: m.M as unknown as Agent })
      await vi.waitFor(() => { expect(m.resumed).toEqual([M_ID, M_ID]) }, { timeout: 5_000 })
    } finally { await m.dispose() }
  }, 30_000)
})
