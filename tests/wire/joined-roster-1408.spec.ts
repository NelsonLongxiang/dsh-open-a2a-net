/**
 * #1408 at the host: a corrupt joined.json no longer costs the canvas its local members (the stale-member prune holds
 * and the state route says the store is corrupt), and a running seat whose join intent arrives after its Agent did —
 * restored from the file — is mounted and routed to instead of answering "no cold joined session matches". The owner's
 * session faces see such a seat as live, and still see no unjoined session at all.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const joinedWriteFault = {
  prefix: '',
  partialTempPrefix: '',
  failRenameTarget: '',
  failCanvasPrefix: '',
  failCanvasAfterCount: 0,
  canvasWrites: 0,
  failCanvasDirFsyncPath: '',
  failCanvasDirFsyncAfterCount: 0,
  canvasDirFsyncCalls: 0,
  failCanvasLockRemovePath: '',
  failCanvasLockRemoveAfterCount: 0,
  canvasLockRemoveCalls: 0,
  directJoinedWrites: [] as string[],
}
const trackedDirFds = new Set<number>()
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: (path: Parameters<typeof fs.openSync>[0], flags: Parameters<typeof fs.openSync>[1], ...rest: unknown[]) => {
      const fd = (fs.openSync as (...args: unknown[]) => number)(path, flags, ...rest)
      if (joinedWriteFault.failCanvasDirFsyncPath !== '' && typeof path === 'string' && path === joinedWriteFault.failCanvasDirFsyncPath && flags === 'r') {
        trackedDirFds.add(fd)
      }
      return fd
    },
    fsyncSync: (fd: Parameters<typeof fs.fsyncSync>[0]) => {
      if (trackedDirFds.has(fd)) {
        joinedWriteFault.canvasDirFsyncCalls += 1
        if (joinedWriteFault.canvasDirFsyncCalls > joinedWriteFault.failCanvasDirFsyncAfterCount) {
          throw Object.assign(new Error('EIO: injected canvas directory fsync failure'), { code: 'EIO' })
        }
      }
      return fs.fsyncSync(fd)
    },
    closeSync: (fd: Parameters<typeof fs.closeSync>[0]) => {
      trackedDirFds.delete(fd)
      return fs.closeSync(fd)
    },
    rmSync: (path: Parameters<typeof fs.rmSync>[0], ...rest: unknown[]) => {
      if (joinedWriteFault.failCanvasLockRemovePath !== '' && typeof path === 'string' && path === joinedWriteFault.failCanvasLockRemovePath) {
        joinedWriteFault.canvasLockRemoveCalls += 1
        if (joinedWriteFault.canvasLockRemoveCalls > joinedWriteFault.failCanvasLockRemoveAfterCount) {
          throw Object.assign(new Error('EACCES: injected canvas lock cleanup failure'), { code: 'EACCES' })
        }
      }
      return (fs.rmSync as (...args: unknown[]) => unknown)(path, ...rest)
    },
    writeFileSync: (file: Parameters<typeof fs.writeFileSync>[0], ...rest: unknown[]) => {
      if (typeof file === 'string') {
        if (joinedWriteFault.failRenameTarget !== '' && file === joinedWriteFault.failRenameTarget) {
          joinedWriteFault.directJoinedWrites.push(file)
        }
        if (joinedWriteFault.partialTempPrefix !== '' && file.startsWith(joinedWriteFault.partialTempPrefix)) {
          fs.writeFileSync(file, '{"sessions":[', 'utf8')
          throw Object.assign(new Error('ENOSPC: partial write interrupted'), { code: 'ENOSPC' })
        }
        if (joinedWriteFault.prefix !== '' && file.startsWith(joinedWriteFault.prefix)) {
          throw Object.assign(new Error('injected unwritable joined.json'), { code: 'EACCES' })
        }
        if (joinedWriteFault.failCanvasPrefix !== '' && file.startsWith(joinedWriteFault.failCanvasPrefix)) {
          joinedWriteFault.canvasWrites += 1
          if (joinedWriteFault.canvasWrites > joinedWriteFault.failCanvasAfterCount) {
            throw Object.assign(new Error('injected unwritable canvas.json'), { code: 'EACCES' })
          }
        }
      }
      return (fs.writeFileSync as (...args: unknown[]) => unknown)(file, ...rest)
    },
    renameSync: (oldPath: Parameters<typeof fs.renameSync>[0], newPath: Parameters<typeof fs.renameSync>[1]) => {
      if (joinedWriteFault.failRenameTarget !== '' && typeof newPath === 'string' && newPath === joinedWriteFault.failRenameTarget) {
        throw Object.assign(new Error('injected rename failure on joined.json'), { code: 'EACCES' })
      }
      return fs.renameSync(oldPath, newPath)
    },
  }
})
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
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
  joinedWriteFault.prefix = ''
  joinedWriteFault.partialTempPrefix = ''
  joinedWriteFault.failRenameTarget = ''
  joinedWriteFault.failCanvasPrefix = ''
  joinedWriteFault.failCanvasAfterCount = 0
  joinedWriteFault.canvasWrites = 0
  joinedWriteFault.failCanvasDirFsyncPath = ''
  joinedWriteFault.failCanvasDirFsyncAfterCount = 0
  joinedWriteFault.canvasDirFsyncCalls = 0
  joinedWriteFault.failCanvasLockRemovePath = ''
  joinedWriteFault.failCanvasLockRemoveAfterCount = 0
  joinedWriteFault.canvasLockRemoveCalls = 0
  joinedWriteFault.directJoinedWrites.length = 0
  trackedDirFds.clear()
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
})

const getState = async (port: number): Promise<Record<string, unknown>> =>
  await (await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as Record<string, unknown>

const postJson = async (port: number, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

const getOwnerState = async (port: number, id: string): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/user/session/state?id=${id}`, { headers: mockGuiLogin() })
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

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

  it('formal /__dsh_a2a/leave removes the seat and immediate owner/route access does not resurrect it', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-1ea01111')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-1ea01111' })).status).toBe(200)
    expect((await getOwnerState(m.port, 'session-1ea01111')).status).toBe(200)
    expect((await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/1ea01111', message: 'before leave' }, noAgent()) as { ok: boolean }).ok).toBe(true)
    expect(seat.steer).toHaveBeenCalledTimes(1)

    const left = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-1ea01111' })
    expect(left).toEqual({ status: 200, body: { id: 'session-1ea01111' } })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: [] })

    // Immediate owner face and route accesses see the seat as gone and never remount it.
    const afterOwner = await getOwnerState(m.port, 'session-1ea01111')
    expect(afterOwner.status).toBe(404)
    expect(afterOwner.body).toMatchObject({ ok: false, code: 'unknown-session' })
    const afterRoute = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/1ea01111', message: 'after leave' }, noAgent()) as { ok: boolean }
    expect(afterRoute.ok).toBe(false)
    expect(seat.steer).toHaveBeenCalledTimes(1)
  })

  it('/__dsh_a2a/leave fails closed with 503 leave-failed when joined.json cannot be persisted, keeping memory, mounted node, and canvas membership intact', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-fa112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-fa112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-fa112222' })).body).toMatchObject({ ok: true })
    expect(canvasMembers(m.home)).toEqual(['session-fa112222'])

    // Path 1: mid-write temp failure on joined.json (fails before canvas revocation; prior joined.json kept byte-for-byte).
    const priorJoinedBytes = readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8')
    joinedWriteFault.partialTempPrefix = `${join(m.home, 'a2a', 'joined.json')}.tmp-`
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-fa112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8')).toBe(priorJoinedBytes)
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    expect(canvasMembers(m.home)).toEqual(['session-fa112222'])
    expect((await getOwnerState(m.port, 'session-fa112222')).body).toMatchObject({ ok: true, id: 'session-fa112222', live: true })
    const stateAfterWriteFail = await getState(m.port)
    expect((stateAfterWriteFail.sessions as Array<{ id: string; joined?: boolean }>).find(r => r.id === 'session-fa112222')?.joined).toBe(true)
    expect((stateAfterWriteFail.canvas as { teams: Array<{ name: string; members: Array<{ id: string }> }> }).teams.find(t => t.name === 'alpha')?.members.map(r => r.id)).toEqual(['session-fa112222'])
    expect((stateAfterWriteFail.canvas as { suspendedMembers: unknown[] }).suspendedMembers).toEqual([])

    // Path 2: renameSync failure on joined.json AFTER revokeCanvasMember ran -> never writes joined.json in place, keeps prior snapshot, and rolls back canvas cleanly.
    joinedWriteFault.partialTempPrefix = ''
    joinedWriteFault.failRenameTarget = join(m.home, 'a2a', 'joined.json')
    const failedCommit = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-fa112222' })
    expect(failedCommit.status).toBe(503)
    expect(failedCommit.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(joinedWriteFault.directJoinedWrites).toEqual([])
    expect(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8')).toBe(priorJoinedBytes)
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    expect(canvasMembers(m.home)).toEqual(['session-fa112222'])
    expect((await getOwnerState(m.port, 'session-fa112222')).body).toMatchObject({ ok: true, id: 'session-fa112222', live: true })
    const stateAfterCommitFail = await getState(m.port)
    expect((stateAfterCommitFail.canvas as { teams: Array<{ name: string; members: Array<{ id: string }> }> }).teams.find(t => t.name === 'alpha')?.members.map(r => r.id)).toEqual(['session-fa112222'])
    expect((stateAfterCommitFail.canvas as { suspendedMembers: unknown[] }).suspendedMembers).toEqual([])

    // Once persistence recovers, retrying the exact same leave succeeds and clears disk, memory, and canvas membership.
    joinedWriteFault.failRenameTarget = ''
    const retried = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-fa112222' })
    expect(retried).toEqual({ status: 200, body: { id: 'session-fa112222' } })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: [] })
    expect(canvasMembers(m.home)).toEqual([])
    expect((await getOwnerState(m.port, 'session-fa112222')).status).toBe(404)
  })

  it('/__dsh_a2a/leave rolls back canvas memory on revokeLocal persist failure and cleans up staged joined temp', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-ca112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-ca112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-ca112222' })).body).toMatchObject({ ok: true })

    // Fail canvas.json persistence inside revokeLocal: leave returns 503, joined.json & node stay intact,
    // staged joined temp is cleaned up, canvas.json on disk is unchanged, canvas in-memory slots match disk, and store fails closed.
    joinedWriteFault.failCanvasPrefix = `${join(m.home, 'a2a', 'canvas.json')}.tmp-`
    joinedWriteFault.failCanvasAfterCount = 0
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-ca112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-ca112222'] })
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    expect(canvasMembers(m.home)).toEqual(['session-ca112222'])
    expect((await getOwnerState(m.port, 'session-ca112222')).body).toMatchObject({ ok: true, id: 'session-ca112222', live: true })
    const state = await getState(m.port)
    const canvas = state.canvas as { error?: string; suspendedMembers: unknown[]; memberSlots: Array<{ name: string; member: string }> }
    expect(canvas.error).toContain('canvas suspension persistence failed')
    expect(canvas.suspendedMembers).toEqual([])
    expect(canvas.memberSlots.some(slot => slot.name === 'alpha' && slot.member === 'session-ca112222')).toBe(true)
  })

  it('/__dsh_a2a/leave surfaces canvas rollback write failure explicitly and keeps canvas memory aligned with committed disk state', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-cb112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-cb112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-cb112222' })).body).toMatchObject({ ok: true })

    // Allow revokeLocal's first canvas.json persist to succeed, then fail BOTH joined.json renameSync AND the subsequent canvas rollback write.
    joinedWriteFault.failRenameTarget = join(m.home, 'a2a', 'joined.json')
    joinedWriteFault.failCanvasPrefix = `${join(m.home, 'a2a', 'canvas.json')}.tmp-`
    joinedWriteFault.failCanvasAfterCount = 1
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-cb112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(String(failed.body.error)).toContain('injected rename failure on joined.json')
    expect(String(failed.body.error)).toContain('canvas rollback failed')
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-cb112222'] })
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    expect((await getOwnerState(m.port, 'session-cb112222')).body).toMatchObject({ ok: true, id: 'session-cb112222', live: true })
    // Disk canvas.json has the committed revocation ([]), canvasStore memory matches disk (not stale pre-revoke), and store is read-only with explicit error.
    expect(canvasMembers(m.home)).toEqual([])
    const state = await getState(m.port)
    const canvas = state.canvas as { error?: string; memberSlots: Array<{ name: string; member: string }> }
    expect(canvas.error).toContain('canvas leave rollback persistence failed')
    expect(canvas.memberSlots.filter(slot => slot.name === 'alpha')).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('/__dsh_a2a/leave keeps canvas memory aligned with disk and fails closed when directory fsync throws after revokeLocal rename', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-cd112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-cd112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-cd112222' })).body).toMatchObject({ ok: true })

    // Fail directory fsync AFTER revokeLocal has already renamed canvas.json on disk.
    joinedWriteFault.failCanvasDirFsyncPath = join(m.home, 'a2a')
    joinedWriteFault.failCanvasDirFsyncAfterCount = 0
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-cd112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-cd112222'] })
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    expect((await getOwnerState(m.port, 'session-cd112222')).body).toMatchObject({ ok: true, id: 'session-cd112222', live: true })
    // Disk already committed the revocation; memory/state must match disk (not stale pre-revoke) and enter fail-closed read-only.
    const diskCanvas = JSON.parse(readFileSync(join(m.home, 'a2a', 'canvas.json'), 'utf8')) as { revision: number; teams: Array<{ name: string; members: string[] }> }
    expect(diskCanvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    const state = await getState(m.port)
    const canvas = state.canvas as { revision: number; error?: string; memberSlots: Array<{ name: string; member: string }>; teams: Array<{ name: string; members: unknown[] }> }
    expect(canvas.revision).toBe(diskCanvas.revision)
    expect(canvas.memberSlots.filter(slot => slot.name === 'alpha')).toEqual([])
    expect(canvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    expect(canvas.error).toContain('canvas directory fsync failed after rename')
  })

  it('/__dsh_a2a/leave keeps canvas memory aligned with disk and fails closed when lock cleanup throws after revokeLocal rename', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-ce112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-ce112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-ce112222' })).body).toMatchObject({ ok: true })

    // Fail canvas.json.lock removal AFTER revokeLocal has already renamed canvas.json on disk.
    joinedWriteFault.failCanvasLockRemovePath = join(m.home, 'a2a', 'canvas.json.lock')
    joinedWriteFault.failCanvasLockRemoveAfterCount = 0
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-ce112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-ce112222'] })
    expect(readdirSync(join(m.home, 'a2a')).some(name => name.startsWith('joined.json.tmp-'))).toBe(false)
    const diskCanvas = JSON.parse(readFileSync(join(m.home, 'a2a', 'canvas.json'), 'utf8')) as { revision: number; teams: Array<{ name: string; members: string[] }> }
    expect(diskCanvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    const state = await getState(m.port)
    const canvas = state.canvas as { revision: number; error?: string; memberSlots: Array<{ name: string; member: string }>; teams: Array<{ name: string; members: unknown[] }> }
    expect(canvas.revision).toBe(diskCanvas.revision)
    expect(canvas.memberSlots.filter(slot => slot.name === 'alpha')).toEqual([])
    expect(canvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    expect(canvas.error).toContain('canvas lock cleanup failed after rename')
  })

  it.skipIf(process.platform === 'win32')('/__dsh_a2a/leave keeps restored canvas memory aligned with disk and fails closed when directory fsync throws after rollback rename', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-cf112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-cf112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-cf112222' })).body).toMatchObject({ ok: true })

    // Allow revokeLocal's first canvas write + dir fsync to succeed, fail joined.json rename, then fail dir fsync AFTER rollback rename commits.
    joinedWriteFault.failRenameTarget = join(m.home, 'a2a', 'joined.json')
    joinedWriteFault.failCanvasDirFsyncPath = join(m.home, 'a2a')
    joinedWriteFault.failCanvasDirFsyncAfterCount = 1
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-cf112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(String(failed.body.error)).toContain('injected rename failure on joined.json')
    expect(String(failed.body.error)).toContain('canvas rollback failed')
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-cf112222'] })
    // Disk already has the restored pre-revoke member; memory/state must reflect disk (restored, not revoked) and enter fail-closed read-only.
    const diskCanvas = JSON.parse(readFileSync(join(m.home, 'a2a', 'canvas.json'), 'utf8')) as { revision: number; teams: Array<{ name: string; members: string[] }> }
    expect(diskCanvas.teams.find(t => t.name === 'alpha')?.members).toEqual(['session-cf112222'])
    const state = await getState(m.port)
    const canvas = state.canvas as { revision: number; error?: string; memberSlots: Array<{ name: string; member: string }>; teams: Array<{ name: string; members: unknown[] }> }
    expect(canvas.revision).toBe(diskCanvas.revision)
    expect(canvas.memberSlots.some(slot => slot.name === 'alpha' && slot.member === 'session-cf112222')).toBe(true)
    expect(canvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    expect(canvas.error).toContain('canvas directory fsync failed after rename')
  })

  it('/__dsh_a2a/leave keeps restored canvas memory aligned with disk and fails closed when lock cleanup throws after rollback rename', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-d0112222')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-d0112222' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'create', name: 'alpha' })).body).toMatchObject({ ok: true })
    expect((await postJson(m.port, '/__dsh_a2a/canvas', { action: 'add-member', name: 'alpha', id: 'session-d0112222' })).body).toMatchObject({ ok: true })

    // Allow revokeLocal's first canvas write + lock cleanup to succeed, fail joined.json rename, then fail lock cleanup AFTER rollback rename commits.
    joinedWriteFault.failRenameTarget = join(m.home, 'a2a', 'joined.json')
    joinedWriteFault.failCanvasLockRemovePath = join(m.home, 'a2a', 'canvas.json.lock')
    joinedWriteFault.failCanvasLockRemoveAfterCount = 1
    const failed = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-d0112222' })
    expect(failed.status).toBe(503)
    expect(failed.body).toMatchObject({ ok: false, code: 'leave-failed' })
    expect(String(failed.body.error)).toContain('injected rename failure on joined.json')
    expect(String(failed.body.error)).toContain('canvas rollback failed')
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-d0112222'] })
    const diskCanvas = JSON.parse(readFileSync(join(m.home, 'a2a', 'canvas.json'), 'utf8')) as { revision: number; teams: Array<{ name: string; members: string[] }> }
    expect(diskCanvas.teams.find(t => t.name === 'alpha')?.members).toEqual(['session-d0112222'])
    const state = await getState(m.port)
    const canvas = state.canvas as { revision: number; error?: string; memberSlots: Array<{ name: string; member: string }>; teams: Array<{ name: string; members: unknown[] }> }
    expect(canvas.revision).toBe(diskCanvas.revision)
    expect(canvas.memberSlots.some(slot => slot.name === 'alpha' && slot.member === 'session-d0112222')).toBe(true)
    expect(canvas.teams.find(t => t.name === 'alpha')?.members).toEqual([])
    expect(canvas.error).toContain('canvas lock cleanup failed after rename')
  })

  it('/__dsh_a2a/join fails closed with 503 join-failed when joined.json cannot be persisted over a valid snapshot, and subsequent reads stay consistent', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seatA = makeAgent('session-aaaa9999')
    const seatB = makeAgent('session-bbbb9999')
    answering(m.ctx, seatA)
    answering(m.ctx, seatB)
    for (const agent of [seatA, seatB]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-aaaa9999' })).status).toBe(200)
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-aaaa9999'] })

    // Old valid snapshot exists on disk; joining seatB fails to write joined.json.
    joinedWriteFault.prefix = join(m.home, 'a2a', 'joined.json')
    const failedJoin = await postJson(m.port, '/__dsh_a2a/join', { id: 'session-bbbb9999' })
    expect(failedJoin.status).toBe(503)
    expect(failedJoin.body).toMatchObject({ ok: false, code: 'join-failed' })
    // Next read sees seatB consistently unjoined (never reported joined then evicted) and seatA intact.
    expect((await getOwnerState(m.port, 'session-bbbb9999')).status).toBe(404)
    expect((await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbb9999', message: 'not joined' }, noAgent()) as { ok: boolean }).ok).toBe(false)
    expect(seatB.steer).not.toHaveBeenCalled()
    expect((await getOwnerState(m.port, 'session-aaaa9999')).body).toMatchObject({ ok: true, id: 'session-aaaa9999', live: true })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-aaaa9999'] })

    // Once persistence recovers, retrying join succeeds and subsequent reads see both seats live.
    joinedWriteFault.prefix = ''
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-bbbb9999' })).status).toBe(200)
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-bbbb9999', 'session-aaaa9999'] })
    expect((await getOwnerState(m.port, 'session-bbbb9999')).body).toMatchObject({ ok: true, id: 'session-bbbb9999', live: true })
    expect((await getOwnerState(m.port, 'session-aaaa9999')).body).toMatchObject({ ok: true, id: 'session-aaaa9999', live: true })
  })

  it('/__dsh_a2a/leave removes a disk-only join intent that is absent from memory without dropping sibling intents', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const diskOnly = makeAgent('session-d15c3333')
    const keepSeat = makeAgent('session-ceeb4444')
    answering(m.ctx, diskOnly)
    answering(m.ctx, keepSeat)
    for (const agent of [diskOnly, keepSeat]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    // Neither seat is in memory or sessionNodes; both exist only on disk.
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-d15c3333', 'session-ceeb4444'] }), 'utf8')
    const left = await postJson(m.port, '/__dsh_a2a/leave', { id: 'session-d15c3333' })
    expect(left).toEqual({ status: 200, body: { id: 'session-d15c3333' } })
    expect(JSON.parse(readFileSync(join(m.home, 'a2a', 'joined.json'), 'utf8'))).toEqual({ sessions: ['session-ceeb4444'] })
    // Subsequent direct queries never resurrect diskOnly, while keepSeat remains joined.
    expect((await getOwnerState(m.port, 'session-d15c3333')).status).toBe(404)
    expect((await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/d15c3333', message: 'gone' }, noAgent()) as { ok: boolean }).ok).toBe(false)
    expect(diskOnly.steer).not.toHaveBeenCalled()
    expect((await getOwnerState(m.port, 'session-ceeb4444')).body).toMatchObject({ ok: true, id: 'session-ceeb4444', live: true })
  })

  it('reverse divergence: valid disk snapshot removing a mounted seat converges deterministically on direct access without an unrelated miss', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seatA = makeAgent('session-aaaa5555')
    const seatB = makeAgent('session-bbbb5555')
    answering(m.ctx, seatA)
    answering(m.ctx, seatB)
    for (const agent of [seatA, seatB]) {
      m.agents.agents.push(agent)
      m.ctx.emit('agent/created', { agent })
    }
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-aaaa5555' })).status).toBe(200)
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-bbbb5555' })).status).toBe(200)
    // Externally write a valid snapshot removing only seatA while both are still mounted in memory.
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['session-bbbb5555'] }), 'utf8')
    // Direct owner face query on seatA converges immediately (no prior miss on any other seat), while seatB stays live.
    const ownerA = await getOwnerState(m.port, 'session-aaaa5555')
    expect(ownerA.status).toBe(404)
    expect(ownerA.body).toMatchObject({ ok: false, code: 'unknown-session' })
    expect((await getOwnerState(m.port, 'session-bbbb5555')).body).toMatchObject({ ok: true, id: 'session-bbbb5555', live: true })
    // Now remove seatB on disk and hit a2a_route directly (no prior owner face or state call).
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [] }), 'utf8')
    const routeB = await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/bbbb5555', message: 'removed on disk' }, noAgent()) as { ok: boolean }
    expect(routeB.ok).toBe(false)
    expect(seatB.steer).not.toHaveBeenCalled()
    const sessions = (await getState(m.port)).sessions as Array<{ id: string; joined?: boolean }>
    expect(sessions.find(r => r.id === 'session-aaaa5555')?.joined).toBe(false)
    expect(sessions.find(r => r.id === 'session-bbbb5555')?.joined).toBe(false)
  })

  it('joined.json is read once for the owner\'s whole list, however many sessions stand in it, and anew for the next one', async () => {
    const m = await mount({}, true), ids = ['session-aaaa5555', 'session-bbbb5555', 'session-cccc5555'], read = vi.spyOn(JoinedSessions.prototype, 'reload')
    mounted.push(async () => { read.mockRestore(); await m.dispose() })
    for (const id of ids) {
      const agent = makeAgent(id); m.agents.agents.push(agent); m.ctx.emit('agent/created', { agent })
      expect((await postJson(m.port, '/__dsh_a2a/join', { id })).status).toBe(200)
    }
    const list = async (): Promise<{ ids: string[]; reads: number }> => {
      read.mockClear()
      const { sessions } = await (await fetch(`http://127.0.0.1:${String(m.port)}/__dsh_a2a/user/sessions`, { headers: mockGuiLogin() })).json() as { sessions: Array<{ id: string }> }
      return { ids: sessions.map(row => row.id).sort(), reads: read.mock.calls.length }
    }
    expect(await list()).toEqual({ ids, reads: 1 })
    writeFileSync(join(m.home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ids.slice(1) }), 'utf8')
    expect(await list()).toEqual({ ids: ids.slice(1), reads: 1 })
  })

  it('reverse divergence boundaries: absent or corrupt joined.json preserves in-memory intents and mounted seats', async () => {
    const m = await mount({}, true)
    mounted.push(m.dispose)
    const seat = makeAgent('session-ceea6666')
    answering(m.ctx, seat)
    m.agents.agents.push(seat)
    m.ctx.emit('agent/created', { agent: seat })
    expect((await postJson(m.port, '/__dsh_a2a/join', { id: 'session-ceea6666' })).status).toBe(200)

    // Boundary 1: missing file preserves memory & mounted node, corrupt flag stays false.
    rmSync(join(m.home, 'a2a', 'joined.json'))
    expect((await getOwnerState(m.port, 'session-ceea6666')).body).toMatchObject({ ok: true, id: 'session-ceea6666', live: true })
    expect((await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/ceea6666', message: 'absent file' }, noAgent()) as { ok: boolean }).ok).toBe(true)
    const stateAbsent = await getState(m.port)
    expect(stateAbsent.joinedStore).toMatchObject({ count: 1, corrupt: false })
    expect((stateAbsent.sessions as Array<{ id: string; joined?: boolean }>).find(r => r.id === 'session-ceea6666')?.joined).toBe(true)

    // Boundary 2: corrupt file preserves memory & mounted node, flags corrupt: true.
    writeFileSync(join(m.home, 'a2a', 'joined.json'), '{"sessions":["session-ceea6666', 'utf8')
    expect((await getOwnerState(m.port, 'session-ceea6666')).body).toMatchObject({ ok: true, id: 'session-ceea6666', live: true })
    expect((await m.ctx.tools.get('a2a_route')!.execute({ team: 'dsh/ceea6666', message: 'corrupt file' }, noAgent()) as { ok: boolean }).ok).toBe(true)
    expect(seat.steer).toHaveBeenCalledTimes(2)
    const stateCorrupt = await getState(m.port)
    expect(stateCorrupt.joinedStore).toMatchObject({ count: 1, corrupt: true })
    expect((stateCorrupt.sessions as Array<{ id: string; joined?: boolean }>).find(r => r.id === 'session-ceea6666')?.joined).toBe(true)
  })
})
