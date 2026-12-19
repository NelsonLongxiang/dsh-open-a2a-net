// @vitest-environment node
/**
 * #934 follow-up (comment 7179965170): on a multi-team node, deciding a waiting card without teamId
 * (or with the wrong teamId) returns code 'team' naming the owning team instead of misleading 'stale';
 * deciding with the right teamId succeeds under existing owner/delegate permissions; retrying an already
 * decided card or one whose ticket moved on returns 'stale' (preserving #938 now.decided). Unauthenticated,
 * under-scoped, or non-browser peer-channel callers are refused before any teamId disclosure.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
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
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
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
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let nextDelegate = 0
  const io = {
    read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
    write: (path: string, value: string) => writeFileSync(path, value),
    random: () => { const id = String(++nextDelegate); return { token: `dshod_fixture_${id}`, id } },
    now: () => new Date(),
  }
  const issue = (scope?: readonly OwnerAction[]) => issueOwnerDelegate(storePath, 'Orchestrator', 1, io, scope)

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

  // Raise one waiting router decision card on primary team
  const card1 = await tool('superagent_decision_propose', R1!, {
    question: '主团队决策卡？',
    options: ['方案甲', '方案乙'],
    recommended: '方案甲',
    level: 'P2',
    reason: '隔离回归测试用卡',
  })
  expect(card1, JSON.stringify(card1)).toMatchObject({ ok: true, id: expect.any(String) })

  // Raise one waiting router decision card on secondary team
  const card2 = await tool('superagent_decision_propose', R2!, {
    question: '副团队决策卡？',
    options: ['继续', '取消'],
    recommended: '继续',
    level: 'P2',
    reason: '隔离回归测试用卡',
  })
  expect(card2, JSON.stringify(card2)).toMatchObject({ ok: true, id: expect.any(String) })

  // Raise one ticket question card + one peer-channel card on secondary team
  const req2 = await ownerPost('/__dsh_a2a/superagent', { action: 'request', teamId: secondTeamId, text: 'secondary fixture ticket' })
  await vi.waitFor(() => expect(R2!.steered.some(t => t.includes(req2.triggerId))).toBe(true), { timeout: 8_000 })
  const acc2 = await tool('superagent_route', R2!, { items: [{ kind: 'accept', trigger_id: req2.triggerId, title: 'secondary ticket', scope: 'fixture only', reason: 'fixture', member: M2_ID }] })
  const ticket2 = acc2.results[0].ticket_id
  await vi.waitFor(async () => expect((await stateOf(secondTeamId)).executor.bindings.some((r: any) => r.ticketId === ticket2)).toBe(true), { timeout: 8_000 })
  const q2 = await tool('a2a_ticket_report', M2!, {
    ticket_id: ticket2,
    state: 'waiting',
    summary: '等待决定',
    question: '副团队工单提问卡？',
    options: ['采用', '跳过'],
    recommended: '采用',
    level: 'P2',
  })
  expect(q2, JSON.stringify(q2)).toMatchObject({ ok: true })
  const ticketCard2 = (await decisionsList()).find(c => c.source === 'ticket' && c.teamId === secondTeamId)
  expect(ticketCard2?.id).toEqual(expect.any(String))

  const peerCard2 = await tool('a2a_ticket_report', M2!, { state: 'progress', ticket_id: ticket2, summary: 'peer fixture', peer_channel: { to: P2_ID } })
  expect(peerCard2, JSON.stringify(peerCard2)).toMatchObject({ ok: true, id: expect.any(String) })

  return {
    M2: M2!,
    secondTeamId,
    secondaryTicketId: ticket2,
    primaryCardId: String(card1.id),
    secondaryCardId: String(card2.id),
    secondaryTicketCardId: String(ticketCard2!.id),
    secondaryPeerCardId: String(peerCard2.id),
    rawPost,
    ownerPost,
    decisionsList,
    tool,
    issue,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('multi-team decision card teamId diagnostic (#934 follow-up)', () => {
  it('returns code=team naming the owning teamId when teamId is omitted or wrong, without mutating waiting cards', async () => {
    const f = await mountMultiTeam()
    try {
      const deciderHeaders = { 'x-dsh-owner-delegate': f.issue(['decision.decide']).token }

      // Omitted teamId on secondary router card via delegate
      const missingRes = await f.rawPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryCardId, how: 'choose', option: '继续' }, deciderHeaders)
      expect(missingRes.status).toBe(200)
      const missingBody = await missingRes.json()
      expect(missingBody).toMatchObject({ ok: false, code: 'team', teamId: f.secondTeamId })
      expect(String(missingBody.error)).toContain(f.secondTeamId)
      expect(String(missingBody.error)).toContain('teamId')

      // Omitted teamId on secondary ticket question card and peer-channel card (browser owner)
      const missingTicket = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryTicketCardId, how: 'choose', option: '采用' })
      expect(missingTicket).toMatchObject({ ok: false, code: 'team', teamId: f.secondTeamId })
      expect(String(missingTicket.error)).toContain(f.secondTeamId)

      const missingPeer = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryPeerCardId, how: 'choose', option: 'o1' })
      expect(missingPeer).toMatchObject({ ok: false, code: 'team', teamId: f.secondTeamId })
      expect(String(missingPeer.error)).toContain(f.secondTeamId)

      // Wrong non-existent teamId on secondary card still returns code=team with owning teamId
      const wrongNonexistent = await f.ownerPost('/__dsh_a2a/superagent/decisions', { teamId: 'deadbeef', id: f.secondaryCardId, how: 'choose', option: '继续' })
      expect(wrongNonexistent).toMatchObject({ ok: false, code: 'team', teamId: f.secondTeamId })
      expect(String(wrongNonexistent.error)).toContain(f.secondTeamId)

      // Wrong existing teamId on primary card returns code=team with teamId: ''
      const wrongForPrimary = await f.ownerPost('/__dsh_a2a/superagent/decisions', { teamId: f.secondTeamId, id: f.primaryCardId, how: 'choose', option: '方案甲' })
      expect(wrongForPrimary).toMatchObject({ ok: false, code: 'team', teamId: '' })

      // Waiting cards stay intact
      const waitingIds = (await f.decisionsList()).map(c => c.id)
      expect(waitingIds).toContain(f.secondaryCardId)
      expect(waitingIds).toContain(f.secondaryTicketCardId)
      expect(waitingIds).toContain(f.primaryCardId)
    } finally {
      await f.dispose()
    }
  }, 30_000)

  it('decides with the correct teamId under existing permissions and returns stale on retry', async () => {
    const f = await mountMultiTeam()
    try {
      const deciderHeaders = { 'x-dsh-owner-delegate': f.issue(['decision.decide']).token }

      const decidedRes = await f.rawPost('/__dsh_a2a/superagent/decisions', { teamId: f.secondTeamId, id: f.secondaryCardId, how: 'choose', option: '继续' }, deciderHeaders)
      expect(decidedRes.status).toBe(200)
      expect(await decidedRes.json()).toMatchObject({ ok: true })

      const decidedTicket = await f.ownerPost('/__dsh_a2a/superagent/decisions', { teamId: f.secondTeamId, id: f.secondaryTicketCardId, how: 'choose', option: '采用' })
      expect(decidedTicket).toMatchObject({ ok: true })

      const decidedPrimary = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.primaryCardId, how: 'choose', option: '方案甲' })
      expect(decidedPrimary).toMatchObject({ ok: true })

      // Retrying an already-decided card returns stale (preserving #938 now.decided with right teamId, and stale without teamId)
      const staleWithTeam = await f.ownerPost('/__dsh_a2a/superagent/decisions', { teamId: f.secondTeamId, id: f.secondaryCardId, how: 'choose', option: '继续' })
      expect(staleWithTeam).toMatchObject({ ok: false, code: 'stale', now: { decided: { by: 'delegate', delegate: 'Orchestrator' } } })

      const staleWithoutTeam = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryCardId, how: 'choose', option: '继续' })
      expect(staleWithoutTeam).toMatchObject({ ok: false, code: 'stale' })

      const staleTicketWithoutTeam = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryTicketCardId, how: 'choose', option: '采用' })
      expect(staleTicketWithoutTeam).toMatchObject({ ok: false, code: 'stale' })

      // Unknown teamId with no matching waiting card keeps existing 404
      const unknownTeam = await f.rawPost('/__dsh_a2a/superagent/decisions', { teamId: 'deadbeef', id: 'd-no-such-card', how: 'choose', option: '继续' }, deciderHeaders)
      expect(unknownTeam.status).toBe(404)
      expect(await unknownTeam.json()).toMatchObject({ ok: false, error: 'no such team on this instance' })
    } finally {
      await f.dispose()
    }
  }, 30_000)

  it('refuses unauthenticated, under-scoped, and non-browser peer-channel callers before disclosing teamId', async () => {
    const f = await mountMultiTeam()
    try {
      const deciderHeaders = { 'x-dsh-owner-delegate': f.issue(['decision.decide']).token }
      const readerHeaders = { 'x-dsh-owner-delegate': f.issue(['team.read']).token }

      const unauthMissing = await f.rawPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryCardId, how: 'choose', option: '继续' })
      expect(unauthMissing.status).toBe(401)
      expect(JSON.stringify(await unauthMissing.json())).not.toContain(f.secondTeamId)

      const unauthWrong = await f.rawPost('/__dsh_a2a/superagent/decisions', { teamId: 'deadbeef', id: f.secondaryCardId, how: 'choose', option: '继续' })
      expect(unauthWrong.status).toBe(401)
      expect(JSON.stringify(await unauthWrong.json())).not.toContain(f.secondTeamId)

      const underScoped = await f.rawPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryCardId, how: 'choose', option: '继续' }, readerHeaders)
      expect(underScoped.status).toBe(403)
      const underScopedBody = await underScoped.json()
      expect(underScopedBody).toMatchObject({ ok: false, code: 'owner-delegate-scope' })
      expect(JSON.stringify(underScopedBody)).not.toContain(f.secondTeamId)

      const delegatePeer = await f.rawPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryPeerCardId, how: 'choose', option: 'o1' }, deciderHeaders)
      expect(delegatePeer.status).toBe(401)
      expect(JSON.stringify(await delegatePeer.json())).not.toContain(f.secondTeamId)
    } finally {
      await f.dispose()
    }
  }, 30_000)

  it('returns stale (not team) when a secondary-team ticket question moved on without being decided', async () => {
    const f = await mountMultiTeam()
    try {
      // Replace the question on the secondary ticket so the old ticket card is no longer waiting
      const replaced = await f.tool('a2a_ticket_report', f.M2, {
        ticket_id: f.secondaryTicketId,
        state: 'waiting',
        summary: '改问',
        question: '换个问题？',
        options: ['甲', '乙'],
        recommended: '甲',
        level: 'P2',
      })
      expect(replaced).toMatchObject({ ok: true })

      const withTeam = await f.ownerPost('/__dsh_a2a/superagent/decisions', { teamId: f.secondTeamId, id: f.secondaryTicketCardId, how: 'choose', option: '采用' })
      expect(withTeam).toMatchObject({ ok: false, code: 'stale', now: { ticket: { id: f.secondaryTicketId } } })

      const withoutTeam = await f.ownerPost('/__dsh_a2a/superagent/decisions', { id: f.secondaryTicketCardId, how: 'choose', option: '采用' })
      expect(withoutTeam).toMatchObject({ ok: false, code: 'stale' })
    } finally {
      await f.dispose()
    }
  }, 30_000)
})
