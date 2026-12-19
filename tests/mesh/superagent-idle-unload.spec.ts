// @vitest-environment node
/**
 * #1488 (#990): a member the host unloaded for being idle, on the real plugin wiring. The plugin's own idle sweep unloads
 * it: a stand-in agent loop holds the lifecycle the sweep disposes, and a stand-in session controller is the host's wake
 * face. Then the reconciler and a team handover decide whether the member is loaded again.
 *
 * The member stays unloaded until work comes for it, whether or not the host reconciles cold sessions, and the work that
 * comes wakes it and runs once, whether or not the host wakes cold members for handovers.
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
}))
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Service, symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, bootWebServerContext } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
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

const R_ID = 'session-a0000000aaaa1111', M_ID = 'session-b1111111bbbb2222'
const ASSIGNMENT = '[superagent assignment]'

async function mount(extra: Partial<Config>) {
  const home = mkdtempSync(join(tmpdir(), 'sa-idle-unload-'))
  const ctx = await bootWebServerContext({ host: '127.0.0.1', port: 0 }, async c => {
    await c.plugin(ManyAgents)
    await c.plugin(MockGuiConnection)
  })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const agents = ctx.get('agents') as unknown as ManyAgents
  const R = makeAgent(R_ID, 'router'), M = makeAgent(M_ID, 'member')
  for (const a of [R, M]) { agents.map.set(String(a.id), a); a.host = ctx }
  apply(ctx, {
    apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000,
    agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true,
    wakePrewarmDelayMs: 0, wakePrewarmQuietMs: 0, wakeBootStaggerMs: 3_000, wakeReconcileIntervalMs: 50, wakeReconcileBackoffBaseMs: 5_000,
    wakeReconcileMaxBackoffMs: 600_000, superagentIdleUnload: true, superagentIdleUnloadHours: 1, ...extra,
  } as unknown as Config)
  for (const a of [R, M]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const post = async (path: string, body: unknown): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body) })).json() as Record<string, any>
  for (const a of [R, M]) await post('/__dsh_a2a/join', { id: String(a.id) })
  for (const id of [R_ID, M_ID]) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
  expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).toMatchObject({ ok: true })
  // The host's wake face: resolve-or-resume puts the member back in the registry, as the host's own does.
  const resumed: string[] = []
  ctx.provide('sessionController', {
    resolveAgent: async (id: unknown) => {
      resumed.push(String(id))
      if (String(id) !== M_ID) return { error: { message: 'not this session' } }
      agents.map.set(M_ID, M)
      ctx.emit('agent/created', { agent: M as unknown as Agent })
      return { agent: M }
    },
  } as never)
  // The agent loop's lifecycle for the member: disposing it takes the member out of the registry, as the host's does.
  const lifecycle = Object.assign(async () => { agents.map.delete(M_ID) }, { [symbols.effect]: { label: `agentLoop.lifecycle(${M_ID})` } })
  const scope = Object.assign(() => {}, { [symbols.effect]: { label: `agentLoop.scope(${M_ID})` } })
  ctx.provide('agentLoop', { ctx: { fiber: { getEffects: () => [], _disposables: [lifecycle, scope] } } } as never)
  const sa = async (body: unknown): Promise<Record<string, any>> => await post('/__dsh_a2a/superagent', body)
  const state = async (): Promise<Record<string, any>> => await (await globalThis.fetch(`http://127.0.0.1:${port}/__dsh_a2a/superagent`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> =>
    await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: from } as never) as Record<string, any>
  /** Past the one-hour threshold: the sweep unloads the member on its next pass. */
  const idle = (): void => { M.session.events.splice(0, M.session.events.length, { type: 'assistant/message', time: Date.now() - 2 * 3_600_000, data: {} }) }
  return { ctx, agents, R, M, resumed, sa, state, tool, idle, dispose: async () => { await ctx.fiber.dispose() } }
}

const wait = async (ms: number): Promise<void> => { await new Promise(resolve => setTimeout(resolve, ms)) }

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('a member the host unloaded for being idle (#1488)', () => {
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
      const ask = await m.sa({ action: 'request', text: '核对一份清单' })
      await vi.waitFor(() => { expect(m.R.steered.some(t => t.includes(ask.triggerId))).toBe(true) }, { timeout: 8_000 })
      await m.tool('superagent_route', m.R, { items: [{ trigger_id: ask.triggerId, kind: 'accept', title: '核对一份清单', scope: '核对一份清单', reason: '属主', acknowledgement: '收到' }] })
      await vi.waitFor(() => { expect(m.M.steered.some(t => t.includes(ASSIGNMENT))).toBe(true) }, { timeout: 8_000 })
      expect(m.resumed).toEqual([M_ID])
      // Once: no second copy of the turn.
      await wait(300)
      expect(m.M.steered.filter(t => t.includes(ASSIGNMENT))).toHaveLength(1)
    } finally { await m.dispose() }
  }, 30_000)
})
