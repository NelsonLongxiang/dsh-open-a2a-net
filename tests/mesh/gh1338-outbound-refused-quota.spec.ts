// @vitest-environment node
/**
 * #1338 end-to-end regressions on a real A2A + Superagent host with the real CLI:
 * 1. Negative (wire.ts:833 recovery-fence / corrupt recovery journal): returns HTTP 409 with `acceptance: 'unknown'`,
 *    keeps outbound records in `state: 'unknown'` across restart, and still counts them against OUTBOUND_PER_TICKET = 3
 *    (4th request is refused `too-many`).
 * 2. Positive (wire.ts:880 `[superagent-member-inbound]`): marks 3 consecutive peer-refused outbound requests as terminal
 *    `state: 'refused'` (persisted across restart, clean health, no `outbound-retry`), freeing the quota so a 4th request
 *    on the same ticket succeeds and delivers.
 */
import { mkdtempSync } from '../temp-dirs.ts'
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
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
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
const O_ID = 'session-c2222222cccc3333'
const R2_ID = 'session-d3333333dddd4444'
const M2_ID = 'session-e4444444eeee5555'

async function mount(home: string, extra: Partial<Config> = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const [R, M, O, R2, M2] = [
    [R_ID, 'router'], [M_ID, 'member'], [O_ID, 'outsider'], [R2_ID, 'other-router'], [M2_ID, 'other-member'],
  ].map(([id, name]) => makeAgent(id!, name!))
  for (const a of [R!, M!, O!, R2!, M2!]) { agents.map.set(String(a.id), a); a.host = ctx }
  apply(ctx, { apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, teamScope: true, forwardDirect: false, dshHome: home, superagent: true, ...extra } as unknown as Config)
  for (const a of [R!, M!, O!, R2!, M2!]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const owner = mockGuiLogin()
  const post = async (path: string, body: unknown) => {
    const res = await globalThis.fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...owner }, body: JSON.stringify(body),
    })
    return await res.json() as any
  }
  const sa = (body: unknown) => post('/__dsh_a2a/superagent', body)
  const state = async (teamId?: string) =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/superagent${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`, { headers: { Connection: 'close', ...owner } })).json() as any
  const tool = async (name: string, agent: Agent, args: Record<string, unknown>) =>
    await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent } as never) as Record<string, any>
  for (const id of [R_ID, M_ID, O_ID, R2_ID, M2_ID]) await post('/__dsh_a2a/join', { id })
  const setupTeams = async () => {
    for (const [name, ids] of [['team', [R_ID, M_ID]], ['other-team', [R2_ID, M2_ID]], ['partner', [O_ID]]] as const) {
      for (const id of ids) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name, id })).toMatchObject({ ok: true })
    }
    expect(await sa({ action: 'settings', settings: { canvas: 'team', router: R_ID, sources: { a2a: true } } })).toMatchObject({ ok: true })
    expect(await post('/__dsh_a2a/superagent/teams', { action: 'add', canvas: 'other-team', router: R2_ID })).toMatchObject({ ok: true })
  }
  const dispose = async () => { await ctx.fiber.dispose() }
  return { ctx, port, R: R!, M: M!, O: O!, post, sa, state, tool, setupTeams, dispose }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#1338 end-to-end outbound quota with real wire.ts and real CLI', () => {
  it('negative: wire.ts:833 recovery-fence / corrupt recovery journal stays unknown and still occupies the 3-slot quota across restart', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-1338-fence-'))
    let m = await mount(home)
    try {
      await m.setupTeams()
      let sender = ''
      await vi.waitFor(async () => {
        const s = await m.state()
        expect(s.a2a.address).toMatch(/^superagent-team\//)
        sender = s.a2a.address
        const card = await globalThis.fetch(`http://127.0.0.1:${String(m.port)}/a2a/cli/${encodeURIComponent(sender)}/.well-known/agent-card.json`)
        expect(card.status, JSON.stringify(s.a2a)).toBe(200)
      }, { timeout: 20_000 })
      // Link team's A2A identity into partner canvas so admission passes and delivery reaches wire.ts:833.
      expect(await m.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'partner', id: sender })).toMatchObject({ ok: true })

      const req = await m.sa({ action: 'request', text: 'fence negative e2e' })
      await vi.waitFor(() => expect(m.R.steered.some(t => t.includes(req.triggerId))).toBe(true), { timeout: 10_000 })
      const accepted = await m.tool('superagent_route', m.R, {
        items: [{ trigger_id: req.triggerId, kind: 'accept', title: '围栏负例', scope: 's', reason: 'r', member: M_ID }],
      })
      const ticket = accepted.results[0].ticket_id as string
      await vi.waitFor(async () => expect((await m.state()).executor.bindings.some((b: any) => b.ticketId === ticket && b.member === M_ID)).toBe(true), { timeout: 10_000 })

      // Corrupt request-recovery.json so wire.ts:833 returns HTTP 409 TASK_STATE_FAILED with acceptance:'unknown'.
      mkdirSync(join(home, 'a2a'), { recursive: true })
      writeFileSync(join(home, 'a2a', 'request-recovery.json'), '{corrupt')

      const cards: string[] = []
      for (const n of ['1', '2', '3']) {
        const raised = await m.tool('a2a_outbound_request', m.M, { ticket_id: ticket, address: 'dsh/c2222222', text: `fence-${n}`, why: 'e2e' })
        expect(raised.ok, JSON.stringify(raised)).toBe(true)
        cards.push(raised.card_id)
        expect(await m.post('/__dsh_a2a/superagent/decisions', { id: raised.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
        await vi.waitFor(async () => {
          const rec = (await m.state()).outbound.find((row: any) => row.card === raised.card_id)
          expect(rec).toMatchObject({ state: 'unknown', attempts: [{ delivery: 'unknown' }] })
          expect(rec.error).toContain('reconcile without replay')
        }, { timeout: 20_000 })
      }
      expect(m.O.steered).toHaveLength(0)

      // 4th submission MUST be rejected with too-many because the 3 recovery-fence outcomes are uncertain (`unknown`).
      expect(await m.tool('a2a_outbound_request', m.M, { ticket_id: ticket, address: 'dsh/canvas/partner', text: 'fence-4', why: 'e2e' })).toMatchObject({ ok: false, code: 'too-many' })

      // Restart reload: all 3 records remain `unknown` and the 4th submission still hits `too-many`.
      await m.dispose()
      m = await mount(home)
      await vi.waitFor(async () => {
        const rows = (await m.state()).outbound.filter((row: any) => cards.includes(row.card))
        expect(rows).toHaveLength(3)
        expect(rows.every((row: any) => row.state === 'unknown')).toBe(true)
      }, { timeout: 10_000 })
      expect(await m.tool('a2a_outbound_request', m.M, { ticket_id: ticket, address: 'dsh/canvas/partner', text: 'fence-4-after-restart', why: 'e2e' })).toMatchObject({ ok: false, code: 'too-many' })
    } finally {
      await m.dispose()
    }
  }, 90_000)

  it('positive: wire.ts:880 [superagent-member-inbound] marks 3 refusals terminal refused (persisted across restart, clean health) so 4th succeeds', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-1338-refused-'))
    let m = await mount(home, { teamScope: false })
    try {
      await m.setupTeams()
      let sender = ''
      await vi.waitFor(async () => {
        const s = await m.state()
        expect(s.a2a.address).toMatch(/^superagent-team\//)
        sender = s.a2a.address
        const card = await globalThis.fetch(`http://127.0.0.1:${String(m.port)}/a2a/cli/${encodeURIComponent(sender)}/.well-known/agent-card.json`)
        expect(card.status, JSON.stringify(s.a2a)).toBe(200)
      }, { timeout: 20_000 })
      // With teamScope:false, sender reaches wire.ts:880 directly so M2_ID is refused as [superagent-member-inbound].

      const req = await m.sa({ action: 'request', text: 'member refusal positive e2e' })
      await vi.waitFor(() => expect(m.R.steered.some(t => t.includes(req.triggerId))).toBe(true), { timeout: 10_000 })
      const accepted = await m.tool('superagent_route', m.R, {
        items: [{ trigger_id: req.triggerId, kind: 'accept', title: '拒收释放名额', scope: 's', reason: 'r', member: M_ID }],
      })
      const ticket = accepted.results[0].ticket_id as string
      await vi.waitFor(async () => expect((await m.state()).executor.bindings.some((b: any) => b.ticketId === ticket && b.member === M_ID)).toBe(true), { timeout: 10_000 })

      const cards: Array<{ card: string; task: string }> = []
      for (const n of ['1', '2', '3']) {
        const raised = await m.tool('a2a_outbound_request', m.M, { ticket_id: ticket, address: 'dsh/e4444444', text: `to-member-${n}`, why: 'e2e' })
        expect(raised.ok, JSON.stringify(raised)).toBe(true)
        expect(await m.post('/__dsh_a2a/superagent/decisions', { id: raised.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
        let rec: any
        await vi.waitFor(async () => {
          rec = (await m.state()).outbound.find((row: any) => row.card === raised.card_id)
          expect(rec).toMatchObject({ state: 'refused', attempts: [{ delivery: 'unknown' }] })
          expect(rec.error).toContain('superagent-member-inbound')
        }, { timeout: 20_000 })
        cards.push({ card: raised.card_id, task: rec.task })
      }
      // Terminal refused never authorizes outbound-retry and does not pollute health.
      expect(await m.sa({ action: 'outbound-retry', card_id: cards[0]!.card, task_id: cards[0]!.task })).toMatchObject({ ok: false, code: 'outbound-state' })
      expect((await m.state()).health.filter((p: any) => p.code.startsWith('outbound-note-') || p.code === 'receipt-unsettled')).toEqual([])

      // Restart reload: all 3 refused records reload as `refused` and the 4th request to partner canvas succeeds and delivers.
      await m.dispose()
      m = await mount(home, { teamScope: false })
      await vi.waitFor(async () => {
        const s = await m.state()
        expect(s.a2a.address).toBe(sender)
        const card = await globalThis.fetch(`http://127.0.0.1:${String(m.port)}/a2a/cli/${encodeURIComponent(sender)}/.well-known/agent-card.json`)
        expect(card.status, JSON.stringify(s.a2a)).toBe(200)
        const rows = s.outbound.filter((row: any) => cards.some(c => c.card === row.card))
        expect(rows).toHaveLength(3)
        expect(rows.every((row: any) => row.state === 'refused')).toBe(true)
      }, { timeout: 20_000 })

      const fourth = await m.tool('a2a_outbound_request', m.M, { ticket_id: ticket, address: 'dsh/canvas/partner', text: 'switched-to-partner-canvas', why: 'e2e' })
      expect(fourth.ok, JSON.stringify(fourth)).toBe(true)
      expect(await m.post('/__dsh_a2a/superagent/decisions', { id: fourth.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
      await vi.waitFor(async () => {
        const rec = (await m.state()).outbound.find((row: any) => row.card === fourth.card_id)
        expect(rec?.state).toBe('sent')
      }, { timeout: 20_000 })
      await vi.waitFor(() => expect(m.O.steered.some(t => t.includes('switched-to-partner-canvas'))).toBe(true), { timeout: 10_000 })
    } finally {
      await m.dispose()
    }
  }, 90_000)
})
