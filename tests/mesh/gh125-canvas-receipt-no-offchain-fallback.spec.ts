// @vitest-environment node
/**
 * #125 structural off-chain receipt leak regression:
 * A bound superagent team's internal mailbox handle (`superagent-team/<hex>`) is never an on-chain settler for a
 * canvas-addressed request. When Host B's inbound ledger row was archived with `endedBy: 'evicted'` (e.g., mailbox or
 * owed-cap eviction) before the team's router emits its formal receipt (such as `outcome: 'rejected'`), `teamCanvasSend`
 * must recover the pinned canvas record and return the receipt from Host B's host face with `onBehalfOf` (settling on
 * Host A as `host-face` with zero `settler-off-chain` in both `observe` and `enforce`). When no inbound ledger record
 * remains at all, `teamCanvasSend` must fail closed as `EXIT_GONE` (4) instead of falling through to the uncorrelated CLI
 * transport and emitting an off-chain receipt from `superagent-team/<hex>`.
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
import { readFileSync, writeFileSync } from 'node:fs'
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
import { MockGuiConnection, mockGuiLogin, reservePort } from './harness.ts'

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
const triggerIn = (card: string): string => /^trigger (\S+) /m.exec(card)![1]!

async function mount(home: string, extra: Partial<Config> = {}, listenPort = 0) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: listenPort })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const [R, M] = [[R_ID, 'router'], [M_ID, 'member']].map(([id, name]) => makeAgent(id!, name!))
  for (const a of [R!, M!]) { agents.map.set(String(a.id), a); a.host = ctx }
  apply(ctx, { apiKey: '', session: 'host-sess', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sa-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true, ...extra } as unknown as Config)
  for (const a of [R!, M!]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const login = mockGuiLogin()
  const post = async (path: string, body: unknown): Promise<Record<string, any>> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...login }, body: JSON.stringify(body),
    })).json() as Record<string, any>
  const sa = (body: unknown) => post('/__dsh_a2a/superagent', body)
  const state = async (): Promise<Record<string, any>> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/superagent`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  const a2aState = async (): Promise<Record<string, any>> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`, { headers: { Connection: 'close' } })).json() as Record<string, any>
  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> =>
    await ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: from } as never) as Record<string, any>
  for (const a of [R!, M!]) await post('/__dsh_a2a/join', { id: String(a.id) })
  const team = async (router: string, members: string[], settings: Record<string, unknown> = {}) => {
    for (const id of [router, ...members]) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
    return await sa({ action: 'settings', settings: { canvas: 'team', router, ...settings } })
  }
  return { ctx, port, R: R!, M: M!, post, sa, state, a2aState, tool, team, dispose: async () => { await ctx.fiber.dispose() } }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#125: bound superagent team never falls back to off-chain CLI receipts', () => {
  it.each(['observe', 'enforce'] as const)('evicted inbound canvas row still returns rejected receipt via host-face with zero settler-off-chain in %s mode', async settlementAuth => {
    const [aPort, bPort] = await Promise.all([reservePort(), reservePort()])
    const url = (port: number) => `http://127.0.0.1:${String(port)}`
    const aHome = mkdtempSync(join(tmpdir(), 'sa-125-origin-'))
    const bHome = mkdtempSync(join(tmpdir(), 'sa-125-target-'))
    const options = { teamScope: true, forwardDirect: true, cardCacheTtlMs: 0, settlementAuth }
    const a = await mount(aHome, { ...options, team: 'alpha', session: 'sa-125-a', originClaimUrl: url(aPort), peers: [url(bPort)] }, aPort)
    let b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-b', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
    try {
      expect(await a.team(R_ID, [M_ID], { sources: { a2a: true } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await a.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      const requester = (await a.state()).a2a.address as string
      expect(await b.team(R_ID, [], { sources: { a2a: true }, bots: { a2a: [requester] }, acceptMode: 'auto', rules: [{ name: 'fixture', text: 'Route test requests.' }] })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await b.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      expect(await b.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'requesters', id: requester, home: url(aPort) })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: requester })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: 'beta/a0000000', peer: url(bPort) })).toMatchObject({ ok: true })

      const req = await a.sa({ action: 'request', text: 'Open origin ticket for #125 evicted receipt' })
      await vi.waitFor(() => expect(a.R.steered.some(t => t.includes(req.triggerId))).toBe(true), { timeout: 8_000 })
      const opened = await a.tool('superagent_route', a.R, {
        items: [{ trigger_id: req.triggerId, kind: 'accept', title: 'Origin ticket', scope: 'fixture', reason: 'owner fixture', member: M_ID }],
      })
      const ticket = opened.results[0].ticket_id as string
      const text = 'Cross-host canvas request that gets evicted on target before rejection'
      const raised = await a.tool('a2a_outbound_request', a.M, { ticket_id: ticket, address: 'beta/canvas/team', text, why: 'fixture' })
      expect(raised).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/superagent/decisions', { id: raised.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
      const outbound = async () => (await a.state()).outbound.find((row: any) => row.card === raised.card_id)
      await vi.waitFor(async () => expect(await outbound()).toMatchObject({ state: 'sent', attempts: [{ delivery: 'accepted' }] }), { timeout: 15_000 })
      const task = (await outbound()).task as string

      // Wait until Host B's router has the candidate trigger in hand, then simulate inbound ledger eviction before rejection.
      await vi.waitFor(() => expect(b.R.steered.some(m => m.includes('[superagent candidate]') && m.includes(text))).toBe(true), { timeout: 25_000 })
      const triggerId = triggerIn(b.R.steered.find(m => m.includes('[superagent candidate]') && m.includes(text))!)
      await b.dispose()

      const ledgerPath = join(bHome, 'a2a', 'tasks.json')
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { tasks: Array<Record<string, any>>; archived?: Array<Record<string, any>> }
      const inbound = ledger.tasks.find(row => row.taskId === task && row.direction === 'inbound')
      expect(inbound).toBeDefined()
      ledger.tasks = ledger.tasks.filter(row => row.taskId !== task)
      ledger.archived = [...(ledger.archived ?? []), {
        taskId: inbound!.taskId, team: inbound!.team, peer: inbound!.peer, startedAt: inbound!.startedAt,
        ...(inbound!.contextId !== undefined ? { contextId: inbound!.contextId } : {}),
        resolvedAt: Date.now(), summary: 'mailbox-evicted', endedBy: 'evicted', direction: 'inbound',
        ...(inbound!.sender !== undefined ? { sender: inbound!.sender } : {}),
        ...(inbound!.auth !== undefined ? { auth: inbound!.auth } : {}),
      }]
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2))

      b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-b', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
      await vi.waitFor(async () => {
        const st = await b.a2aState()
        expect(st.tasks.some((row: any) => row.taskId === task)).toBe(false)
        expect(st.archived.some((row: any) => row.taskId === task && row.endedBy === 'evicted')).toBe(true)
        expect((await b.state()).a2a.address).toMatch(/^superagent-team\//)
      }, { timeout: 15_000 })

      // Host B's router now ignores/rejects the candidate: receipt must leave via host-face (onBehalfOf: beta/canvas/team), never CLI fallback.
      const rejected = await b.tool('superagent_route', b.R, {
        items: [{ trigger_id: triggerId, kind: 'ignore', reason: 'out of scope after eviction' }],
      })
      expect(rejected, JSON.stringify(rejected)).toMatchObject({ ok: true, results: [{ decision: 'ignore' }] })

      await vi.waitFor(async () => {
        const net = await a.a2aState()
        expect(net.archived.filter((row: any) => row.taskId === task)).toMatchObject([{
          disposition: 'result', outcome: 'rejected', settledBy: { chain_role: 'host-face' },
        }])
        expect(await outbound()).toMatchObject({ state: 'answered', task, noted: true })
      }, { timeout: 30_000 })
      expect((await a.a2aState()).settlement.refusals.filter((row: any) => row.taskId === task)).toEqual([])
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
    }
  }, 90_000)

  it('missing inbound ledger record fails closed as gone and never emits an off-chain superagent-team CLI receipt', async () => {
    const [aPort, bPort] = await Promise.all([reservePort(), reservePort()])
    const url = (port: number) => `http://127.0.0.1:${String(port)}`
    const aHome = mkdtempSync(join(tmpdir(), 'sa-125-gone-origin-'))
    const bHome = mkdtempSync(join(tmpdir(), 'sa-125-gone-target-'))
    const options = { teamScope: true, forwardDirect: true, cardCacheTtlMs: 0, settlementAuth: 'observe' as const }
    const a = await mount(aHome, { ...options, team: 'alpha', session: 'sa-125-ga', originClaimUrl: url(aPort), peers: [url(bPort)] }, aPort)
    let b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-gb', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
    try {
      expect(await a.team(R_ID, [M_ID], { sources: { a2a: true } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await a.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      const requester = (await a.state()).a2a.address as string
      expect(await b.team(R_ID, [], { sources: { a2a: true }, bots: { a2a: [requester] }, acceptMode: 'auto', rules: [{ name: 'fixture', text: 'Route test requests.' }] })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await b.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      expect(await b.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'requesters', id: requester, home: url(aPort) })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: requester })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: 'beta/a0000000', peer: url(bPort) })).toMatchObject({ ok: true })

      const req = await a.sa({ action: 'request', text: 'Open origin ticket for #125 purged ledger' })
      await vi.waitFor(() => expect(a.R.steered.some(t => t.includes(req.triggerId))).toBe(true), { timeout: 8_000 })
      const opened = await a.tool('superagent_route', a.R, {
        items: [{ trigger_id: req.triggerId, kind: 'accept', title: 'Origin ticket', scope: 'fixture', reason: 'owner fixture', member: M_ID }],
      })
      const ticket = opened.results[0].ticket_id as string
      const text = 'Cross-host canvas request whose ledger row disappears on target'
      const raised = await a.tool('a2a_outbound_request', a.M, { ticket_id: ticket, address: 'beta/canvas/team', text, why: 'fixture' })
      expect(raised).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/superagent/decisions', { id: raised.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
      const outbound = async () => (await a.state()).outbound.find((row: any) => row.card === raised.card_id)
      await vi.waitFor(async () => expect(await outbound()).toMatchObject({ state: 'sent', attempts: [{ delivery: 'accepted' }] }), { timeout: 15_000 })
      const task = (await outbound()).task as string

      await vi.waitFor(() => expect(b.R.steered.some(m => m.includes('[superagent candidate]') && m.includes(text))).toBe(true), { timeout: 25_000 })
      const triggerId = triggerIn(b.R.steered.find(m => m.includes('[superagent candidate]') && m.includes(text))!)
      await b.dispose()

      // Drop the inbound row completely (simulating archive cap overflow past 64 rows).
      const ledgerPath = join(bHome, 'a2a', 'tasks.json')
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { tasks: Array<Record<string, any>>; archived?: Array<Record<string, any>> }
      ledger.tasks = ledger.tasks.filter(row => row.taskId !== task)
      ledger.archived = (ledger.archived ?? []).filter(row => row.taskId !== task)
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2))

      b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-gb', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
      await vi.waitFor(async () => {
        const st = await b.a2aState()
        expect(st.tasks.some((row: any) => row.taskId === task)).toBe(false)
        expect(st.archived.some((row: any) => row.taskId === task)).toBe(false)
      }, { timeout: 15_000 })

      const rejected = await b.tool('superagent_route', b.R, {
        items: [{ trigger_id: triggerId, kind: 'ignore', reason: 'rejected after ledger purge' }],
      })
      expect(rejected, JSON.stringify(rejected)).toMatchObject({ ok: true, results: [{ decision: 'ignore' }] })

      // Host B must fail closed (a2a-reply error, message marked gone) and NEVER emit an off-chain receipt to Host A.
      await vi.waitFor(async () => {
        const sb = await b.state()
        expect(sb.a2a.health['a2a-reply']).toMatchObject({ state: 'error', values: { task } })
      }, { timeout: 20_000 })
      const net = await a.a2aState()
      expect(net.settlement.refusals.filter((row: any) => row.taskId === task)).toEqual([])
      expect(net.archived.filter((row: any) => row.taskId === task)).toEqual([])
      expect(net.tasks.some((row: any) => row.taskId === task && row.status === 'pending')).toBe(true)
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
    }
  }, 90_000)
})
