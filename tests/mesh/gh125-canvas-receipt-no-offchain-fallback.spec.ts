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
  it.each(['observe', 'enforce'] as const)('canvas receipt returns via host-face after the inbound row leaves the archive in %s mode', async settlementAuth => {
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
      await vi.waitFor(async () => {
        const row = await outbound()
        expect(row, JSON.stringify(row)).toMatchObject({ state: 'sent', attempts: [{ delivery: 'accepted' }] })
      }, { timeout: 15_000 })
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
      ledger.archived.unshift(...Array.from({ length: 64 }, (_, i) => ({
        taskId: 'archive-filler-' + i, team: 'alpha', peer: url(aPort), startedAt: Date.now(),
        resolvedAt: Date.now(), summary: 'completed', endedBy: 'receipt', direction: 'outbound',
      })))
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2))

      b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-b', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
      await vi.waitFor(async () => {
        const st = await b.a2aState()
        expect(st.tasks.some((row: any) => row.taskId === task)).toBe(false)
        expect(st.archived.some((row: any) => row.taskId === task)).toBe(false)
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
      await vi.waitFor(async () => {
        const row = await outbound()
        expect(row, JSON.stringify(row)).toMatchObject({ state: 'sent', attempts: [{ delivery: 'accepted' }] })
      }, { timeout: 15_000 })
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

  it('evicted inbound canvas row without carrier_key (peer host session requester) still returns via host-face with zero settler-off-chain', async () => {
    const [aPort, bPort] = await Promise.all([reservePort(), reservePort()])
    const url = (port: number) => `http://127.0.0.1:${String(port)}`
    const aHome = mkdtempSync(join(tmpdir(), 'sa-125-nokey-origin-'))
    const bHome = mkdtempSync(join(tmpdir(), 'sa-125-nokey-target-'))
    const options = { teamScope: true, forwardDirect: true, cardCacheTtlMs: 0, settlementAuth: 'enforce' as const }
    const a = await mount(aHome, { ...options, team: 'alpha', session: 'sa-125-na', originClaimUrl: url(aPort), peers: [url(bPort)] }, aPort)
    let b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-nb', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
    try {
      const callerHandle = 'alpha/a0000000'
      expect(await b.team(R_ID, [], { sources: { a2a: true }, bots: { a2a: [callerHandle] }, acceptMode: 'auto', rules: [{ name: 'fixture', text: 'Route test requests.' }] })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await b.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      // Link Host A's session `alpha/a0000000` with Host B's canvas without involving a remote CLI deposit.
      expect(await b.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id: callerHandle, peer: url(aPort) })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'shared', id: R_ID })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'shared', id: 'beta/a0000000', peer: url(bPort) })).toMatchObject({ ok: true })

      const text = 'Peer session canvas request evicted without carrier_key'
      const routed = await a.tool('a2a_route', a.R, { team: 'beta/canvas/team', message: text, async: true })
      expect(routed, JSON.stringify(routed)).toMatchObject({ ok: true })
      const task = routed.task_id as string

      await vi.waitFor(() => expect(b.R.steered.some(m => m.includes('[superagent candidate]') && m.includes(text))).toBe(true), { timeout: 25_000 })
      const triggerId = triggerIn(b.R.steered.find(m => m.includes('[superagent candidate]') && m.includes(text))!)
      await b.dispose()

      const ledgerPath = join(bHome, 'a2a', 'tasks.json')
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { tasks: Array<Record<string, any>>; archived?: Array<Record<string, any>> }
      const inbound = ledger.tasks.find(row => row.taskId === task && row.direction === 'inbound')
      expect(inbound).toBeDefined()
      // Explicitly assert this evicted inbound row has NO carrier_key (non-remote-CLI canvas request).
      expect(inbound!.auth?.carrier_key).toBeUndefined()
      ledger.tasks = ledger.tasks.filter(row => row.taskId !== task)
      ledger.archived = [...(ledger.archived ?? []), {
        taskId: inbound!.taskId, team: inbound!.team, peer: inbound!.peer, startedAt: inbound!.startedAt,
        ...(inbound!.contextId !== undefined ? { contextId: inbound!.contextId } : {}),
        resolvedAt: Date.now(), summary: 'mailbox-evicted', endedBy: 'evicted', direction: 'inbound',
        ...(inbound!.sender !== undefined ? { sender: inbound!.sender } : {}),
        ...(inbound!.auth !== undefined ? { auth: inbound!.auth } : {}),
      }]
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2))

      b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-nb', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
      await vi.waitFor(async () => {
        const st = await b.a2aState()
        expect(st.archived.some((row: any) => row.taskId === task && row.endedBy === 'evicted' && row.auth?.carrier_key === undefined)).toBe(true)
      }, { timeout: 15_000 })

      const rejected = await b.tool('superagent_route', b.R, {
        items: [{ trigger_id: triggerId, kind: 'ignore', reason: 'out of scope without carrier_key' }],
      })
      expect(rejected, JSON.stringify(rejected)).toMatchObject({ ok: true, results: [{ decision: 'ignore' }] })

      await vi.waitFor(async () => {
        const net = await a.a2aState()
        expect(net.archived.filter((row: any) => row.taskId === task)).toMatchObject([{
          disposition: 'result', outcome: 'rejected', settledBy: { chain_role: 'host-face' },
        }])
      }, { timeout: 30_000 })
      expect((await a.a2aState()).settlement.refusals.filter((row: any) => row.taskId === task)).toEqual([])
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
    }
  }, 90_000)

  it('unbound team mailbox returning a receipt to a remote CLI handle keeps the normal CLI receipt path deliverable', async () => {
    const [aPort, bPort] = await Promise.all([reservePort(), reservePort()])
    const url = (port: number) => `http://127.0.0.1:${String(port)}`
    const aHome = mkdtempSync(join(tmpdir(), 'sa-125-unbound-origin-'))
    const bHome = mkdtempSync(join(tmpdir(), 'sa-125-unbound-target-'))
    const options = { teamScope: true, forwardDirect: true, cardCacheTtlMs: 0, settlementAuth: 'observe' as const }
    const a = await mount(aHome, { ...options, team: 'alpha', session: 'sa-125-ua', originClaimUrl: url(aPort), peers: [url(bPort)] }, aPort)
    const b = await mount(bHome, { ...options, team: 'beta', session: 'sa-125-ub', originClaimUrl: url(bPort), peers: [url(aPort)] }, bPort)
    try {
      expect(await a.team(R_ID, [M_ID], { sources: { a2a: true } })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await a.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      const requester = (await a.state()).a2a.address as string

      // Bind Host B initially so the ticket opens from Host A's remote CLI handle `requester`,
      // then unbind Host B's canvas before stopping the ticket so the receipt leaves from an UNBOUND team mailbox.
      expect(await b.team(R_ID, [M_ID], { sources: { a2a: true }, bots: { a2a: [requester] }, acceptMode: 'auto', rules: [{ name: 'fixture', text: 'Route requests.' }] })).toMatchObject({ ok: true })
      await vi.waitFor(async () => expect((await b.state()).a2a.health['a2a-deposit']?.state).toBe('ready'), { timeout: 15_000 })
      const targetMailbox = (await b.state()).a2a.address as string
      expect(await b.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'requesters', id: requester, home: url(aPort) })).toMatchObject({ ok: true })
      expect(await b.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'requesters', id: targetMailbox })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: requester })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: 'beta/a0000000', peer: url(bPort) })).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/canvas', { action: 'add-member', name: 'destinations', id: targetMailbox, home: url(bPort) })).toMatchObject({ ok: true })

      const req = await a.sa({ action: 'request', text: 'Open origin ticket for unbound CLI compatibility' })
      await vi.waitFor(() => expect(a.R.steered.some(t => t.includes(req.triggerId))).toBe(true), { timeout: 8_000 })
      const opened = await a.tool('superagent_route', a.R, {
        items: [{ trigger_id: req.triggerId, kind: 'accept', title: 'Unbound CLI ticket', scope: 'fixture', reason: 'owner fixture', member: M_ID }],
      })
      const ticket = opened.results[0].ticket_id as string
      const text = 'Request whose target team unbinds its canvas before returning via normal CLI receipt'
      const raised = await a.tool('a2a_outbound_request', a.M, { ticket_id: ticket, address: 'beta/canvas/team', text, why: 'fixture' })
      expect(raised).toMatchObject({ ok: true })
      expect(await a.post('/__dsh_a2a/superagent/decisions', { id: raised.card_id, how: 'choose', option: '批准：以团队名义发出' })).toMatchObject({ ok: true, approved: true })
      const outbound = async () => (await a.state()).outbound.find((row: any) => row.card === raised.card_id)
      await vi.waitFor(async () => {
        const row = await outbound()
        expect(row, JSON.stringify(row)).toMatchObject({ state: 'sent', attempts: [{ delivery: 'accepted' }] })
      }, { timeout: 15_000 })
      const task = (await outbound()).task as string

      // Host B accepts the candidate into an open ticket, then unbinds its canvas so its mailbox is no longer canvas-bound.
      await vi.waitFor(() => expect(b.R.steered.some(m => m.includes('[superagent candidate]') && m.includes(text))).toBe(true), { timeout: 25_000 })
      const triggerId = triggerIn(b.R.steered.find(m => m.includes('[superagent candidate]') && m.includes(text))!)
      const bOpened = await b.tool('superagent_route', b.R, {
        items: [{ trigger_id: triggerId, kind: 'accept', title: 'Target ticket before unbind', scope: 'fixture', reason: 'compat test', rules: ['fixture'], member: M_ID }],
      })
      expect(bOpened, JSON.stringify(bOpened)).toMatchObject({ ok: true, results: [{ ok: true, ticket_id: expect.any(String) }] })
      const bTicket = bOpened.results[0].ticket_id as string
      // Wait for acknowledgement to clear, then unbind Host B's canvas so teamMailboxOf(row.team) is undefined and boundTeam is false.
      await vi.waitFor(async () => {
        expect((await a.a2aState()).tasks.find((row: any) => row.taskId === task)).toMatchObject({ status: 'pending', acknowledgedAt: expect.any(Number) })
      }, { timeout: 25_000 })
      expect(await b.sa({ action: 'settings', settings: { canvas: '', router: '' } })).toMatchObject({ ok: true })
      expect((await b.state()).settings.canvas).toBeUndefined()

      // Owner stops the ticket from the now-unbound mailbox: teamCanvasSend must return undefined (not gone) so A2ASource delivers via normal CLI receipt.
      expect(await b.sa({ action: 'stop', teamId: '', ticket_id: bTicket, reason: 'stopped after canvas unbind' })).toMatchObject({ ok: true })

      await vi.waitFor(async () => {
        const aNet = await a.a2aState()
        expect(aNet.archived.filter((row: any) => row.taskId === task)).toMatchObject([{
          disposition: 'result', outcome: 'abandoned', endedBy: 'receipt', settledBy: { caller: targetMailbox },
        }])
        const src = JSON.parse(readFileSync(join(bHome, 'a2a', 'superagent', 'a2a-source.json'), 'utf8')) as Record<string, Record<string, unknown>>
        expect(src['a2a-answered']?.[task]).toBeDefined()
      }, { timeout: 30_000 })
      expect((await b.state()).a2a.health['a2a-reply']?.state).not.toBe('error')
    } finally {
      await Promise.all([a.dispose(), b.dispose()])
    }
  }, 90_000)
})
