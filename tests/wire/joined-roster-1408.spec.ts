/**
 * #1408 at the host: a corrupt joined.json no longer costs the canvas its local members (the stale-member prune holds
 * and the state route says the store is corrupt), and a running seat whose join intent arrives after its Agent did —
 * restored from the file — is mounted and routed to instead of answering "no cold joined session matches". The owner's
 * session faces see such a seat as live, and still see no unjoined session at all.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { MockGuiConnection, mockGuiLogin } from '../mesh/harness.ts'
import { envelopeFor } from './envelope.ts'

/** Registry holding the fake agents the host reports as live roots. */
class FakeAgents extends Service {
  readonly agents: Agent[] = []
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.agents] }
  get(id: Agent['id']): Agent | undefined { return this.agents.find(a => a.id === id) }
}

function makeAgent(id: string): Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } } {
  return {
    id: SessionId(id),
    session: { events: [] },
    followup(message: unknown): void { this.steer(message) },
    steer: vi.fn(),
  } as unknown as Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } }
}

/** A steer that answers: logs the turn and goes idle, as a real driver's turn would. */
function answering(ctx: Context, agent: Agent & { session: { events: unknown[] } }): void {
  ;(agent as unknown as { steer: unknown }).steer = vi.fn((payload: { content?: Array<{ type: string; text?: string }> }) => {
    agent.session.events.push({ type: 'user/message', data: { content: payload?.content ?? [] } })
    agent.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'seat replied' }] } } })
    ctx.emit('agent/status', { agent, status: 'idle' })
  })
}

interface Mounted { ctx: Context; agents: FakeAgents; port: number; home: string; dispose: () => Promise<void> }

async function mount(
  seeds: { joined?: string; canvas?: Array<{ name: string; members: string[] }>; archived?: readonly string[] },
  owner = false,
  overrides: Partial<Config> = {},
  sessionController?: { resolveAgent: (id: string) => Promise<{ agent?: Agent; error?: { message?: string } }> },
): Promise<Mounted> {
  const ctx = new Context()
  if (sessionController !== undefined) ctx.provide('sessionController', sessionController as never)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  // The workspace registry's archive reading, when the test names archived sessions.
  if (seeds.archived !== undefined) {
    const archived = seeds.archived
    ctx.provide('workspaceRegistry', { get archivedSessionIds(): readonly string[] { return archived } })
  }
  // The host's browser login, for the owner faces (the fixture sentinel cookie only).
  if (owner) await ctx.plugin(MockGuiConnection)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = new FakeAgents(ctx)
  const home = mkdtempSync(join(tmpdir(), 'a2a-joined-1408-'))
  mkdirSync(join(home, 'a2a'), { recursive: true })
  if (seeds.joined !== undefined) writeFileSync(join(home, 'a2a', 'joined.json'), seeds.joined, 'utf8')
  if (seeds.canvas !== undefined) writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: seeds.canvas }), 'utf8')
  apply(ctx, {
    apiKey: '',
    originClaimWindow: true,
    session: 'joined-1408',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'roster node',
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
    ...overrides,
  } satisfies Config)
  return { ctx, agents, port: (ctx as unknown as { webServer: WebServer }).webServer.port, home, dispose: async () => { await ctx.fiber.dispose() } }
}

const mounted: Array<() => Promise<void>> = []
afterEach(async () => {
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
})

const getState = async (port: number): Promise<Record<string, unknown>> =>
  await (await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as Record<string, unknown>

const canvasMembers = (home: string): string[] =>
  (JSON.parse(readFileSync(join(home, 'a2a', 'canvas.json'), 'utf8')) as { teams: Array<{ members: string[] }> }).teams.flatMap(team => team.members)

const noAgent = (): ToolRunContext => ({ signal: new AbortController().signal } as unknown as ToolRunContext)

describe('#1408 joined roster at the host', () => {
  it('holds the canvas member prune while joined.json is corrupt and says so on the state route', async () => {
    const m = await mount({ joined: '{"sessions":["session-aaa', canvas: [{ name: 'alpha', members: ['session-aaa', 'session-bbb'] }] })
    mounted.push(m.dispose)
    const first = await getState(m.port)
    await getState(m.port)
    // The members the unreadable store no longer names are still on the canvas team.
    expect(canvasMembers(m.home)).toEqual(['session-aaa', 'session-bbb'])
    expect(first.joinedStore).toMatchObject({ count: 0, corrupt: true })
    expect((first.joinedStore as { cap: number }).cap).toBeGreaterThanOrEqual(512)
    // The unreadable bytes were kept for recovery.
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.corrupt-'))).toBe(true)
  })

  it('a readable store without the members still prunes them (the hold is for corruption only)', async () => {
    const m = await mount({ joined: JSON.stringify({ sessions: [] }), canvas: [{ name: 'alpha', members: ['session-aaa', 'session-bbb'] }] })
    mounted.push(m.dispose)
    const state = await getState(m.port)
    expect(state.joinedStore).toMatchObject({ count: 0, corrupt: false })
    await vi.waitFor(() => { expect(canvasMembers(m.home)).toEqual([]) })
  })

  it('mounts and routes to a running seat whose join intent came back from the file after its Agent did', async () => {
    const m = await mount({})
    mounted.push(m.dispose)
    const seat = makeAgent('session-cccc3333')
    answering(m.ctx, seat)
    // The seat runs, but no join intent names it yet: it is a live root without a node.
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    // The intent arrives in the file only (the shape of a memory/file divergence after a restart).
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-cccc3333'] }), 'utf8')
    const result = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/cccc3333', message: 'are you there' }, noAgent()) as { ok: boolean; error?: string }
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(seat.steer).toHaveBeenCalledTimes(1)
    const sessions = (await getState(m.port)).sessions as Array<{ id: string; joined?: boolean }>
    expect(sessions.some(row => row.id === 'session-cccc3333')).toBe(true)
  })

  it('the owner faces read a joined seat running without its node as live, and an unjoined running session not at all', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const other = makeAgent('session-aaaa7777')
    const joinedSeat = makeAgent('session-eeee5555')
    const privateSession = makeAgent('session-dddd4444')
    answering(m.ctx, other)
    for (const agent of [other, joinedSeat, privateSession]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    // Both intents reach memory after the Agents did, through the file reread a route to the other seat makes; only
    // the routed seat is mounted by it.
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-aaaa7777', 'session-eeee5555'] }), 'utf8')
    const routed = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/aaaa7777', message: 'are you there' }, noAgent()) as { ok: boolean }
    expect(routed.ok).toBe(true)
    const ownerState = async (id: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(m.port)}/__dsh_a2a/user/session/state?id=${id}`, { headers: mockGuiLogin() })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }
    const seat = await ownerState('session-eeee5555')
    expect(seat.status).toBe(200)
    expect(seat.body).toMatchObject({ ok: true, id: 'session-eeee5555', live: true })
    // An unjoined session stays outside the owner's network faces, as before.
    const unjoined = await ownerState('session-dddd4444')
    expect(unjoined.status).toBe(404)
    expect(unjoined.body).toMatchObject({ ok: false, code: 'unknown-session' })
  })

  it('the card publishes a joined seat running without its node, and no unjoined session', async () => {
    const m = await mount({}, false, { announce: true })
    mounted.push(m.dispose)
    const other = makeAgent('session-aaaa7777')
    const joinedSeat = makeAgent('session-eeee5555')
    const privateSession = makeAgent('session-dddd4444')
    answering(m.ctx, other)
    for (const agent of [other, joinedSeat, privateSession]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-aaaa7777', 'session-eeee5555'] }), 'utf8')
    const routed = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/aaaa7777', message: 'are you there' }, noAgent()) as { ok: boolean }
    expect(routed.ok).toBe(true)
    const card = await (await fetch(`http://127.0.0.1:${String(m.port)}/.well-known/agent-card.json`, { headers: envelopeFor(m.home, m.port, 'dsh') })).json() as { sessionTeams?: Array<{ team: string; description?: string }> }
    const teams = (card.sessionTeams ?? []).map(row => row.team)
    expect(teams).toContain('dsh/eeee5555')
    expect(teams).toContain('dsh/aaaa7777')
    expect(teams).not.toContain('dsh/dddd4444')
    // Published as the running seat it is, not as a cold row.
    expect(card.sessionTeams?.find(row => row.team === 'dsh/eeee5555')?.description ?? '').not.toContain('cold')
  })

  it('never mounts an archived seat that is joined and running: the card and routes leave it out', async () => {
    const m = await mount({ archived: ['session-ffff8888'] }, false, { announce: true })
    mounted.push(m.dispose)
    const other = makeAgent('session-aaaa7777')
    const archivedSeat = makeAgent('session-ffff8888')
    answering(m.ctx, other)
    answering(m.ctx, archivedSeat)
    for (const agent of [other, archivedSeat]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    // Both intents reach memory after the Agents did (the file reread a route to the other seat makes).
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-aaaa7777', 'session-ffff8888'] }), 'utf8')
    const routed = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/aaaa7777', message: 'are you there' }, noAgent()) as { ok: boolean }
    expect(routed.ok).toBe(true)
    // The card runs the same mount pass on its own: an archived seat stays off it.
    const card = await (await fetch(`http://127.0.0.1:${String(m.port)}/.well-known/agent-card.json`, { headers: envelopeFor(m.home, m.port, 'dsh') })).json() as { sessionTeams?: Array<{ team: string }> }
    const teams = (card.sessionTeams ?? []).map(row => row.team)
    expect(teams).toContain('dsh/aaaa7777')
    expect(teams).not.toContain('dsh/ffff8888')
    // A route to it reaches nobody.
    const toArchived = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/ffff8888', message: 'still there?' }, noAgent()) as { ok: boolean }
    expect(toArchived.ok).toBe(false)
    expect(archivedSeat.steer).not.toHaveBeenCalled()
    // The state face lists no node for it either, and the intent is kept (archive is closure, not leave).
    const state = await getState(m.port)
    expect((state.sessions as Array<{ id: string }>).some(row => row.id === 'session-ffff8888')).toBe(false)
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8')) as { sessions: string[] }).toEqual({ sessions: ['session-aaaa7777', 'session-ffff8888'] })
  })

  it('local a2a_route reloads joined.json for a cold seat whose intent returned on disk and wakes it instead of short-circuiting', async () => {
    const materialized: string[] = []
    let mountedRef: Mounted | undefined
    const m = await mount({}, false, {}, {
      resolveAgent: async (id: string) => {
        materialized.push(id)
        const woken = makeAgent(id)
        answering(mountedRef!.ctx, woken)
        mountedRef!.agents.agents.push(woken)
        mountedRef!.ctx.emit('agent/created', { agent: woken })
        return { agent: woken }
      },
    })
    mountedRef = m
    mounted.push(m.dispose)
    // Seat is cold (not in liveRoots) and absent from memory; intent returns in joined.json only.
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-c01d9999'] }), 'utf8')
    const result = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/c01d9999', message: 'wake from file' }, noAgent()) as { ok: boolean; reply?: string; error?: string }
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.reply).toContain('seat replied')
    expect(materialized).toEqual(['session-c01d9999'])
  })

  it('owner session state reads a live seat whose join intent returned on disk without any prior a2a_route, while unjoined and archived seats stay hidden', async () => {
    const m = await mount({ archived: ['session-ffff6666'] }, true)
    mounted.push(m.dispose)
    const restored = makeAgent('session-eeee6666')
    const privateSession = makeAgent('session-dddd6666')
    const archivedSeat = makeAgent('session-ffff6666')
    for (const agent of [restored, privateSession, archivedSeat]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-eeee6666', 'session-ffff6666'] }), 'utf8')
    const ownerState = async (id: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(m.port)}/__dsh_a2a/user/session/state?id=${id}`, { headers: mockGuiLogin() })
      return { status: res.status, body: await res.json() as Record<string, unknown> }
    }
    // Directly read without any prior a2a_route call.
    const live = await ownerState('session-eeee6666')
    expect(live.status).toBe(200)
    expect(live.body).toMatchObject({ ok: true, id: 'session-eeee6666', live: true })
    // Truly unjoined session still stays outside owner network faces.
    const unjoined = await ownerState('session-dddd6666')
    expect(unjoined.status).toBe(404)
    expect(unjoined.body).toMatchObject({ ok: false, code: 'unknown-session' })
    // Archived seat stays unmounted (never live).
    const archived = await ownerState('session-ffff6666')
    expect(archived.status).toBe(200)
    expect(archived.body).toMatchObject({ ok: true, id: 'session-ffff6666', live: false })
  })
})
