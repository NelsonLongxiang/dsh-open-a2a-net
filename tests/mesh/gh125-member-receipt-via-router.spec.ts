// @vitest-environment node
/**
 * #125 S7 caller fix (owner ruling 2026-12-14, issuecomment-7712693258): a member session's formal receipt to the
 * dispatching session must not settle off-chain. In-process (`local` + `in-process`) it goes to the team router as
 * a non-settling note; without a router the requester receives a note explaining why.
 */
import { cleanupBeforeTempDirs, mkdtempSync } from '../temp-dirs.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { apply, type Config } from '../../src/index.ts'
import { MockGuiConnection, mockGuiLogin } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

interface TestAgent extends Agent { steered: string[]; host?: Context }
function makeAgent(id: string, name: string): TestAgent {
  const agent = {
    id: SessionId(id),
    session: { id: SessionId(id), events: [] as unknown[], title: name },
    steered: [] as string[],
    followup(message: unknown): void {
      queueMicrotask(() => {
        agent.host?.emit('agent/inbox/claimed', { agent, message, turn: 1 })
        agent.steer(message)
      })
    },
    steer(payload: unknown): void {
      const text = typeof payload === 'object' && payload !== null && 'content' in (payload as Record<string, unknown>)
? ((payload as { content: Array<{ text?: string }> }).content.map(b => b.text ?? '').join(''))
        : String(payload)
      agent.steered.push(text)
      const events = (agent as unknown as { session: { events: unknown[] } }).session.events
      events.push({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
      events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `noted by ${name}` }] } } })
      agent.host?.emit('agent/status', { agent: agent as unknown as Agent, status: 'idle' })
    },
  } as unknown as TestAgent
  return agent
}

const R_ID = 'session-a0000000aaaa1111'
const M_ID = 'session-b1111111bbbb2222'
const P_ID = 'session-c2222222cccc3333'
const X_ID = 'session-d4444444eeee5555'


async function mount(extra: Partial<Config> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sa-125-member-receipt-'))
  const ctx = new Context()
  cleanupBeforeTempDirs(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const [R, M, P, X] = [[R_ID, 'router'], [M_ID, 'member'], [P_ID, 'dispatcher'], [X_ID, 'worker']].map(([id, name]) => makeAgent(id!, name!))
  for (const a of [R!, M!, P!, X!]) { agents.map.set(String(a.id), a); a.host = ctx }
  apply(ctx, { apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true, ...extra } as unknown as Config)
  for (const a of [R!, M!, P!, X!]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const login = mockGuiLogin()
  const post = async (path: string, body: unknown): Promise<Record<string, any>> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...login }, body: JSON.stringify(body),
    })).json() as Record<string, any>
  const sa = (body: unknown) => post('/__dsh_a2a/superagent', body)
  const state = async (): Promise<Record<string, any>> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = await ctx.tools.execute({ callId: name as never, name, arguments: args, agent: from, signal: new AbortController().signal }) as unknown as { isError?: boolean; value?: Record<string, any>; content?: unknown }
    return result.value ?? { ok: false, isError: result.isError, content: result.content }
  }
  for (const a of [R!, M!, P!, X!]) expect(await post('/__dsh_a2a/join', { id: String(a.id) })).toMatchObject({ id: String(a.id) })
  return { ctx, R: R!, M: M!, P: P!, post, sa, state, tool, dispose: async () => { await ctx.fiber.dispose() } }
}

async function mountReceiptReturn(node: Awaited<ReturnType<typeof mount>>): Promise<string> {
  // The ordinary requester and worker are separate from the superagent team.
  for (const id of [P_ID, M_ID]) expect(await node.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
  // P dispatches to M before M joins a superagent team. The ledger pins this return lane.
  const delivered = await node.tool('a2a_route', node.P, { team: `dsh/${M_ID.slice(8, 16)}`, message: 'review the pinned candidate', async: true }) as Record<string, any>
  expect(delivered, JSON.stringify(delivered)).toMatchObject({ ok: true })
  const taskId = delivered.task_id as string
  expect(((await node.state()).tasks as Array<{ taskId: string }>).some(row => row.taskId === taskId)).toBe(true)
  // P stays in the dispatch canvas when M moves to the team with its configured router.
  expect(await node.post('/__dsh_a2a/canvas', { action: 'remove-member', name: 'team', id: M_ID })).toMatchObject({ ok: true })
  for (const id of [R_ID, M_ID]) expect(await node.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'member-team', id })).toMatchObject({ ok: true })
  const configured = await node.sa({ action: 'settings', settings: { canvas: 'member-team', router: R_ID } })
  expect(configured, JSON.stringify(configured)).toMatchObject({ ok: true })
  return taskId
}

describe("#125 S7: a same-host session's formal receipt to another session never settles off-chain", () => {
  it('the requester receives a non-settling note with the reason when no router is available', async () => {
    const node = await mount()
    try {
      const taskId = await mountReceiptReturn(node)
      ;(node.ctx.get('agents') as unknown as ManyAgents).map.delete(R_ID)
      node.ctx.emit('agent/disposed', { agent: node.R } as never)
      // M answers the recorded requester when its router cannot receive the handoff.
      const receiptText = `[A2A receipt] task ${taskId} review complete: PASS at the pinned head`
      const sent = await node.tool('a2a_route', node.M, { team: `dsh/${P_ID.slice(8, 16)}`, message: receiptText }) as Record<string, any>
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, receipt: 'note', settled: false, peer_content: false })
      expect(sent.reply).toContain('is not reachable')
      expect(node.P.steered.find(text => text.includes(receiptText))).toContain('[A2A note]')

      // Nothing settled, nothing archived, no would-be refusal written for it.
      const state = await node.state()
      expect((state.tasks as Array<{ taskId: string }>).some(row => row.taskId === taskId)).toBe(true)
      expect((state.archived ?? []) as Array<{ taskId: string }>).not.toContainEqual(expect.objectContaining({ taskId }))
      const refusals = (state.settlement?.refusals ?? []) as Array<{ taskId: string }>
      expect(refusals.filter(row => row.taskId === taskId)).toEqual([])
    } finally {
      await node.dispose()
    }
  })

  it('returns a non-settling note when the resolved router lacks followup delivery', async () => {
    const node = await mount()
    try {
      const taskId = await mountReceiptReturn(node)
      expect(Reflect.deleteProperty(node.R, 'followup')).toBe(true)
      const receiptText = `[A2A receipt] task ${taskId} review outcome with an unavailable inbox`
      const sent = await node.tool('a2a_route', node.M, { team: `dsh/${P_ID.slice(8, 16)}`, message: receiptText })
      expect(sent).toMatchObject({ ok: true, receipt: 'note', settled: false, peer_content: false })
      expect(sent.reply).toContain('team router could not accept the receipt note')
      const notes = node.P.steered.filter(text => text.includes(receiptText))
      expect(notes).toHaveLength(1)
      expect(notes[0]).toContain('[A2A note]')
      expect(notes[0]).toContain('team router could not accept the receipt note')
      expect(node.R.steered.some(text => text.includes(receiptText))).toBe(false)
      const state = await node.state()
      expect(state.tasks).toContainEqual(expect.objectContaining({ taskId, status: 'pending' }))
      expect(state.archived ?? []).not.toContainEqual(expect.objectContaining({ taskId }))
    } finally {
      await node.dispose()
    }
  })

  it('preserves the outcome locally when router acceptance is unknown', async () => {
    const node = await mount()
    try {
      const taskId = await mountReceiptReturn(node)
      const followup = node.R.followup.bind(node.R)
      node.R.followup = (...args) => {
        followup(...args)
        throw new Error('simulated failure after accepting the message')
      }
      const receiptText = `[A2A receipt] task ${taskId} review outcome with unconfirmed acceptance`
      const sent = await node.tool('a2a_route', node.M, { team: `dsh/${P_ID.slice(8, 16)}`, message: receiptText })
      expect(sent).toMatchObject({ ok: false, acceptance: 'unknown', settled: false, note: '> ' + receiptText, peer_content: false })
      expect(sent.error).toContain('router acceptance is unknown')
      expect(sent.next).toContain('Do not resend')
      expect(node.R.steered.filter(text => text.includes(receiptText))).toHaveLength(1)
      expect(node.P.steered.some(text => text.includes(receiptText))).toBe(false)
      const state = await node.state()
      expect(state.tasks).toContainEqual(expect.objectContaining({ taskId, status: 'pending' }))
      expect(state.archived ?? []).not.toContainEqual(expect.objectContaining({ taskId }))
    } finally {
      await node.dispose()
    }
  })

  it('with a bound team router the formal receipt is relayed to the router as a non-settling note', async () => {
    const node = await mount()
    try {
      // P dispatches to X (the worker) while no team is bound; M is another local session.
      for (const id of [M_ID, P_ID, X_ID]) expect(await node.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
      const delivered = await node.tool('a2a_route', node.P, { team: `dsh/${X_ID.slice(8, 16)}`, message: 'review the pinned candidate', async: true }) as Record<string, any>
      expect(delivered, JSON.stringify(delivered)).toMatchObject({ ok: true })
      const taskId = delivered.task_id as string
      // The team is bound afterwards with R as router; M is one of its canvas locals.
      expect(await node.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id: R_ID })).toMatchObject({ ok: true })
      expect(await node.sa({ action: 'settings', settings: { canvas: 'team', router: R_ID } }), 'settings').toMatchObject({ ok: true })
      const receiptText = `[A2A receipt] task ${taskId} review complete: PASS at the pinned head`
      const before = node.R.steered.length
      const sent = await node.tool('a2a_route', node.M, { team: `dsh/${P_ID.slice(8, 16)}`, message: receiptText }) as Record<string, any>
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true, receipt: 'router-note', settled: false })
      const relayed = node.R.steered.slice(before).find(text => text.includes(receiptText))
      expect(relayed).toBeDefined()
      expect(relayed).toContain(M_ID)
      expect(relayed).toContain('original task stays owed')
      expect(node.P.steered.some(text => text.includes(receiptText))).toBe(false)
      const wrongRecipient = await node.tool('a2a_route', node.M, { team: `dsh/${X_ID.slice(8, 16)}`, message: receiptText })
      expect(wrongRecipient).toMatchObject({ ok: false })
      const state = await node.state()
      expect((state.tasks as Array<{ taskId: string }>).some(row => row.taskId === taskId)).toBe(true)
    } finally {
      await node.dispose()
    }
  })
})
