// @vitest-environment node
/**
 * #852 option D-2 end to end: with structured consent on, the browser owner's decision in the UI reaches the proposing
 * builder session as a host note. The note is not consent: before the decision nothing is sent and `apply` is refused; after
 * an approval `apply` goes through with no one typing anything; after a rejection it stays refused.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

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

// Keep issue filing on a synthetic transport even if a regression lets the tool reach it.
const gh = vi.hoisted(() => vi.fn(async (_args: string[]) => JSON.stringify({ html_url: 'https://example.invalid/issues/1', number: 1 })))
vi.mock('../../src/superagent/host/pr-follow.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/pr-follow.ts')>(),
  defaultGh: gh,
}))

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { BUILDER_PRESET, MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

class ManyAgents extends Service {
  map = new Map<string, Agent>()
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): never { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.map.values()] }
  get(id: Agent['id']): Agent | undefined { return this.map.get(String(id)) }
}
class MockPresets extends Service {
  presets = new Map<unknown, string>()
  constructor(ctx: Context) { super(ctx, 'agentPresets') }
  inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> {
    const id = this.presets.get(agentCtx)
    return id === undefined ? [] : [{ id }]
  }
}
class MockTitles extends Service {
  constructor(ctx: Context) { super(ctx, 'sessionTitle') }
  get(): undefined { return undefined }
}
interface TestAgent extends Agent { received: Array<{ id?: string; source?: Record<string, unknown>; content?: Array<{ type?: string; text?: string }> }>; events: unknown[] }
function makeAgent(id: string, name: string): TestAgent {
  const events: unknown[] = []
  const received: TestAgent['received'] = []
  const take = (message: Record<string, unknown>): void => { received.push(message as TestAgent['received'][number]); events.push({ type: 'user/message', time: Date.now(), data: message }) }
  return { id: SessionId(id), ctx: { sessionId: id }, status: 'idle', session: { id: SessionId(id), events, title: name }, events, received, followup: take, steer: take } as unknown as TestAgent
}

const CONTROL_KEY = 'builder-s2-control-key'
const BUILDER_ID = 'session-b0000000bbbb0002'
const ROUTER_ID = 'session-a0000000aaaa0002'
const MEMBER_ID = 'session-c0000000cccc0002'
const CONSENT = '/__dsh_a2a/superagent/consent'

/** `'omit'` leaves the key out of the config (the default); a boolean writes it. `givenHome` reuses a home across a restart. */
async function boot(consent: boolean | 'omit' = true, givenHome?: string) {
  const home = givenHome ?? tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockTitles)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  const builder = makeAgent(BUILDER_ID, 'Team Builder')
  const router = makeAgent(ROUTER_ID, 'Router One')
  const member = makeAgent(MEMBER_ID, 'Member One')
  for (const [a, p] of [[builder, BUILDER_PRESET], [router, ROUTER_PRESET], [member, MEMBER_PRESET]] as const) { agents.map.set(String(a.id), a); presets.presets.set((a as unknown as { ctx: unknown }).ctx, p) }
  const config = {
    apiKey: CONTROL_KEY, session: 'notice-host', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'notice-host',
    peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true, ...(consent === 'omit' ? {} : { superagentStructuredConsent: consent }),
  } as unknown as Config
  if (consent === 'omit' && Object.hasOwn(config, 'superagentStructuredConsent')) throw new Error('the default case must leave the key out')
  apply(ctx, config)
  for (const a of [builder, router, member]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const baseUrl = `http://127.0.0.1:${(ctx as unknown as { webServer: { port: number } }).webServer.port}`
  for (const id of [BUILDER_ID, ROUTER_ID, MEMBER_ID]) {
    await fetch(`${baseUrl}/__dsh_a2a/join`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' }, body: JSON.stringify({ id }) })
  }
  const asOwner = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, ...mockGuiLogin() }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const asVisitor = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const tool = (name: string, agent: Agent, args: Record<string, unknown>) => ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent } as never) as Promise<Record<string, any>>
  return { ctx, agents, home, builder, router, member, asOwner, asVisitor, tool, close: async () => { await ctx.fiber.dispose() }, dispose: async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) } }
}

const json = async (res: Response) => (await res.json()) as Record<string, any>
const proposeOps = (n: string) => ({ summary: 'ops team ' + n, ops: [{ op: 'team.create', params: { canvas: 'ops-' + n, router: ROUTER_ID } }] })
const notices = (f: Awaited<ReturnType<typeof boot>>) => f.builder.received.filter(m => m.source?.kind === 'consent-notice')

describe('#852 D-2: the owner\'s decision in the UI reaches the proposing session as a note', () => {
  it('nothing is sent before a decision, and `apply` is refused; an approval sends one note once, and then `apply` runs with no one typing', async () => {
    const f = await boot()
    try {
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('a'))
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const id = String(proposed.id), hash = String(proposed.consentHash)
      expect(hash).toMatch(/^[a-f0-9]{64}$/)
      expect(notices(f)).toHaveLength(0)
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id })).toMatchObject({ ok: false, code: 'not-confirmed' })

      // A caller that is not the browser owner decides nothing and sends nothing.
      expect((await f.asVisitor('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: hash, decision: 'approve' })).status).toBeGreaterThanOrEqual(401)
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: 'c'.repeat(64), decision: 'approve' })).status).toBe(409)
      expect(notices(f)).toHaveLength(0)

      const approved = await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: hash, decision: 'approve' })
      expect(approved.status, JSON.stringify(await approved.clone().json())).toBe(200)
      const got = notices(f)
      expect(got).toHaveLength(1)
      expect(got[0]!.source).toEqual({ kind: 'consent-notice', consentKind: 'blueprint', proposalId: id, decision: 'approve' })
      const text = String(got[0]!.content?.[0]?.text)
      for (const part of [id, hash.slice(0, 12), '已在界面批准', 'superagent_blueprint_apply', '不是确认']) expect(text, part).toContain(part)
      expect(text).not.toContain(hash)

      // A second decision changes nothing and sends nothing.
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: hash, decision: 'reject' })).status).toBe(409)
      expect(notices(f)).toHaveLength(1)

      // The note is only the trigger: the gate lets the tool run because of the owner's click, not because of the note.
      const applied = await f.tool('superagent_blueprint_apply', f.builder, { id })
      expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true })
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id })).toMatchObject({ ok: false })
    } finally { await f.dispose() }
  })

  it('a rejection sends the note that says not to run it, and `apply` stays refused', async () => {
    const f = await boot()
    try {
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('r'))
      const id = String(proposed.id), hash = String(proposed.consentHash)
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: hash, decision: 'reject' })).status).toBe(200)
      const got = notices(f)
      expect(got).toHaveLength(1)
      expect(got[0]!.source).toMatchObject({ decision: 'reject' })
      expect(String(got[0]!.content?.[0]?.text)).toContain('不要调用 superagent_blueprint_apply')
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id })).toMatchObject({ ok: false, code: 'rejected' })
    } finally { await f.dispose() }
  })

  it.each([
    ['is loaded for the note', true],
    ['and cannot be loaded hears the note once it is', false],
  ])('a session that is not running %s', async (_case, loads) => {
    const f = await boot()
    try {
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('s'))
      const agent = f.builder as unknown as Agent
      let asked = 0
      const load = (): void => { f.agents.map.set(BUILDER_ID, agent); f.ctx.emit('agent/created', { agent }) }
      f.ctx.provide('sessionController' as never, { resolveAgent: async (id: unknown) => { expect(String(id)).toBe(BUILDER_ID); asked++; if (!loads) return { error: { message: 'its log cannot be read' } }; load(); return { agent } } } as never)
      f.agents.map.delete(BUILDER_ID)
      f.ctx.emit('agent/disposed', { agent })
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: String(proposed.id), contentHash: String(proposed.consentHash), decision: 'approve' })).status).toBe(200)
      await vi.waitFor(() => { expect(asked).toBe(1) })
      if (!loads) { expect(notices(f)).toEqual([]); load() }
      await vi.waitFor(() => { expect(notices(f)).toEqual([expect.objectContaining({ source: { kind: 'consent-notice', consentKind: 'blueprint', proposalId: String(proposed.id), decision: 'approve' } })]) })
    } finally { await f.dispose() }
  })

  it('each proposal tells only its own session: a decision on one blueprint sends one note and leaves the other pending', async () => {
    const f = await boot()
    try {
      const one = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('one'))
      const two = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('two'))
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: String(one.id), contentHash: String(one.consentHash), decision: 'approve' })).status).toBe(200)
      expect(notices(f)).toHaveLength(1)
      expect(notices(f)[0]!.source).toMatchObject({ proposalId: String(one.id) })
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: String(two.id) })).toMatchObject({ ok: false, code: 'not-confirmed' })
    } finally { await f.dispose() }
  })
})

describe('#967 S1: structured consent is on by default; an explicit false keeps the old gate', () => {
  it('reproduction: with the key left out, the consent face is enabled and apply waits for the owner\'s click, not for a reply', async () => {
    const f = await boot('omit')
    try {
      expect(await json(await f.asOwner('GET', CONSENT))).toMatchObject({ ok: true, enabled: true })
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('d'))
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      expect(String(proposed.consentHash)).toMatch(/^[a-f0-9]{64}$/)
      // The structured gate's own refusal, not the old timestamp gate's (not-the-owner / not-yet).
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: String(proposed.id) })).toMatchObject({ ok: false, code: 'not-confirmed' })
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: String(proposed.id), contentHash: String(proposed.consentHash), decision: 'approve' })).status).toBe(200)
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: String(proposed.id) })).toMatchObject({ ok: true })
    } finally { await f.dispose() }
  })
  it('with the key left out, all four tools require a matching owner decision', async () => {
    gh.mockClear()
    const f = await boot('omit')
    try {
      const team = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'consent acceptance', ops: [
        { op: 'team.create', params: { canvas: 'consent-acceptance', router: ROUTER_ID } },
        { op: 'member.add', params: { team: 'consent-acceptance', session: MEMBER_ID, profile: { role: 'dev', rules: [], repo: 'octo/demo' } } },
      ] })
      expect(team).toMatchObject({ ok: true })
      const decide = async (kind: string, proposalId: string, contentHash: string) =>
        f.asOwner('POST', CONSENT, { kind, proposalId, contentHash, decision: 'approve' })
      const requireClick = async (agent: TestAgent, tool: string, args: Record<string, unknown>) => {
        for (const [i, text] of ['不要做', '同意'].entries()) {
          agent.events.push({ type: 'user/message', time: Date.now() + 1000 + i, data: {
            id: 'fixture-owner-' + i, source: { kind: 'user' }, content: [{ type: 'text', text }],
          } })
          expect(await f.tool(tool, agent, args), tool + ': ' + text).toMatchObject({ ok: false, code: 'not-confirmed' })
        }
      }
      await requireClick(f.builder, 'superagent_blueprint_apply', { id: team.id })
      expect((await decide('blueprint', String(team.id), String(team.consentHash))).status).toBe(200)
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: team.id })).toMatchObject({ ok: true })

      const teams = await json(await f.asOwner('GET', '/__dsh_a2a/superagent/teams'))
      const teamId = teams.teams.find((row: { canvas?: string }) => row.canvas === 'consent-acceptance')?.id
      expect(teamId).toBeTruthy()
      const configured = await json(await f.asOwner('POST', '/__dsh_a2a/superagent', {
        action: 'settings', teamId, settings: { repos: { [MEMBER_ID]: 'octo/demo' } },
      }))
      expect(configured).toMatchObject({ ok: true })

      const entries = [
        { kind: 'issue', agent: f.builder, propose: 'superagent_issue_propose', apply: 'superagent_issue_file',
          input: { repo: 'octo/demo', title: 'fixture', body: 'fixture body' } },
        { kind: 'router-rules', agent: f.router, propose: 'superagent_rules_propose', apply: 'superagent_rules_apply',
          input: { scope: 'dispatch', text: 'fixture dispatch', reason: 'regression test' } },
        { kind: 'member-rules', agent: f.member, propose: 'a2a_member_rules_propose', apply: 'a2a_member_rules_apply',
          input: { role: 'QA', rules: [{ name: 'check', text: 'verify', enabled: true }], reason: 'regression test' } },
      ] as const
      for (const entry of entries) {
        const proposal = await f.tool(entry.propose, entry.agent, entry.input)
        expect(proposal, entry.propose).toMatchObject({ ok: true, consentHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
        const id = String(proposal.id ?? proposal.proposal_id)
        const args = entry.kind === 'issue' ? { id } : entry.kind === 'router-rules' ? { scope: 'dispatch' } : {}
        await requireClick(entry.agent, entry.apply, args)
        expect((await decide(entry.kind, id, '0'.repeat(64))).status).toBe(409)
        expect(await f.tool(entry.apply, entry.agent, args), entry.apply).toMatchObject({ ok: false, code: 'not-confirmed' })
        if (entry.kind === 'issue') expect(gh).not.toHaveBeenCalled()
        expect((await decide(entry.kind, id, String(proposal.consentHash))).status).toBe(200)
        expect(await f.tool(entry.apply, entry.agent, args), entry.apply).toMatchObject({ ok: true })
        const records = (await json(await f.asOwner('GET', CONSENT))).records
        expect(records).toContainEqual(expect.objectContaining({ kind: entry.kind, proposalId: id, status: 'executed' }))
      }
      expect(gh).toHaveBeenCalledTimes(1)
      expect(gh.mock.calls[0]?.[0]).toContain('repos/octo/demo/issues')
    } finally { await f.dispose() }
  })

  it('an explicit false keeps the old timestamp gate: the face reports disabled and refuses a decision, and apply asks for the owner\'s message', async () => {
    const f = await boot(false)
    try {
      expect(await json(await f.asOwner('GET', CONSENT))).toMatchObject({ ok: true, enabled: false })
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('o'))
      expect(proposed).toMatchObject({ ok: true })
      expect(proposed.consentHash).toBeUndefined()
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: String(proposed.id), contentHash: 'a'.repeat(64), decision: 'approve' })).status).toBe(409)
      const applied = await f.tool('superagent_blueprint_apply', f.builder, { id: String(proposed.id) })
      expect(applied.ok).toBe(false)
      expect(['not-the-owner', 'not-yet']).toContain(applied.code)
    } finally { await f.dispose() }
  })
  it('explicit false keeps the old time comparison: an owner message older than the blueprint is not-yet, a newer one lets it run', async () => {
    const f = await boot(false)
    try {
      const say = (id: string, time: number) => (f.builder as unknown as { events: unknown[] }).events.push({ type: 'user/message', time, data: { id, source: { kind: 'user' }, content: [{ type: 'text', text: '同意' }] } })
      say('owner-before', Date.now() - 60_000)
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, proposeOps('t'))
      expect(proposed).toMatchObject({ ok: true })
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: String(proposed.id) })).toMatchObject({ ok: false, code: 'not-yet' })
      say('owner-after', Date.now() + 60_000)
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: String(proposed.id) })).toMatchObject({ ok: true })
    } finally { await f.dispose() }
  })
  it('upgrade: a blueprint proposed under the old gate is refused until the owner confirms it in the UI, then runs', async () => {
    const before = await boot(false)
    let id = ''
    try {
      const proposed = await before.tool('superagent_blueprint_propose', before.builder, proposeOps('u'))
      expect(proposed).toMatchObject({ ok: true })
      id = String(proposed.id)
    } finally { await before.close() }
    const after = await boot('omit', before.home)
    try {
      expect(await json(await after.asOwner('GET', CONSENT))).toMatchObject({ enabled: true })
      const applied = await after.tool('superagent_blueprint_apply', after.builder, { id })
      // The old gate would have asked for an owner message; the structured gate wants the click, whatever is typed.
      expect(applied.code, JSON.stringify(applied)).toBe('not-confirmed')
      // The refused apply registered the blueprint for confirmation: the owner now sees it and can approve it.
      const listed = (await json(await after.asOwner('GET', CONSENT))).records as Array<{ proposalId: string; contentHash: string; status: string }>
      const record = listed.find(r => r.proposalId === id)
      expect(record, JSON.stringify(listed)).toMatchObject({ status: 'pending' })
      expect((await after.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: record!.contentHash, decision: 'approve' })).status).toBe(200)
      expect(await after.tool('superagent_blueprint_apply', after.builder, { id })).toMatchObject({ ok: true })
    } finally { await after.dispose() }
  })
  it('restart: a blueprint proposed under the default gate is still listed after a restart and runs once the owner confirms', async () => {
    const before = await boot('omit')
    let id = '', hash = ''
    try {
      const proposed = await before.tool('superagent_blueprint_propose', before.builder, proposeOps('rs'))
      id = String(proposed.id); hash = String(proposed.consentHash)
    } finally { await before.close() }
    const after = await boot('omit', before.home)
    try {
      const listed = (await json(await after.asOwner('GET', CONSENT))).records as Array<{ proposalId: string; status: string }>
      expect(listed.find(r => r.proposalId === id), JSON.stringify(listed)).toMatchObject({ status: 'pending' })
      expect(await after.tool('superagent_blueprint_apply', after.builder, { id })).toMatchObject({ ok: false, code: 'not-confirmed' })
      expect((await after.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: id, contentHash: hash, decision: 'approve' })).status).toBe(200)
      expect(await after.tool('superagent_blueprint_apply', after.builder, { id })).toMatchObject({ ok: true })
    } finally { await after.dispose() }
  })
})

describe('#967: a proposal that is over leaves nothing waiting for the owner', () => {
  type Fixture = Awaited<ReturnType<typeof boot>>
  const records = async (f: Fixture) => Object.fromEntries(((await json(await f.asOwner('GET', CONSENT))).records as Array<Record<string, any>>).map(r => [String(r.proposalId), r]))
  const onDisk = (f: Fixture) => readFileSync(join(f.home, 'a2a', 'superagent', 'consent.json'), 'utf8')
  const savedStatus = (f: Fixture, id: string) => (JSON.parse(onDisk(f)).records as Array<{ proposalId: string; status: string }>).find(r => r.proposalId === id)?.status
  const waiting = async (f: Fixture) => ((await json(await f.asOwner('GET', '/__dsh_a2a/state'))).ownerConsentWaiting.items as Array<{ proposalId: string }>).map(i => i.proposalId)
  const propose = async (f: Fixture, n: string) => { const out = await f.tool('superagent_blueprint_propose', f.builder, proposeOps(n)); expect(out, JSON.stringify(out)).toMatchObject({ ok: true }); return { id: String(out.id), hash: String(out.consentHash) } }

  it('a withdrawal closes the record at once; the status face drops it and the owner cannot approve it afterwards', async () => {
    const f = await boot()
    try {
      const gone = await propose(f, 'gone'), kept = await propose(f, 'kept'), late = await propose(f, 'late')
      expect(await waiting(f)).toEqual([gone.id, kept.id, late.id])
      expect(await f.tool('superagent_blueprint_withdraw', f.builder, { id: gone.id })).toMatchObject({ ok: true })
      // Saved as closed by the withdrawal itself, before anything is read.
      expect([savedStatus(f, gone.id), savedStatus(f, kept.id)]).toEqual(['cancelled', 'pending'])
      expect(await waiting(f)).toEqual([kept.id, late.id])
      const listed = await records(f)
      expect(listed[gone.id]).toMatchObject({ status: 'cancelled', outcomeNote: 'the blueprint is withdrawn' })
      expect(listed[kept.id]).toMatchObject({ status: 'pending' })
      // A click on a page drawn before the withdrawal.
      expect(await f.tool('superagent_blueprint_withdraw', f.builder, { id: late.id })).toMatchObject({ ok: true })
      const click = await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: late.id, contentHash: late.hash, decision: 'approve' })
      expect(click.status).toBe(409)
      expect(await json(click)).toMatchObject({ code: 'already-decided' })
      expect(notices(f)).toHaveLength(0)
    } finally { await f.dispose() }
  })

  it('a click on a proposal that ended some other way is refused, with no read in between', async () => {
    const f = await boot()
    try {
      const run = await propose(f, 'click')
      expect(await json(await f.asOwner('POST', '/__dsh_a2a/superagent/staffing', { action: 'agree', id: run.id }))).toMatchObject({ ok: true })
      const click = await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: run.id, contentHash: run.hash, decision: 'approve' })
      expect(click.status).toBe(409)
      expect(await json(click)).toMatchObject({ code: 'already-decided' })
      expect(notices(f)).toHaveLength(0)
    } finally { await f.dispose() }
  })

  it('a blueprint run through the owner route is closed on the owner page too', async () => {
    const f = await boot()
    try {
      const run = await propose(f, 'run')
      const agreed = await json(await f.asOwner('POST', '/__dsh_a2a/superagent/staffing', { action: 'agree', id: run.id }))
      expect(agreed, JSON.stringify(agreed)).toMatchObject({ ok: true, entry: { state: 'done' } })
      expect((await records(f))[run.id]).toMatchObject({ status: 'cancelled', outcomeNote: 'the blueprint is done' })
    } finally { await f.dispose() }
  })

  it('a replaced or overtaken rule proposal closes, a live one and a live issue draft stay, and a restart closes the draft', async () => {
    const f = await boot()
    let restarted: Fixture | undefined
    try {
      // A team with a member that works in a repository, so that the builder may draft an issue about it.
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'rules team', ops: [
        { op: 'team.create', params: { canvas: 'ops-rules', router: ROUTER_ID } },
        { op: 'member.add', params: { team: 'ops-rules', session: MEMBER_ID, profile: { role: 'dev', rules: [], repo: 'octo/demo' } } },
      ] })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const team = { id: String(proposed.id), hash: String(proposed.consentHash) }
      expect((await f.asOwner('POST', CONSENT, { kind: 'blueprint', proposalId: team.id, contentHash: team.hash, decision: 'approve' })).status).toBe(200)
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: team.id })).toMatchObject({ ok: true })
      const teamId = String(((await json(await f.asOwner('GET', '/__dsh_a2a/superagent/teams'))).teams as Array<{ id: string; canvas?: string }>).find(row => row.canvas === 'ops-rules')!.id)
      const router = f.router
      const dispatch = async (text: string) => { const out = await f.tool('superagent_rules_propose', router, { scope: 'dispatch', text, reason: 'r' }); expect(out, JSON.stringify(out)).toMatchObject({ ok: true }); return String(out.proposal_id) }
      const first = await dispatch('first text'), second = await dispatch('second text')
      const before = onDisk(f)
      expect(await waiting(f)).toEqual([second])
      // The status face only leaves the replaced one out: it writes nothing.
      expect(onDisk(f)).toBe(before)
      expect(savedStatus(f, first)).toBe('pending')
      expect((await records(f))[first]).toMatchObject({ status: 'cancelled', outcomeNote: 'the rule proposal was replaced or is gone' })

      const saved = await json(await f.asOwner('POST', '/__dsh_a2a/superagent', { action: 'settings', teamId, settings: { dispatch: 'written by the owner', repos: { [MEMBER_ID]: 'octo/demo' } } }))
      expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true })
      expect(await waiting(f)).toEqual([])
      expect((await records(f))[second]).toMatchObject({ status: 'cancelled', outcomeNote: 'the rules changed after the proposal' })

      const draft = await f.tool('superagent_issue_propose', f.builder, { repo: 'octo/demo', title: 't', body: 'b' })
      expect(draft, JSON.stringify(draft)).toMatchObject({ ok: true })
      const third = await dispatch('third text')
      expect(await waiting(f)).toEqual([String(draft.id), third])

      await f.close()
      restarted = await boot(true, f.home)
      // The rule proposal is on disk and stays; the issue draft lived in the stopped process.
      expect(await waiting(restarted)).toEqual([third])
      expect((await records(restarted))[String(draft.id)]).toMatchObject({ status: 'cancelled', outcomeNote: 'the issue draft is no longer open' })
    } finally { if (restarted === undefined) await f.dispose(); else await restarted.dispose() }
  })
})
