import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'

import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, type Config } from '../../src/index.ts'

/**
 * Self-route refusal: a joined session routing to the BARE process team is
 * the shape that used to fake delivery. The live (initiator) fallback
 * resolves to the routing session itself, so the dispatch echoed home and
 * the receipt autosend synthesized a `[A2A receipt] ... (auto)` for work
 * nobody did — the ledger settled on a hallucination (live incident
 * direct-5d9511fc on the monitor session). These tests pin the refusal on
 * every dispatch face and the control that keeps honest traffic flowing.
 */

class FakeAgentsService extends Service {
  readonly list = new Map<string, Agent>()

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  get agent(): Agent | undefined {
    return [...this.list.values()][0]
  }

  set agent(value: Agent | undefined) {
    this.list.clear()
    if (value !== undefined) this.list.set(String(value.id), value)
  }

  add(value: Agent): void {
    this.list.set(String(value.id), value)
  }

  requireInitiator(): Agent {
    throw new Error('no initiator in this fiber')
  }

  roots(): Agent[] {
    return [...this.list.values()]
  }

  get(id: Agent['id']): Agent | undefined {
    return this.list.get(String(id))
  }
}

function makeAgent(id: string): Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } } {
  return {
    id: SessionId(id),
    session: { events: [] },
    followup(message: unknown): void { this.steer(message) },
    steer: vi.fn(),
  } as unknown as Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } }
}

/** A live agent that answers a steer with one final reply, then goes idle. */
function replyingAgent(ctx: Context, id: string): Agent & { steer: ReturnType<typeof vi.fn>; session: { events: unknown[] } } {
  const agent = makeAgent(id)
  agent.steer = vi.fn((payload: { content?: Array<{ type: string; text?: string }> }) => {
    // #306: log the steered user message before the reply (attributed sync waits read that turn).
    ;(agent.session.events as unknown[]).push({ type: 'user/message', data: { content: payload?.content ?? [] } })
    ;(agent.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'peer node replied' }] } } })
    ctx.emit('agent/status', { agent, status: 'idle' })
  }) as typeof agent.steer
  return agent
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '',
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
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    dshHome: '',
    cardTtlMs: 172_800_000,
    ...overrides,
  }
}

function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-a2a-key-'))
}

function runContext(agent?: Agent): ToolRunContext {
  return { signal: new AbortController().signal, ...(agent !== undefined ? { agent } : {}) } as unknown as ToolRunContext
}

async function mountHarness(overrides: Partial<Config> = {}): Promise<{ ctx: Context; agents: FakeAgentsService; port: number }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  const agents = ctx.get('agents') as unknown as FakeAgentsService
  apply(ctx, makeConfig({ sessionNodes: true, dshHome: tmpHome(), ...overrides }))
  return { ctx, agents, port: (ctx as unknown as { webServer: WebServer }).webServer.port }
}

const postJson = (port: number, path: string, body: unknown): Promise<Response> =>
  globalThis.fetch(`http://127.0.0.1:${String(port)}${path}`, { method: 'POST', body: JSON.stringify(body) })

beforeEach(() => {
  vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('the decentralized client opens no socket') })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a2a self-route refusal (bare team resolves to the routing session itself)', () => {
  it('a joined session routing to the bare team is refused, not echoed home', async () => {
    const { ctx, agents, port } = await mountHarness()
    try {
      const session = replyingAgent(ctx, 'agent-1')
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      // The caller IS agent-1 (joined, live, initiator fallback target).
      const result = await route?.execute({ team: 'dsh', message: 'route to the process team myself' }, runContext(session)) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      // Owner ruling (tool-layer interception): the bare process face is
      // refused at the TOOL seam before the self-route guard runs — the
      // guarantee under test (refused, no echo) is unchanged; the deeper
      // self-route guard keeps covering the host/inner dispatch paths.
      expect(String(result.error)).toMatch(/process face|Self-route refused/)
      // No echo: nothing was steered anywhere.
      expect(session.steer).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('a caller the live agent does not name still delivers through the bare-team fallback', async () => {
    const { ctx, agents, port } = await mountHarness()
    try {
      const session = replyingAgent(ctx, 'agent-1')
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      // No agent in the run context: the caller label is the session label
      // ('sess-1'), which does not name the live agent — honest traffic.
      const result = await route?.execute({ team: 'dsh', message: 'host-face hello' }, runContext()) as { ok: boolean; reply?: string }
      expect(result).toMatchObject({ ok: true, reply: 'peer node replied' })
      expect(session.steer).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('async dispatch refuses the self-route shape and owes no receipt', async () => {
    const { ctx, agents, port } = await mountHarness()
    try {
      const session = replyingAgent(ctx, 'agent-1')
      agents.agent = session
      ctx.emit('agent/created', { agent: session })
      await postJson(port, '/__dsh_a2a/join', { id: 'agent-1' })
      const route = ctx.tools.get('a2a_route')
      const result = await route?.execute({ team: 'dsh', message: 'async dispatch to myself', async: true }, runContext(session)) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      expect(String(result.error)).toMatch(/process face|Self-route refused/)
      expect(session.steer).not.toHaveBeenCalled()
      // The ledger owes nothing: a refused dispatch must not register a
      // pending row that could later dead-letter as a ghost debt.
      const tasks = await ctx.tools.get('a2a_tasks')?.execute({}, runContext()) as { ok: boolean; pending?: unknown[] }
      expect(tasks.ok).toBe(true)
      expect((tasks.pending ?? []).length).toBe(0)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('TASK-185: exact-address self-route refusal with actionable receipt target hints', () => {
  async function joinTwo(ctx: Context, agents: FakeAgentsService, port: number, ids: string[], canvas = 'ops') {
    const map = new Map<string, ReturnType<typeof replyingAgent>>()
    for (const id of ids) {
      const a = replyingAgent(ctx, id)
      agents.add(a)
      ctx.emit('agent/created', { agent: a })
      await postJson(port, '/__dsh_a2a/join', { id })
      const addRes = await postJson(port, '/__dsh_a2a/canvas', { action: 'add-member', name: canvas, id })
      expect(addRes.ok).toBe(true)
      map.set(id, a)
    }
    return { map, canvasTeam: `dsh/canvas/${canvas}` }
  }

  it('refuses sync and async exact-address self-routes with zero delivery, zero debt, and zero auto-receipt', async () => {
    const { ctx, agents, port } = await mountHarness()
    try {
      const { map } = await joinTwo(ctx, agents, port, ['1111aaaa-0000-4000-8000-000000000001', '2222bbbb-0000-4000-8000-000000000002'])
      const self = map.get('1111aaaa-0000-4000-8000-000000000001')!
      const route = ctx.tools.get('a2a_route')!

      // Sync self-route to own exact address
      const syncRes = await route.execute({ team: 'dsh/1111aaaa', message: 'ping myself sync' }, runContext(self)) as { ok: boolean; error?: string; next?: string }
      expect(syncRes.ok).toBe(false)
      expect(String(syncRes.error)).toContain('Self-route refused')
      expect(String(syncRes.error)).toMatch(/nothing was delivered/i)
      expect(typeof syncRes.next).toBe('string')
      expect(self.steer).not.toHaveBeenCalled()

      // Async self-route to own exact address
      const asyncRes = await route.execute({ team: 'dsh/1111aaaa', message: 'ping myself async', async: true }, runContext(self)) as { ok: boolean; error?: string; next?: string }
      expect(asyncRes.ok).toBe(false)
      expect(String(asyncRes.error)).toContain('Self-route refused')
      expect(typeof asyncRes.next).toBe('string')
      expect(self.steer).not.toHaveBeenCalled()

      // Zero ledger debt booked
      const tasks = await ctx.tools.get('a2a_tasks')?.execute({}, runContext()) as { ok: boolean; pending?: unknown[] }
      expect(tasks.ok).toBe(true)
      expect(tasks.pending ?? []).toHaveLength(0)

      // No auto-receipt armed: emitting assistant reply + idle must NOT trigger any follow-up route or steer
      ;(self.session.events as unknown[]).push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'next turn reply' }] } } })
      ctx.emit('agent/status', { agent: self, status: 'idle' })
      await new Promise(r => setTimeout(r, 30))
      expect(self.steer).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('gives the exact receipt target for own [A2A receipt] (pending & settled), treats unknown or other-session tasks as not found, and lists up to 3 owed tasks without leaking bodies', async () => {
    const { ctx, agents, port } = await mountHarness({ targetQueueCap: 8 })
    try {
      const idA = 'aaaa1111-0000-4000-8000-000000000001'
      const idB = 'bbbb2222-0000-4000-8000-000000000002'
      const idC = 'cccc3333-0000-4000-8000-000000000003'
      const idD = 'dddd4444-0000-4000-8000-000000000004'
      const { map } = await joinTwo(ctx, agents, port, [idA, idB, idC, idD])
      const a = map.get(idA)!
      const b = map.get(idB)!
      const c = map.get(idC)!
      const d = map.get(idD)!
      // Make agents stay silent on async steer (do not auto-emit idle) so tasks stay pending cleanly
      for (const ag of [a, b, c, d]) ag.steer = vi.fn()
      const route = ctx.tools.get('a2a_route')!

      // A sends 4 async tasks to B with secret task bodies (so B owes 4 pending receipts to dsh/aaaa1111)
      const bTaskIds: string[] = []
      for (let i = 1; i <= 4; i++) {
        const sent = await route.execute({ team: 'dsh/bbbb2222', message: `SECRET_BODY_FOR_B_${i}`, async: true }, runContext(a)) as { ok: boolean; task_id?: string }
        expect(sent.ok).toBe(true)
        bTaskIds.push(sent.task_id!)
      }
      // D sends 1 task to C (belongs to C, requester is dsh/dddd4444 — NEITHER task nor requester belongs to B!)
      const cSent = await route.execute({ team: 'dsh/cccc3333', message: 'SECRET_BODY_FOR_C_ONLY', async: true }, runContext(d)) as { ok: boolean; task_id?: string }
      expect(cSent.ok).toBe(true)
      const cTaskId = cSent.task_id!
      // Clear recorded steers before self-route checks
      a.steer.mockClear()
      b.steer.mockClear()

      // 1) B mistakenly routes `[A2A receipt] task <own pending>` to ITSELF -> names dsh/aaaa1111 + copyable next, zero body leak, does NOT settle or deliver
      const rOwn = await route.execute({ team: 'dsh/bbbb2222', message: `[A2A receipt] task ${bTaskIds[0]} done` }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(rOwn.ok).toBe(false)
      expect(String(rOwn.error)).toContain('Self-route refused')
      expect(String(rOwn.error)).toContain(bTaskIds[0])
      expect(String(rOwn.error)).toContain('dsh/aaaa1111')
      expect(String(rOwn.error)).not.toContain('SECRET_BODY_FOR_B_')
      expect(String(rOwn.next)).toContain('dsh/aaaa1111')
      expect(String(rOwn.next)).toContain(bTaskIds[0])
      expect(b.steer).not.toHaveBeenCalled()

      // 2) B routes `[A2A receipt] task <unknown>` to ITSELF -> says not found + lists AT MOST 3 of B's pending tasks with addresses, zero body
      const rUnknown = await route.execute({ team: 'dsh/bbbb2222', message: '[A2A receipt] task direct-deadbeef finished' }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(rUnknown.ok).toBe(false)
      expect(String(rUnknown.error)).toContain('Self-route refused')
      expect(String(rUnknown.error)).toContain('direct-deadbeef')
      expect(String(rUnknown.error)).not.toContain('SECRET_BODY_FOR_B_')
      expect(String(rUnknown.error)).not.toContain(cTaskId)
      const shownIds = bTaskIds.filter(id => String(rUnknown.error).includes(id))
      expect(shownIds.length).toBe(3)
      expect(String(rUnknown.next)).toContain('dsh/aaaa1111')

      // 3) B routes `[A2A receipt] task <C's task>` to ITSELF -> treated as NOT found (never leaks C's requester dsh/dddd4444 or C's secret body)
      const rOther = await route.execute({ team: 'dsh/bbbb2222', message: `[A2A receipt] task ${cTaskId} trying` }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(rOther.ok).toBe(false)
      expect(String(rOther.error)).toContain('Self-route refused')
      expect(String(rOther.error)).toMatch(/not found/i)
      expect(String(rOther.error)).not.toContain('dsh/dddd4444')
      expect(String(rOther.next)).not.toContain('dsh/dddd4444')
      expect(String(rOther.error)).not.toContain('SECRET_BODY_FOR_C_')
      expect(b.steer).not.toHaveBeenCalled()

      // 3b) A (who owes ZERO pending receipts) routes `[A2A receipt] task <C's task>` to ITSELF -> says self + not found + zero owed, never leaks C's requester
      const rNone = await route.execute({ team: 'dsh/aaaa1111', message: `[A2A receipt] task ${cTaskId} wrong` }, runContext(a)) as { ok: boolean; error?: string; next?: string }
      expect(rNone.ok).toBe(false)
      expect(String(rNone.error)).toContain('Self-route refused')
      expect(String(rNone.error)).toMatch(/not found/i)
      expect(String(rNone.error)).not.toContain('dsh/dddd4444')
      expect(a.steer).not.toHaveBeenCalled()

      // 4) Non-receipt message from B to ITSELF -> lists at most 3 pending owed tasks (task_id + address, zero body)
      const rPlain = await route.execute({ team: 'dsh/bbbb2222', message: 'hello self', async: true }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(rPlain.ok).toBe(false)
      expect(String(rPlain.error)).toContain('Self-route refused')
      expect(String(rPlain.error)).not.toContain('SECRET_BODY_FOR_B_')
      expect(bTaskIds.filter(id => String(rPlain.error).includes(id)).length).toBe(3)

      // 5) Settle bTaskIds[0] cleanly to A, then B mistakenly sends receipt for that SETTLED task to ITSELF -> still recognizes requester dsh/aaaa1111 from archive!
      const settled = await route.execute({ team: 'dsh/aaaa1111', message: `[A2A receipt] task ${bTaskIds[0]} done` }, runContext(b)) as { ok: boolean }
      expect(settled.ok).toBe(true)
      const rSettled = await route.execute({ team: 'dsh/bbbb2222', message: `[A2A receipt] task ${bTaskIds[0]} duplicate to self` }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(rSettled.ok).toBe(false)
      expect(String(rSettled.error)).toContain('Self-route refused')
      expect(String(rSettled.error)).not.toMatch(/not found/i)
      expect(String(rSettled.error)).toContain(bTaskIds[0])
      expect(String(rSettled.error)).toContain('dsh/aaaa1111')
      expect(String(rSettled.next)).toContain(bTaskIds[0])
      expect(String(rSettled.next)).toContain('dsh/aaaa1111')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses handoff_task_id to self without delegating, and keeps canvas/other-member routing intact', async () => {
    const { ctx, agents, port } = await mountHarness()
    try {
      const idA = 'aaaa1111-0000-4000-8000-000000000001'
      const idB = 'bbbb2222-0000-4000-8000-000000000002'
      const { map, canvasTeam } = await joinTwo(ctx, agents, port, [idA, idB], 'team-self')
      const a = map.get(idA)!
      const b = map.get(idB)!
      const route = ctx.tools.get('a2a_route')!

      // Canvas team route from A still delivers to B (the other member), untouched!
      const canvasSend = await route.execute({ team: canvasTeam, message: 'canvas task for teammate', async: true }, runContext(a)) as { ok: boolean; task_id?: string }
      expect(canvasSend.ok).toBe(true)
      expect(b.steer).toHaveBeenCalledTimes(1)
      expect(a.steer).not.toHaveBeenCalled()
      b.steer.mockClear()

      // B tries handoff_task_id to ITSELF -> refused cleanly with Self-route refused, zero delivery, zero delegation
      const selfHandoff = await route.execute({
        team: 'dsh/bbbb2222',
        message: 'handing off to myself',
        handoff_task_id: canvasSend.task_id!,
      }, runContext(b)) as { ok: boolean; error?: string; next?: string }
      expect(selfHandoff.ok).toBe(false)
      expect(String(selfHandoff.error)).toContain('Self-route refused')
      expect(String(selfHandoff.next)).toContain('dsh/aaaa1111')
      expect(b.steer).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
