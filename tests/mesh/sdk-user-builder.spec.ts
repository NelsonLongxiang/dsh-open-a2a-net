// @vitest-environment node
/**
 * #903 S1 end to end: a scoped SDK client (no control key) reads a node's team builders and posts a request and an answer;
 * 'builder.read', 'builder.request', 'builder.review' and 'builder.withdraw' are separate actions, none implying another.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { acceptScopedUserDelegate, createUserClient } from '../../src/sdk/user.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { BUILDER_PRESET, MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { MockGuiConnection, tmpHome } from './harness.ts'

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
interface TestAgent extends Agent { received: Array<{ source?: Record<string, unknown> }>; events: unknown[] }
function makeAgent(id: string, name: string): TestAgent {
  const events: unknown[] = []
  const received: TestAgent['received'] = []
  const take = (message: Record<string, unknown>): void => { received.push(message as TestAgent['received'][number]); events.push({ type: 'user/message', time: Date.now(), data: message }) }
  return { id: SessionId(id), ctx: { sessionId: id }, status: 'idle', session: { id: SessionId(id), events, title: name }, events, received, followup: take, steer: take } as unknown as TestAgent
}

const CONTROL_KEY = 'sdk-builder-control-key'
const BUILDER_ID = 'session-b0000000bbbb0903'
const ROUTER_ID = 'session-a0000000aaaa0903'
const MEMBER_ID = 'session-c0000000cccc0903'

async function boot() {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  const auditPath = join(home, 'a2a', 'owner-delegates-audit.jsonl')
  let seq = 0
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, v: string) => writeFileSync(p, v),
    random: () => { const id = 'del-' + String(++seq); return { token: 'dshod_s1_' + 'k'.repeat(36) + '_' + String(seq), id } },
    now: () => new Date(),
  }
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockGuiConnection)
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  const builder = makeAgent(BUILDER_ID, 'Team Builder')
  const router = makeAgent(ROUTER_ID, 'Router')
  const member = makeAgent(MEMBER_ID, 'Member')
  for (const [a, p] of [[builder, BUILDER_PRESET], [router, ROUTER_PRESET], [member, MEMBER_PRESET]] as const) {
    agents.map.set(String(a.id), a)
    presets.presets.set((a as unknown as { ctx: unknown }).ctx, p)
  }
  apply(ctx, { apiKey: CONTROL_KEY, session: 'sdk-builder-host', team: 'dsh', routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true, cardTtlMs: 172_800_000, agentName: 'sdk-builder-host', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: home, superagent: true } as unknown as Config)
  for (const a of [builder, router, member]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const baseUrl = 'http://127.0.0.1:' + String((ctx as unknown as { webServer: { port: number } }).webServer.port)
  for (const id of [BUILDER_ID, ROUTER_ID, MEMBER_ID]) {
    await fetch(baseUrl + '/__dsh_a2a/join', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' }, body: JSON.stringify({ id }) })
  }
  const scoped = (name: string, scope: readonly OwnerAction[]) => {
    const issued = issueOwnerDelegate(storePath, name, 7, io, scope)
    const accepted = acceptScopedUserDelegate(scope, { ok: true, delegate: issued.record, token: issued.token })
    if (!accepted.ok) throw new Error(accepted.code)
    return { token: issued.token, client: createUserClient({ baseUrl, delegate: accepted.delegate }) }
  }
  const legacy = issueOwnerDelegate(storePath, 'legacy', 7, io)
  const raw = (method: string, token: string, body?: unknown, query = '', withKey = false) => fetch(baseUrl + '/__dsh_a2a/superagent/builder' + query, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-dsh-owner-delegate': token, ...(withKey ? { 'x-api-key': CONTROL_KEY } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const tool = (name: string, args: Record<string, unknown>) =>
    ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent: builder } as never) as Promise<Record<string, unknown>>
  return {
    baseUrl, builder, scoped, tool, legacyToken: legacy.token, raw,
    audit: () => { try { return readFileSync(auditPath, 'utf8') } catch { return '' } },
    dispose: async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) },
  }
}

describe('#903 S1: scoped SDK builder methods against a real node', () => {
  it('reads and requests with only a scoped delegate; every action stays separate; read and request open no review or withdrawal', async () => {
    const f = await boot()
    try {
      const both = f.scoped('Both', ['builder.read', 'builder.request'])
      const readOnly = f.scoped('Reader', ['builder.read'])
      const requestOnly = f.scoped('Requester', ['builder.request'])

      expect(await both.client.builder.builders()).toMatchObject({ ok: true, builders: [expect.objectContaining({ session: BUILDER_ID })] })
      expect(await both.client.builder.inventory()).toMatchObject({ ok: true, teams: expect.any(Array) })
      const made = await both.client.builder.request({ builder: BUILDER_ID, scene: 'qa-team', text: 'Draft a QA team blueprint', plan: 'plan-q4' })
      expect(made).toMatchObject({ ok: true, builder: BUILDER_ID, scene: 'qa-team', plan: 'plan-q4', delivered: true })
      if (!made.ok) throw new Error(made.code)
      expect(f.builder.received).toHaveLength(1)
      expect(f.builder.received[0]!.source).toMatchObject({ kind: 'owner-delegate', delegateName: 'Both', requestId: made.id, turn: 'request' })
      expect(await both.client.builder.thread(made.id)).toMatchObject({ ok: true, thread: expect.objectContaining({ id: made.id }) })
      expect(await both.client.builder.answer({ id: made.id, text: 'Use owner/qa-repo' })).toMatchObject({ ok: true, delivered: true })
      expect(f.builder.received).toHaveLength(2)
      expect(f.builder.received[1]!.source).toMatchObject({ turn: 'answer', requestId: made.id })

      // The client refuses what its delegate does not carry, before any request; the node refuses the same on its own.
      expect(await readOnly.client.builder.request({ builder: BUILDER_ID, scene: 's', text: 't' })).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      expect(await requestOnly.client.builder.inventory()).toMatchObject({ ok: false, status: 403, code: 'owner-delegate-scope' })
      const nodeRead = await f.raw('POST', readOnly.token, { action: 'request', builder: BUILDER_ID, scene: 's', text: 't' })
      expect(nodeRead.status).toBe(403)
      expect(((await nodeRead.json()) as { code: string }).code).toBe('owner-delegate-scope')
      const nodeReq = await f.raw('GET', requestOnly.token, undefined, '?view=inventory')
      expect(nodeReq.status).toBe(403)
      expect(f.builder.received).toHaveLength(2)

      // Read and request carry no review or withdrawal: the node refuses on the body's action; nothing is recorded.
      for (const action of ['review', 'withdraw']) {
        const out = await f.raw('POST', both.token, { action, blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'pass', notes: 'n', reason: 'r' })
        expect(out.status, action).toBe(403)
        expect(((await out.json()) as { code: string }).code, action).toBe('owner-delegate-scope')
      }

      // An unscoped legacy delegate keeps what it had: the node answers on the merits, not with a scope refusal.
      expect((await f.raw('GET', f.legacyToken, undefined, '?view=builders', true)).status).toBe(200)
      const legacyReview = await f.raw('POST', f.legacyToken, { action: 'review', blueprint: 'bp-1', sha256: 'a'.repeat(64), verdict: 'pass' }, '', true)
      expect(((await legacyReview.json()) as { code?: string }).code).not.toBe('owner-delegate-scope')

      // Each accepted call left an audit line with its action.
      const audit = f.audit()
      expect(audit).toContain('builder.read')
      expect(audit).toContain('builder.request')
      expect(audit).toContain('builder.answer')
    } finally { await f.dispose() }
  })

  it('#903 (903-1a): a scoped delegate reviews and withdraws only with that exact action, checked on the real node', async () => {
    const f = await boot()
    try {
      const requester = f.scoped('Requester', ['builder.read', 'builder.request'])
      const reviewer = f.scoped('Reviewer', ['builder.review'])
      const reader = f.scoped('Reader', ['builder.read'])
      const made = await requester.client.builder.request({ builder: BUILDER_ID, scene: 'qa-team', text: 'Draft a QA team', plan: 'plan-903' })
      if (!made.ok) throw new Error(made.code)
      const proposed = await f.tool('superagent_blueprint_propose', { summary: 'qa team', ops: [{ op: 'team.create', params: { canvas: 'ops-scope903', router: ROUTER_ID } }] })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const id = String(proposed.id)
      f.builder.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: 'Drafted ' + id + '; waiting for review.' }] } } })
      // The builder's reply binds the blueprint to the request thread once the thread is read.
      expect(await requester.client.builder.thread(made.id)).toMatchObject({ ok: true })
      const seen = await requester.client.builder.blueprint(id)
      if (!seen.ok) throw new Error(seen.code)
      const sha256 = String(seen.blueprint.sha256)
      const body = async (res: Response) => ({ status: res.status, ...(await res.json()) as Record<string, unknown> })
      const state = async () => { const view = await requester.client.builder.blueprint(id); return view.ok ? { state: view.blueprint.state, review: view.blueprint.review ?? null } : view }
      const untouched = { state: 'awaiting', review: null }

      // The node refuses each write the scope does not name, whatever else the delegate holds.
      for (const [token, action] of [[requester.token, 'review'], [requester.token, 'withdraw'], [reviewer.token, 'withdraw'], [reviewer.token, 'request'], [reviewer.token, 'answer'], [reader.token, 'review'], [reader.token, 'withdraw']] as const) {
        const out = await body(await f.raw('POST', token, { action, blueprint: id, sha256, verdict: 'pass', id: made.id, text: 't', builder: BUILDER_ID, scene: 's' }))
        expect(out, action).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
      }
      // An action the face does not serve is a 400 for a delegate at the door, and a scope refusal for one that holds no builder write.
      expect(await body(await f.raw('POST', reviewer.token, { action: 'approve', blueprint: id }))).toMatchObject({ status: 400, code: 'action' })
      expect(await body(await f.raw('POST', reader.token, { action: 'approve', blueprint: id }))).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
      expect(await state()).toEqual(untouched)
      expect(f.builder.received).toHaveLength(1)

      expect(await reviewer.client.builder.review({ blueprint: id, sha256, verdict: 'changes', notes: 'narrow it' })).toMatchObject({ ok: true, review: expect.objectContaining({ verdict: 'changes' }), blueprint: { id, state: 'awaiting', sha256 } })
      expect(await state()).toMatchObject({ state: 'awaiting', review: expect.objectContaining({ verdict: 'changes' }) })

      // Withdrawal also keeps its own rule: only the delegate whose request produced the blueprint.
      const stranger = f.scoped('Stranger', ['builder.withdraw'])
      expect(await stranger.client.builder.withdraw({ blueprint: id })).toMatchObject({ ok: false, status: 403, code: 'not-requester' })
      expect(await state()).toMatchObject({ state: 'awaiting' })

      expect(f.audit()).toContain('"action":"builder.review"')
      expect(f.audit()).not.toContain('"action":"builder.withdraw"')
    } finally { await f.dispose() }
  })

  it('#903 (903-1a): the delegate that asked withdraws its own blueprint with builder.withdraw', async () => {
    const f = await boot()
    try {
      const owner = f.scoped('Owner', ['builder.read', 'builder.request', 'builder.withdraw'])
      const made = await owner.client.builder.request({ builder: BUILDER_ID, scene: 'qa-team', text: 'Draft a QA team' })
      if (!made.ok) throw new Error(made.code)
      const proposed = await f.tool('superagent_blueprint_propose', { summary: 'qa team', ops: [{ op: 'team.create', params: { canvas: 'ops-withdraw903', router: ROUTER_ID } }] })
      const id = String(proposed.id)
      f.builder.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: 'Drafted ' + id + '; waiting for review.' }] } } })
      expect(await owner.client.builder.thread(made.id)).toMatchObject({ ok: true })
      expect(await owner.client.builder.withdraw({ blueprint: id, reason: 'not needed' })).toMatchObject({ ok: true, id, state: 'withdrawn', reason: 'not needed' })
      expect(await owner.client.builder.blueprint(id)).toMatchObject({ ok: true, blueprint: expect.objectContaining({ state: 'withdrawn' }) })
      expect(f.audit()).toContain('"action":"builder.withdraw"')
    } finally { await f.dispose() }
  })
})
