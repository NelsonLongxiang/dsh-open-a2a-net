// @vitest-environment node
/**
 * #1281 end to end on the real plugin wiring: an owner-side prompt to a member holding a ticket says it is not that
 * ticket's input, and a later ready that says nothing of the ticket is asked about once.
 */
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

describe('#1281: a prompt from outside the ticket', () => {
  it('is marked as not that ticket\'s, and its result is not taken into the ticket unasked', async () => {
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
      apiKey: 'secret-control-key', session: 'host-1281', team: 'dsh', originClaimUrl: baseUrl, routeTimeoutMs: 5_000,
      flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sa-1281', peers: [], delegates: [],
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
      const accepted = await tool('superagent_route', R, { items: [{ trigger_id: filed.trigger_id, kind: 'accept', title: '核查依赖版本', scope: '列出过期依赖', reason: 'r', member: N_ID }] })
      const ticketId = accepted.items?.[0]?.ticket_id ?? accepted.results?.[0]?.ticket_id ?? accepted.ticket_id
      await vi.waitFor(() => { expect(N.queued.some(row => row.text.includes(ticketId))).toBe(true) }, { timeout: 8_000 })

      const prompted = async (id: string, agent: typeof N, text: string): Promise<string> => {
        expect(await post('/__dsh_a2a/user/session/prompt', { id, mode: 'queue', text })).toMatchObject({ ok: true })
        return agent.queued.at(-1)!.text
      }
      // A member holding nothing gets the owner's line as before.
      expect(await prompted(M_ID, M, '把帮助行补上')).not.toContain('[superagent]')
      const said = await prompted(N_ID, N, '把帮助行补上')
      expect(said).toContain(`[superagent] 这条代输入没有经工单，不是工单 ${ticketId}`)
      expect(said.split('\n')[0]).toBe('[来源：属主浏览器登录 · browser-owner · queue]')
      expect(said.split('\n')[0]).not.toContain('代输入')
      expect(said.endsWith('\n把帮助行补上')).toBe(true)

      const other = await tool('a2a_ticket_report', N, { state: 'ready', ticket_id: ticketId, summary: '帮助行已补上，见 #9999' })
      expect(other).toMatchObject({ ok: false, code: 'confirm-ticket', ticketId })
      // Attachments take another path to the host; the question comes before it.
      expect(await tool('a2a_ticket_report', N, { state: 'ready', ticket_id: ticketId, summary: '帮助行已补上', files: ['a.txt'], file_to: 'nobody' })).toMatchObject({ ok: false, code: 'confirm-ticket' })
      // Anything short of ready is taken as before.
      expect(await tool('a2a_ticket_report', N, { state: 'progress', ticket_id: ticketId, summary: '帮助行进行中' })).toMatchObject({ ok: true })
      expect(await tool('a2a_ticket_report', N, { state: 'ready', ticket_id: ticketId, summary: '帮助行已补上，见 #9999', confirm: true })).toMatchObject({ ok: true })
    } finally { await ctx.fiber.dispose() }
  }, 20_000)
})
