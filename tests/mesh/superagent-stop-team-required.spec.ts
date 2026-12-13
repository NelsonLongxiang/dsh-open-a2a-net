// @vitest-environment node
/**
 * #1330: on a node with more than one team, the owner's `stop` / `retry` without a teamId used to look the ticket up
 * in the primary team and answer "Unknown ticket". It now says `team-required` and names the team that has it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
vi.mock('../../src/superagent/upstream/dsh-superagent/src/core/ids.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/superagent/upstream/dsh-superagent/src/core/ids.ts')>()
  return { ...actual, key: (...values: string[]) => {
    const id = actual.key(...values)
    return values[0] === 'ticket' ? '1330abcd' + id.slice(8) : id
  } }
})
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
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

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

const R1_ID = 'session-a1111111aaaa1111'
const M1_ID = 'session-b1111111bbbb1111'
const R2_ID = 'session-a2222222aaaa2222'
const M2_ID = 'session-b2222222bbbb2222'
const P2_ID = 'session-c2222222cccc2222'
const execAs = (agent: Agent) => ({ signal: new AbortController().signal, agent }) as never

async function mountMultiTeam() {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })

  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)

  const agents = ctx.get('agents') as unknown as ManyAgents
  const [R1, M1, R2, M2, P2] = [
    [R1_ID, 'router-primary'],
    [M1_ID, 'member-primary'],
    [R2_ID, 'router-second'],
    [M2_ID, 'member-second'],
    [P2_ID, 'peer-second'],
  ].map(([id, name]) => makeAgent(id!, name!))
  for (const a of [R1!, M1!, R2!, M2!, P2!]) { agents.map.set(String(a.id), a); a.host = ctx }

  apply(ctx, {
    apiKey: '',
    session: 'multi-team-host',
    team: 'dsh',
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: 'multi-team-host',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    dshHome: home,
    superagent: true,
  } as unknown as Config)

  for (const a of [R1!, M1!, R2!, M2!, P2!]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const baseUrl = `http://127.0.0.1:${port}`
  const login = mockGuiLogin()

  const rawPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    globalThis.fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
      body: JSON.stringify(body),
    })

  const ownerPost = async (path: string, body: unknown): Promise<Record<string, any>> =>
    await (await rawPost(path, body, login)).json() as Record<string, any>

  const stateOf = async (teamId?: string): Promise<Record<string, any>> =>
    await (await globalThis.fetch(baseUrl + '/__dsh_a2a/superagent' + (teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''), { headers: login })).json() as Record<string, any>

  const decisionsList = async (): Promise<Array<Record<string, any>>> =>
    ((await (await globalThis.fetch(baseUrl + '/__dsh_a2a/superagent/decisions', { headers: login })).json()) as { decisions: Array<Record<string, any>> }).decisions

  const tool = async (name: string, from: Agent, args: Record<string, unknown>): Promise<Record<string, any>> =>
    await ctx.tools.get(name)!.execute(args, execAs(from)) as Record<string, any>

  for (const a of [R1!, M1!, R2!, M2!, P2!]) await ownerPost('/__dsh_a2a/join', { id: String(a.id) })

  // Bind primary team (teamId = '')
  for (const id of [R1_ID, M1_ID]) {
    expect(await ownerPost('/__dsh_a2a/canvas', { action: 'add-member', name: 'team-primary', id })).toMatchObject({ ok: true })
  }
  expect(await ownerPost('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team-primary', router: R1_ID } })).toMatchObject({ ok: true })

  // Bind secondary team (non-empty teamId)
  for (const id of [R2_ID, M2_ID, P2_ID]) {
    expect(await ownerPost('/__dsh_a2a/canvas', { action: 'add-member', name: 'team-second', id })).toMatchObject({ ok: true })
  }
  const added = await ownerPost('/__dsh_a2a/superagent/teams', { canvas: 'team-second', router: R2_ID })
  expect(added, JSON.stringify(added)).toMatchObject({ ok: true, id: expect.any(String) })
  const secondTeamId = String(added.id)
  expect(secondTeamId).not.toBe('')


  /** A running ticket on one team: requested by the owner, accepted by that team's router. */
  const openTicket = async (router: TestAgent, member: string, teamId?: string): Promise<string> => {
    const asked = await ownerPost('/__dsh_a2a/superagent', { action: 'request', ...(teamId === undefined ? {} : { teamId }), text: 'fixture ticket' })
    await vi.waitFor(() => expect(router.steered.some(t => t.includes(asked.triggerId))).toBe(true), { timeout: 8_000 })
    const accepted = await tool('superagent_route', router, { items: [{ kind: 'accept', trigger_id: asked.triggerId, title: 'fixture ticket', scope: 'fixture only', reason: 'fixture', member }] })
    return String(accepted.results[0].ticket_id)
  }
  const ticketOf = async (id: string, teamId?: string): Promise<Record<string, any> | undefined> =>
    ((await stateOf(teamId)).tickets as Array<Record<string, any>>).find(t => t.id === id)


  return { R1: R1!, R2: R2!, secondTeamId, baseUrl, home, ownerPost, openTicket, ticketOf, stateOf, dispose: async () => { await ctx.fiber.dispose() } }
}

describe('#1330 an orphaned ticket\'s stop card takes the stop authority', () => {
  let node: Awaited<ReturnType<typeof mountMultiTeam>>
  let scoped: Record<string, string>
  let host: SuperagentHost
  const decisions = '/__dsh_a2a/superagent/decisions'
  const reason = '  owner ended the orphaned ticket  '
  const decide = async (cardId: string, headers: Record<string, string>, option: string) => {
    const res = await fetch(node.baseUrl + decisions, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
      body: JSON.stringify({ id: cardId, how: 'choose', option, note: reason }),
    })
    return { status: res.status, body: await res.json() }
  }
  beforeEach(async () => {
    vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
    node = await mountMultiTeam()
    const state = SuperagentHost.prototype.state
    const spy = vi.spyOn(SuperagentHost.prototype, 'state').mockImplementation(function (this: SuperagentHost, ...args) {
      host = this
      return state.apply(this, args)
    })
    try { await node.stateOf() } finally { spy.mockRestore() }
    // Advance the clock after mounting so the production boot grace has elapsed when health runs.
    const now = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 121_000)
    const delegate = issueOwnerDelegate(join(node.home, 'a2a', 'owner-delegates.json'), 'Scoped decider', 1, {
      read: path => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
      write: (path, value) => writeFileSync(path, value),
      random: () => ({ token: 'scoped-decider-1', id: '1' }), now: () => new Date(),
    }, ['decision.decide'])
    scoped = { 'x-dsh-owner-delegate': delegate.token }
  }, 60_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await node.dispose()
    vi.unstubAllGlobals()
  })

  async function orphanCard(): Promise<{ cardId: string; ticketId: string }> {
    const ticketId = await node.openTicket(node.R1, M1_ID)
    await vi.waitFor(() => expect(host.store.tickets.get(ticketId)?.assignments.at(-1)?.state).toBe('running'))
    const assignment = host.store.tickets.get(ticketId)!.assignments.at(-1)!
    host.executor.dropBinding(assignment.id)
    // Run the same orphan scan as the health timer without waiting for the real interval.
    const problems = host.health()
    expect(problems).toContainEqual(expect.objectContaining({ code: 'ticket-orphaned', ticketId }))
    Reflect.apply(Reflect.get(host, 'orphanStopTick'), host, [problems])
    const res = await fetch(node.baseUrl + decisions, { headers: mockGuiLogin() })
    expect(res.status).toBe(200)
    const view = await res.json() as { decisions: Array<{ id: string; orphanStop?: { ticketId: string } }> }
    const card = view.decisions.find(c => c.orphanStop?.ticketId === ticketId)
    expect(card).toBeDefined()
    return { cardId: card!.id, ticketId }
  }

  it('refuses a scoped decider on both the initial choice and a saved stop retry', async () => {
    const { cardId, ticketId } = await orphanCard()
    const refusal = { status: 403, body: { ok: false, code: 'owner-delegate-scope' } }
    expect(await decide(cardId, scoped, 'o1')).toMatchObject(refusal)
    expect(await node.ticketOf(ticketId)).not.toHaveProperty('ended')

    const stop = vi.spyOn(host, 'stopTicket').mockImplementationOnce(() => { throw new Error('fixture stop storage failure') })
    expect(await decide(cardId, mockGuiLogin(), '结掉')).toMatchObject({ status: 200, body: { ok: false, code: 'storage', retryable: true } })
    expect(await decide(cardId, scoped, '1')).toMatchObject(refusal)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(await node.ticketOf(ticketId)).not.toHaveProperty('ended')
    expect(await decide(cardId, mockGuiLogin(), 'o1')).toMatchObject({ status: 200, body: { ok: true, stopped: true } })
    expect(stop).toHaveBeenCalledTimes(2)
  }, 15_000)

  it('lets the browser owner stop the ticket and preserves the reason as sent', async () => {
    const { cardId, ticketId } = await orphanCard()
    expect(await decide(cardId, mockGuiLogin(), '结掉')).toMatchObject({ status: 200, body: { ok: true, stopped: true, ticket_id: ticketId } })
    expect(await node.ticketOf(ticketId)).toMatchObject({ ended: { by: 'human', outcome: 'stopped', reason } })
  }, 15_000)
})

describe('#1330 stop and retry without teamId', () => {
  let node: Awaited<ReturnType<typeof mountMultiTeam>>
  beforeEach(async () => {
    vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
    node = await mountMultiTeam()
  }, 60_000)
  afterEach(async () => { await node.dispose(); vi.unstubAllGlobals() })

  it('another team\'s ticket: team-required naming that team, and the ticket stays open', async () => {
    const id = await node.openTicket(node.R2, M2_ID, node.secondTeamId)
    for (const action of ['retry']) {
      const out = await node.ownerPost('/__dsh_a2a/superagent', { action, ticket_id: id, reason: 'orphan' })
      expect(out, action).toMatchObject({ ok: false, code: 'team-required', teamId: node.secondTeamId, next: expect.stringContaining('teamId') })
      expect(String(out.error)).not.toContain('Unknown ticket')
    }
    expect((await node.ticketOf(id, node.secondTeamId))?.ended).toBeUndefined()
    // With the team it names, the same call ends the ticket.
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: node.secondTeamId, ticket_id: id.slice(0, 8), reason: 'orphan' }))
      .toMatchObject({ ok: true, ticket: { id, ended: { by: 'human', outcome: 'stopped' } } })
  }, 40_000)

  it('a primary-team stop requires explicit team selection', async () => {
    const id = await node.openTicket(node.R1, M1_ID)
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', ticket_id: id, reason: 'done with it' }))
      .toMatchObject({ ok: false, code: 'team-required' })
    expect((await node.ticketOf(id, ''))?.ended).toBeUndefined()
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: id, reason: 'done with it' }))
      .toMatchObject({ ok: true, ticket: { id, ended: { by: 'human', outcome: 'stopped' } } })
  }, 40_000)

  it('an id no team has, and an explicit teamId that lacks the ticket, keep saying Unknown ticket', async () => {
    const id = await node.openTicket(node.R2, M2_ID, node.secondTeamId)
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: 'no-such-ticket', reason: 'x' }))
      .toMatchObject({ ok: false, error: 'Unknown ticket' })
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: id, reason: 'x' }))
      .toMatchObject({ ok: false, error: 'Unknown ticket' })
    expect((await node.ticketOf(id, node.secondTeamId))?.ended).toBeUndefined()
  }, 40_000)

  it('refuses a missing or blank reason and leaves the ticket open', async () => {
    const id = await node.openTicket(node.R1, M1_ID)
    for (const body of [{}, { reason: '' }, { reason: '  \t ' }]) {
      expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: id, ...body }))
        .toMatchObject({ ok: false, code: 'reason' })
    }
    expect((await node.ticketOf(id, ''))?.ended).toBeUndefined()
  }, 40_000)

  it('keeps the reason as sent when it equals the outcome', async () => {
    const id = await node.openTicket(node.R1, M1_ID)
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: id, reason: 'stopped' }))
      .toMatchObject({ ok: true, ticket: { id, ended: { by: 'human', outcome: 'stopped', reason: 'stopped' } } })
  }, 40_000)

  it('two tickets sharing a prefix: ambiguous-ticket and neither is stopped', async () => {
    const first = await node.openTicket(node.R1, M1_ID)
    const second = await node.openTicket(node.R1, M1_ID)
    const prefix = '1330abcd'
    expect(first).not.toBe(second)
    expect(first.startsWith(prefix)).toBe(true)
    expect(second.startsWith(prefix)).toBe(true)
    expect(await node.ownerPost('/__dsh_a2a/superagent', { action: 'stop', teamId: '', ticket_id: prefix, reason: 'x' }))
      .toMatchObject({ ok: false, code: 'ambiguous-ticket' })
    for (const id of [first, second]) expect((await node.ticketOf(id, ''))?.ended).toBeUndefined()
  }, 40_000)
})
