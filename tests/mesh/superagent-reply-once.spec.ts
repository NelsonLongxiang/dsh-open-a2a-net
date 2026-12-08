// @vitest-environment node
/**
 * #1252 end to end on the real plugin wiring: a member whose queue is not being taken gets one copy of a superagent reply,
 * however often the host passes over its outbox.
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>()
  return {
    ...actual,
    ensureTeamYglHome: async () => 'present',
    ensureTeamYglProject: async () => 'present',
    startWhenYglKnown: (start: () => void, d: Parameters<typeof actual.startWhenYglKnown>[1]) =>
      actual.startWhenYglKnown(start, { ...d, read: async () => '0.126.0' }),
  }
})
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { deliveryFingerprint } from '../../src/task-delivery.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

const R_ID = 'session-a2222222aaaa2222'
const M_ID = 'session-b2222222bbbb2222'
const N_ID = 'session-c2222222cccc2222'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}

/** A session whose turn never takes its queue: follow-ups stay pending, and a second pending id is refused as the host does. */
function busyAgent(id: string, name: string) {
  const cwd = mkdtempSync(join(tmpdir(), `a2a-ws-${name}-`))
  const queued: Array<{ id: string; text: string }> = []
  const nextTurn: Array<{ id: string }> = []
  const agent = {
    id: SessionId(id), cwd, queued,
    session: { id: SessionId(id), events: [] as unknown[], title: name, header: { cwd } },
    inbox: { nextTurn, nextStep: [] },
    followup(message: { id: string; content: Array<{ text?: string }> }): void {
      if (nextTurn.some(row => row.id === message.id)) throw new Error(`message "${message.id}" is already pending`)
      nextTurn.push(message)
      queued.push({ id: message.id, text: message.content.map(block => block.text ?? '').join('') })
    },
    steer(): void {},
  }
  return agent as unknown as Agent & { queued: typeof queued }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#1252: one copy of a reply in a busy member\'s queue', () => {
  it('does not queue the reply again on later passes', async () => {
    const home = tmpHome()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(ManyAgents)
    await ctx.plugin(MockGuiConnection)
    const agents = ctx.get('agents') as unknown as ManyAgents
    const R = busyAgent(R_ID, 'router'), M = busyAgent(M_ID, 'proposer'), N = busyAgent(N_ID, 'worker')
    for (const a of [R, M, N]) agents.map.set(String(a.id), a)
    const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: { port: number } }).webServer.port)}`
    apply(ctx, {
      apiKey: 'secret-control-key', session: 'host-1252', team: 'dsh', originClaimUrl: baseUrl, routeTimeoutMs: 5_000,
      flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sa-1252', peers: [], delegates: [],
      sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true,
    } as unknown as Config)
    for (const a of [R, M, N]) ctx.emit('agent/created', { agent: a })
    const post = async (path: string, body: unknown) => {
      const res = await fetch(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...mockGuiLogin(), 'x-a2a-api-key': 'secret-control-key' }, body: JSON.stringify(body) })
      return await res.json() as Record<string, any>
    }
    const tool = async (name: string, from: Agent, args: Record<string, unknown>) =>
      await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: from } as never) as Record<string, any>
    try {
      for (const a of [R, M, N]) expect(await post('/__dsh_a2a/join', { id: String(a.id) })).toMatchObject({ id: String(a.id) })
      for (const id of [R_ID, M_ID, N_ID]) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
      expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: R_ID } })).toMatchObject({ ok: true })

      const filed = await tool('a2a_ticket_request', M, { text: '请核查依赖版本' })
      expect(filed).toMatchObject({ ok: true })
      const accepted = await tool('superagent_route', R, { items: [{ trigger_id: filed.trigger_id, kind: 'accept', title: '核查依赖', scope: 's', reason: 'r', member: N_ID }] })
      const ticketId = accepted.items?.[0]?.ticket_id ?? accepted.results?.[0]?.ticket_id ?? accepted.ticket_id
      expect(ticketId, JSON.stringify(accepted)).toEqual(expect.any(String))
      await vi.waitFor(() => { expect(N.queued.some(row => row.text.includes(ticketId))).toBe(true) }, { timeout: 8_000 })
      expect(await tool('a2a_ticket_report', N, { state: 'ready', ticket_id: ticketId, summary: '核查完成' })).toMatchObject({ ok: true })
      expect(await tool('superagent_reply', R, { purpose: 'result', ticket_id: ticketId, text: '依赖均为最新。' })).toMatchObject({ ok: true })

      const replies = () => M.queued.filter(row => row.text.startsWith('[superagent reply]'))
      await vi.waitFor(() => { expect(replies()).toHaveLength(1) }, { timeout: 8_000 })
      // The plugin wiring passes the once-only flag down, so the queued message carries the id derived from its content.
      const once = 'once:' + deliveryFingerprint(M_ID, replies()[0]!.text, 'dsh', undefined)
      expect(replies()[0]!.id).toBe('a2a-followup-' + createHash('sha256').update(once).digest('hex'))
      // A session load flushes its waiting replies at once, the same work a later pass does.
      for (let i = 0; i < 5; i++) ctx.emit('agent/created', { agent: M })
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(replies()).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })
})
