// @vitest-environment node
/**
 * #125 P2a end-to-end same-host canvas delegation tests (real plugin fiber + real TaskLedger + settlementAuth='enforce'):
 * - Preserves #139: un-delegated teammates (existing or newly joined) are still refused with `settler-off-chain`;
 * - Explicit same-host handoff (`a2a_route` with `handoff_task_id`) transfers sole active authority from current
 *   holder to a current canvas member (including a member who joined after dispatch), persists `TaskRecord.delegations`,
 *   revokes the previous holder, and lets the delegated tail settle with `chain_role: 'delegated-member'`;
 * - Enforces single-active-holder authority, canvas membership, acyclicity (`handoff-cycle`), hop/entry cap
 *   (`HANDOFF_MAX_HOPS = 4`, `handoff-hop-limit`), cross-host refusal (`cross-host-handoff-unsupported`),
 *   and atomic rollback when local delivery fails synchronously.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { cleanupBeforeTempDirs } from '../temp-dirs.ts'
import { runContext, tmpHome } from './harness.ts'

class MultiAgentsService extends Service {
  readonly list: Agent[] = []
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }
  requireInitiator(): Agent {
    throw new Error('no initiator in this fiber')
  }
  roots(): Agent[] {
    return [...this.list]
  }
  get(id: Agent['id']): Agent | undefined {
    return this.list.find(a => a.id === id)
  }
}

interface TestSeat {
  readonly id: string
  readonly handle: string
  readonly agent: Agent
  readonly steered: string[]
  failSteer?: Error
}

function makeSeat(ctx: Context, agents: MultiAgentsService, team: string, hexId: string): TestSeat {
  const id = `session-${hexId}`
  const handle = `${team}/${hexId.slice(0, 8)}`
  const steered: string[] = []
  const seat: TestSeat = {
    id,
    handle,
    steered,
    agent: undefined as unknown as Agent,
  }
  const pending: import('@deepseek-ai/dsh-llm').UserMessage[] = []
  const agent = {
    id: SessionId(id),
    session: { events: [] as unknown[] },
    steer: (payload: unknown) => {
      if (seat.failSteer !== undefined) throw seat.failSteer
      const text = typeof payload === 'string'
        ? payload
        : typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
          ? ((payload as { content: Array<{ text?: string }> }).content.map(c => c.text ?? '').join('\n'))
          : String(payload)
      steered.push(text)
      agent.session.events.push({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
    },
    inbox: {
      nextTurn: pending,
      nextStep: [],
      remove: (msgId: unknown) => {
        const idx = pending.findIndex(m => m.id === msgId)
        if (idx < 0) return false
        pending.splice(idx, 1)
        return true
      },
    },
    followup: (payload: import('@deepseek-ai/dsh-llm').UserMessage) => {
      if (seat.failSteer !== undefined) throw seat.failSteer
      pending.push(payload)
      queueMicrotask(() => {
        const idx = pending.indexOf(payload)
        if (idx < 0) return
        pending.splice(idx, 1)
        ctx.emit('agent/inbox/claimed', { agent: agent as unknown as Agent, message: payload, turn: 1 })
        agent.steer(payload)
      })
    },
  } as unknown as Agent & { session: { events: unknown[] } }
  ;(seat as { agent: Agent }).agent = agent
  agents.list.push(agent)
  ctx.emit('agent/created', { agent })
  return seat
}

async function bootMultiSeatHost() {
  const home = tmpHome()
  const ctx = new Context()
  cleanupBeforeTempDirs(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(MultiAgentsService)
  const agents = ctx.get('agents') as unknown as MultiAgentsService

  const team = 'dsh'
  const caller = makeSeat(ctx, agents, team, '0000111100000001')
  const a = makeSeat(ctx, agents, team, 'aaaa111100000002')
  const b = makeSeat(ctx, agents, team, 'bbbb222200000003')
  const d = makeSeat(ctx, agents, team, 'dddd444400000004')
  const e = makeSeat(ctx, agents, team, 'eeee555500000005')
  const f = makeSeat(ctx, agents, team, 'ffff666600000006')
  const g = makeSeat(ctx, agents, team, '7777888800000007')
  const outsider = makeSeat(ctx, agents, team, '9999000000000008')

  apply(ctx, {
    apiKey: '',
    session: 'p2a-host',
    team,
    routeTimeoutMs: 4_000,
    flushTimeoutMs: 4_000,
    announce: true,
    forwardDirect: true,
    agentName: 'p2a-host',
    peers: [],
    delegates: [],
    peerAllowlist: [],
    referralLearning: true,
    sessionNodes: true,
    teamScope: true,
    originClaimWindow: true,
    settlementAuth: 'enforce',
    wakeJoinedOnBoot: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60,
    cardCacheNegativeTtlMs: 40,
    remoteRowsTtlMs: 100,
    dshHome: home,
    cardTtlMs: 172_800_000,
    asyncNudgeDelayMs: 86_400_000,
  } as Config)

  const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: WebServer }).webServer.port)}`
  const post = async (path: string, body: unknown) => {
    const res = await globalThis.fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
  }

  for (const seat of [caller, a, b, d, e, f, g, outsider]) {
    expect((await post('/__dsh_a2a/join', { id: seat.id })).status).toBe(200)
  }

  const route = async (
    from: TestSeat,
    args: { team: string; message: string; async?: boolean; handoff_task_id?: string },
  ) => await ctx.tools.get('a2a_route')!.execute(args, runContext(from.agent)) as Record<string, unknown>

  const readLedger = () => JSON.parse(readFileSync(join(home, 'a2a', 'tasks.json'), 'utf8')) as {
    tasks: Array<Record<string, unknown>>
    archived: Array<Record<string, unknown>>
    settlementRefusals?: Array<Record<string, unknown>>
  }

  return {
    ctx,
    home,
    baseUrl,
    post,
    route,
    readLedger,
    seats: { caller, a, b, d, e, f, g, outsider },
    dispose: () => ctx.fiber.dispose(),
  }
}

describe('#125 P2a same-host explicit canvas delegation (end-to-end)', () => {
  it('enforces #139 for un-delegated teammates, allows explicit handoff to newly joined members, and settles as delegated-member', async () => {
    const host = await bootMultiSeatHost()
    const { caller, a, b, d, outsider } = host.seats
    try {
      // Initial canvas members: caller, a, b.
      expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
      for (const id of [caller.id, a.id, b.id]) {
        expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })).body.ok).toBe(true)
      }

      // Caller routes async task to canvas -> delivered to A (first non-caller local member).
      const dispatched = await host.route(caller, { team: 'dsh/canvas/ops', message: 'inspect release', async: true })
      expect(dispatched.ok).toBe(true)
      const taskId = String(dispatched.task_id)
      expect(taskId).toMatch(/^direct-/)
      await new Promise(resolve => setTimeout(resolve, 25))

      const initialRow = host.readLedger().tasks.find(t => t.taskId === taskId)
      expect(initialRow).toMatchObject({ team: 'dsh/canvas/ops', deliveredTo: a.handle, status: 'pending' })

      // 1. Un-delegated existing teammate B tries to settle -> MUST still be refused (#139 invariant).
      await host.route(b, { team: caller.handle, message: `[A2A receipt] task ${taskId} premature by B`, async: true })
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')
      expect(host.readLedger().settlementRefusals?.some(r => r.taskId === taskId && r.reason === 'settler-off-chain')).toBe(true)

      // 2. D joins the canvas AFTER dispatch, tries to settle without handoff -> STILL refused (#139).
      expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id: d.id })).body.ok).toBe(true)
      await host.route(d, { team: caller.handle, message: `[A2A receipt] task ${taskId} premature by D`, async: true })
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      // 3. Unauthorized teammate B tries to hand off -> refused with not-current-holder; D gets no steer.
      const unauth = await host.route(b, { team: d.handle, message: 'take this', handoff_task_id: taskId, async: true })
      expect(unauth).toMatchObject({ ok: false, code: 'not-current-holder' })
      expect(d.steered).toHaveLength(0)

      // 4. Current holder A tries to hand off to non-canvas outsider -> refused with target-not-in-canvas.
      const outside = await host.route(a, { team: outsider.handle, message: 'take this', handoff_task_id: taskId, async: true })
      expect(outside).toMatchObject({ ok: false, code: 'target-not-in-canvas' })
      expect(outsider.steered).toHaveLength(0)

      // 5. Current holder A tries to hand off to an owner-qualified foreign target -> refused with cross-host-handoff-unsupported (kills S11).
      const remote = await host.route(a, { team: `${b.handle}@01234567`, message: 'take this', handoff_task_id: taskId, async: true })
      expect(remote).toMatchObject({ ok: false, code: 'cross-host-handoff-unsupported' })
      expect(String(remote.error)).toContain('cross-host handoff')

      // 6. Current holder A explicitly hands off to newly joined canvas member D -> succeeds!
      const hop1 = await host.route(a, { team: d.handle, message: 'handing off inspect release to D', handoff_task_id: taskId, async: true })
      expect(hop1).toMatchObject({ ok: true, task_id: taskId, delegated: true })
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(d.steered.some(text => text.includes(taskId) && text.includes(caller.handle))).toBe(true)

      // Ledger still holds ONE owed task (no duplicate debt for handoff) with 1 delegation hop.
      const afterHop1 = host.readLedger().tasks
      expect(afterHop1).toHaveLength(1)
      expect(afterHop1[0]?.delegations).toHaveLength(1)
      expect((afterHop1[0]?.delegations as Array<Record<string, unknown>>)[0]).toMatchObject({
        from: a.handle,
        to: d.handle,
        canvas: 'dsh/canvas/ops',
        toSessionId: d.id,
        proof: 'in-process',
        by: 'holder',
      })

      // 7. Former holder A tries to settle AFTER handing off -> refused (single active holder!).
      await host.route(a, { team: caller.handle, message: `[A2A receipt] task ${taskId} late claim by A`, async: true })
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')

      // 8. D chains a second handoff to B, and B tries to cycle back to A -> refused with handoff-cycle.
      const hop2 = await host.route(d, { team: b.handle, message: 'passing to B for final signoff', handoff_task_id: taskId, async: true })
      expect(hop2).toMatchObject({ ok: true, task_id: taskId, delegated: true })
      const cycle = await host.route(b, { team: a.handle, message: 'bounce back', handoff_task_id: taskId, async: true })
      expect(cycle).toMatchObject({ ok: false, code: 'handoff-cycle' })

      // 9. Active delegated tail B settles back to original caller -> archived with delegated-member + full chain!
      const receiptRes = await host.route(b, { team: caller.handle, message: `[A2A receipt] task ${taskId} release verified by B`, async: true })
      expect(receiptRes.ok).toBe(true)
      const finalLedger = host.readLedger()
      expect(finalLedger.tasks.find(t => t.taskId === taskId)).toBeUndefined()
      const archived = finalLedger.archived.find(r => r.taskId === taskId)
      expect(archived).toMatchObject({
        taskId,
        endedBy: 'receipt',
        summary: 'release verified by B',
        settledBy: { caller: b.handle, chain_role: 'delegated-member' },
      })
      expect(archived?.delegations).toHaveLength(2)
    } finally {
      await host.dispose()
    }
  }, 60_000)

  it('enforces the 4-hop cap (handoff-hop-limit) and rolls back delegations on synchronous delivery failure', async () => {
    const host = await bootMultiSeatHost()
    const { caller, a, b, d, e, f, g } = host.seats
    try {
      expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name: 'chain' })).body.ok).toBe(true)
      for (const id of [caller.id, a.id, b.id, d.id, e.id, f.id, g.id]) {
        expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'chain', id })).body.ok).toBe(true)
      }

      const dispatched = await host.route(caller, { team: 'dsh/canvas/chain', message: 'chained task', async: true })
      expect(dispatched.ok).toBe(true)
      const taskId = String(dispatched.task_id)

      // Simulate definite pre-admission delivery failure on B -> delegation must roll back cleanly so A retains ownership.
      const savedFollowup = b.agent.followup
      ;(b.agent as { followup?: unknown }).followup = undefined
      const failed = await host.route(a, { team: b.handle, message: 'try handoff', handoff_task_id: taskId, async: true })
      expect(failed.ok).toBe(false)
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()
      b.agent.followup = savedFollowup

      // Now execute 4 valid hops: A -> B -> D -> E -> F
      expect((await host.route(a, { team: b.handle, message: 'hop 1', handoff_task_id: taskId, async: true })).ok).toBe(true)
      expect((await host.route(b, { team: d.handle, message: 'hop 2', handoff_task_id: taskId, async: true })).ok).toBe(true)
      expect((await host.route(d, { team: e.handle, message: 'hop 3', handoff_task_id: taskId, async: true })).ok).toBe(true)
      expect((await host.route(e, { team: f.handle, message: 'hop 4', handoff_task_id: taskId, async: true })).ok).toBe(true)

      // 5th hop F -> G MUST be refused with handoff-hop-limit and never steer G.
      const hop5 = await host.route(f, { team: g.handle, message: 'hop 5 over cap', handoff_task_id: taskId, async: true })
      expect(hop5).toMatchObject({ ok: false, code: 'handoff-hop-limit' })
      expect(g.steered).toHaveLength(0)
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toHaveLength(4)

      // F (4th hop tail) settles cleanly as delegated-member.
      const done = await host.route(f, { team: caller.handle, message: `[A2A receipt] task ${taskId} done at hop 4`, async: true })
      expect(done.ok).toBe(true)
      expect(host.readLedger().archived.find(r => r.taskId === taskId)?.settledBy).toEqual({
        caller: f.handle,
        chain_role: 'delegated-member',
      })
    } finally {
      await host.dispose()
    }
  }, 60_000)

  it('#224: a task that was handed on is in the queue of its new holder, and out of the former one\'s', async () => {
    const host = await bootMultiSeatHost()
    const { caller, a, b } = host.seats
    try {
      for (const name of ['ops', 'more']) {
        expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name })).body.ok).toBe(true)
        for (const id of [a.id, b.id, caller.id]) expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name, id })).body.ok).toBe(true)
      }
      const send = async (from: TestSeat, team: string) => await host.route(from, { team, message: 'inspect release', async: true })
      const hand = async (task: unknown) => await host.route(a, { team: b.handle, message: 'take this', handoff_task_id: String(task), async: true })
      const queued = async () => {
        const { sessions } = await fetch(`${host.baseUrl}/__dsh_a2a/state`).then(r => r.json()) as { sessions: Array<{ id: string; queued?: number }> }
        return [a, b].map(seat => sessions.find(row => row.id === seat.id)?.queued)
      }
      const tasks: unknown[] = []
      for (let i = 0; i < 3; i++) tasks.push((await send(caller, 'dsh/canvas/ops')).task_id)
      expect(await send(caller, a.handle)).toMatchObject({ ok: false, code: -32009 })
      expect(await queued()).toEqual([3, 0])

      // The third is booked to its new holder before it is delivered: it is not in its own way.
      for (const task of tasks) expect(await hand(task)).toMatchObject({ ok: true, delegated: true })
      expect(await queued()).toEqual([0, 3])
      expect(await send(caller, b.handle)).toMatchObject({ ok: false, code: -32009 })
      expect(await send(caller, a.handle)).toMatchObject({ ok: true })
      // What the asker holds itself is no queue of the canvas it asks.
      expect(await send(caller, 'dsh/canvas/ops')).toMatchObject({ ok: false, code: -32009 })
      expect(await send(b, 'dsh/canvas/ops')).toMatchObject({ ok: true })

      // One more than the new holder may have stays where it is.
      const { task_id: fourth } = await send(caller, 'dsh/canvas/more')
      expect(await hand(fourth)).toMatchObject({ ok: false, code: -32009 })
      expect(host.readLedger().tasks.find(t => t.taskId === fourth)).toMatchObject({ deliveredTo: a.handle })
      expect(host.readLedger().tasks.find(t => t.taskId === fourth)?.delegations).toBeUndefined()
    } finally {
      await host.dispose()
    }
  }, 60_000)

  it('delivers handoff_task_id without async:true on the async receipt path, suppresses former holder auto-receipt, and settles via delegated tail (#1374 review)', async () => {
    const host = await bootMultiSeatHost()
    const { caller, a, d } = host.seats
    try {
      expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name: 'sync-ops' })).body.ok).toBe(true)
      for (const id of [caller.id, a.id, d.id]) {
        expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'sync-ops', id })).body.ok).toBe(true)
      }

      // 1. Caller dispatches async task -> delivered to A.
      const dispatched = await host.route(caller, { team: 'dsh/canvas/sync-ops', message: 'check deploy', async: true })
      expect(dispatched.ok).toBe(true)
      const taskId = String(dispatched.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      // 2. A hands off to D WITHOUT passing `async: true` (the sync-call bug from #1374 review).
      const handed = await host.route(a, { team: d.handle, message: 'SYNC handoff to D', handoff_task_id: taskId })
      expect(handed).toMatchObject({ ok: true, task_id: taskId, task_status: 'TASK_STATE_DELIVERED', delegated: true })
      await new Promise(resolve => setTimeout(resolve, 25))

      // D MUST receive the receiptHint naming the original caller and taskId.
      expect(d.steered.some(text => text.includes(taskId) && text.includes(`[A2A receipt] task ${taskId}`) && text.includes(caller.handle))).toBe(true)

      // 3. Former holder A finishes a turn after handing off -> A's armed auto-receipt MUST be suppressed (kills S9).
      ;(a.agent as unknown as { session: { events: unknown[] } }).session.events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'I handed this off to D' }] } },
      })
      host.ctx.emit('agent/status', { agent: a.agent, status: 'idle' })
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(caller.steered).toHaveLength(0)
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.status).toBe('pending')
      expect(host.readLedger().settlementRefusals ?? []).toHaveLength(0)

      // 4. D finishes its turn with a plain assistant reply (no manual a2a_route) -> auto-receipt armed on D
      // settles the task back to caller and archives it with full delegations[]!
      ;(d.agent as unknown as { session: { events: unknown[] } }).session.events.push({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'D DONE via auto receipt' }] } },
      })
      host.ctx.emit('agent/status', { agent: d.agent, status: 'idle' })
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(caller.steered.some(text => text.includes(`[A2A receipt] task ${taskId}`) && text.includes('D DONE via auto receipt'))).toBe(true)
      const afterAuto = host.readLedger()
      expect(afterAuto.tasks.find(t => t.taskId === taskId)).toBeUndefined()
      const archivedAuto = afterAuto.archived.find(r => r.taskId === taskId)
      expect(archivedAuto).toMatchObject({ taskId, endedBy: 'receipt' })
      expect(archivedAuto?.delegations).toHaveLength(1)
      expect((archivedAuto?.delegations as Array<Record<string, unknown>>)[0]).toMatchObject({ from: a.handle, to: d.handle })

      // 5. Second sync-call handoff where D manually sends [A2A receipt] using the injected receiptHint ->
      // settles with `settledBy.chain_role === 'delegated-member'` and caller receives it.
      const dispatched2 = await host.route(caller, { team: 'dsh/canvas/sync-ops', message: 'manual receipt task', async: true })
      expect(dispatched2.ok).toBe(true)
      const taskId2 = String(dispatched2.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      const handed2 = await host.route(a, { team: d.handle, message: 'SYNC handoff manual', handoff_task_id: taskId2 })
      expect(handed2).toMatchObject({ ok: true, task_id: taskId2, task_status: 'TASK_STATE_DELIVERED', delegated: true })
      await new Promise(resolve => setTimeout(resolve, 25))

      const manualReceipt = await host.route(d, { team: caller.handle, message: `[A2A receipt] task ${taskId2} manual D done` })
      expect(manualReceipt.ok).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(caller.steered.some(text => text.includes(`[A2A receipt] task ${taskId2}`) && text.includes('manual D done'))).toBe(true)
      const archivedManual = host.readLedger().archived.find(r => r.taskId === taskId2)
      expect(archivedManual).toMatchObject({
        taskId: taskId2,
        endedBy: 'receipt',
        settledBy: { caller: d.handle, chain_role: 'delegated-member' },
      })
      expect(archivedManual?.delegations).toHaveLength(1)
    } finally {
      await host.dispose()
    }
  }, 60_000)

  it('rolls back delegation when local canvas target is cold/un-wakeable on this host', async () => {
    const host = await bootMultiSeatHost()
    const { caller, a, b } = host.seats
    try {
      expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name: 'gone-ops' })).body.ok).toBe(true)
      for (const id of [caller.id, a.id, b.id]) {
        expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'gone-ops', id })).body.ok).toBe(true)
      }
      const dispatched = await host.route(caller, { team: 'dsh/canvas/gone-ops', message: 'check unreachable', async: true })
      expect(dispatched, JSON.stringify(dispatched)).toMatchObject({ ok: true })
      const taskId = String(dispatched.task_id)
      await new Promise(resolve => setTimeout(resolve, 25))

      // Target B was joined and then disposed (cold, un-wakeable) -> delivery fails cleanly and rolls back delegations.
      const agents = host.ctx.get('agents') as unknown as MultiAgentsService
      const bIdx = agents.list.indexOf(b.agent)
      if (bIdx >= 0) agents.list.splice(bIdx, 1)
      host.ctx.emit('agent/disposed', { agent: b.agent })

      const unreach = await host.route(a, { team: b.handle, message: 'handoff to cold un-wakeable B', handoff_task_id: taskId })
      expect(unreach.ok).toBe(false)
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()

      // #224: while it is on its way it keeps its place with A as well, so that A has three, not four, when it comes back.
      let fail = (_error: Error): void => {}
      const resolveAgent = vi.fn(() => new Promise((_resolve, reject) => { fail = reject }))
      host.ctx.provide('sessionController', { resolveAgent } as never)
      const more = async () => await host.route(caller, { team: a.handle, message: 'one more', async: true })
      for (let i = 0; i < 2; i++) expect(await more()).toMatchObject({ ok: true })
      const handing = host.route(a, { team: b.handle, message: 'handoff to B, which does not load', handoff_task_id: taskId })
      await vi.waitFor(() => expect(resolveAgent).toHaveBeenCalled())
      expect(await more()).toMatchObject({ ok: false, code: -32009 })
      expect((await host.post('/a2a/direct', { team: a.handle, caller_session: 'dsh', task_id: 'from-outside', message: 'one more', wait: false })).body).toMatchObject({ code: -32009 })
      fail(new Error('cannot load'))
      expect(await handing).toMatchObject({ ok: false })
      expect(host.readLedger().tasks.find(t => t.taskId === taskId)?.delegations).toBeUndefined()
    } finally {
      await host.dispose()
    }
  }, 60_000)

  it('#41: what a member sends its own canvas and waits for goes to another member, though it stands first itself', async () => {
    const host = await bootMultiSeatHost()
    const { a, b } = host.seats
    try {
      expect((await host.post('/__dsh_a2a/canvas', { action: 'create', name: 'ops' })).body.ok).toBe(true)
      for (const id of [a.id, b.id]) expect((await host.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'ops', id })).body.ok).toBe(true)
      // B has read something from outside this host, so what it answers is not this host's alone.
      expect((await host.post('/a2a/direct', { team: b.handle, caller_session: 'dsh', task_id: 'from-outside', message: 'text from outside', wait: false })).body).toMatchObject({ delivered: true })
      const asking = host.route(a, { team: 'dsh/canvas/ops', message: 'who is free' })
      await vi.waitFor(() => expect([a, b].map(seat => seat.steered.length)).toEqual([0, 2]))
      ;(b.agent as unknown as { session: { events: unknown[] } }).session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'I am' }] } } })
      host.ctx.emit('agent/status', { agent: b.agent, status: 'idle' })
      expect(await asking).toMatchObject({ ok: true, reply: expect.stringContaining('I am'), peer_content: true })

      // B does not load: A reads that, and is not sent its own message instead.
      host.ctx.provide('sessionController', { resolveAgent: async () => { throw new Error('cannot load') } } as never)
      const { list } = host.ctx.get('agents') as unknown as MultiAgentsService
      list.splice(list.indexOf(b.agent), 1)
      host.ctx.emit('agent/disposed', { agent: b.agent })
      expect(await host.route(a, { team: 'dsh/canvas/ops', message: 'who is free now' })).toMatchObject({ ok: false, error: expect.stringContaining('cannot load') })
      expect(a.steered).toEqual([])
    } finally {
      await host.dispose()
    }
  }, 60_000)
})
