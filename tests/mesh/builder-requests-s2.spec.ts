// @vitest-environment node
/**
 * #903 S2 end-to-end mesh & CLI test:
 * - POST /__dsh_a2a/superagent/builder { action: 'request' | 'answer' } delivers host-marked `owner-delegate` messages
 *   into a live `superagent-builder` session and audits each call;
 * - TB4 acceptance invariant: a delegate request lets the builder draft a blueprint (`superagent_blueprint_propose`),
 *   but `superagent_blueprint_apply` is REFUSED (`not-the-owner`) even if the owner typed earlier in the session;
 * - GET /__dsh_a2a/superagent/builder?view=thread&id=<id> returns messages, builder replies, and drafted blueprints;
 * - CLI `a2a-net user builder request|thread|answer --json` works end-to-end against the booted node.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const execFileAsync = promisify(execFile)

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
import { BUILDER_PRESET, MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { MockGuiConnection, cliEnv, mockGuiLogin, tmpHome } from './harness.ts'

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

/** The session-title service the host reads a session's title and who pinned it from (#1040 review). */
class MockTitles extends Service {
  entries = new Map<string, { title: string; source: { kind: string } }>()
  constructor(ctx: Context) { super(ctx, 'sessionTitle') }
  get(session: { id: unknown }): { title: string; source: { kind: string } } | undefined { return this.entries.get(String(session.id)) }
}

interface TestAgent extends Agent {
  received: Array<{ id?: string; source?: Record<string, unknown>; content?: Array<{ type?: string; text?: string }> }>
  events: unknown[]
}

function makeAgent(id: string, name: string): TestAgent {
  const events: unknown[] = []
  const received: TestAgent['received'] = []
  return {
    id: SessionId(id),
    ctx: { sessionId: id },
    status: 'idle',
    session: { id: SessionId(id), events, title: name },
    events,
    received,
    followup(message: Record<string, unknown>): void {
      received.push(message as TestAgent['received'][number])
      events.push({ type: 'user/message', time: Date.now(), data: message })
    },
    steer(message: Record<string, unknown>): void {
      received.push(message as TestAgent['received'][number])
      events.push({ type: 'user/message', time: Date.now(), data: message })
    },
  } as unknown as TestAgent
}

const CONTROL_KEY = 'builder-s2-control-key'
const BUILDER_ID = 'session-b0000000bbbb0001'
const ROUTER_ID = 'session-a0000000aaaa0001'
const MEMBER_ID = 'session-c0000000cccc0001'
const CLI_PATH = resolve(process.cwd(), 'cli/a2a.mjs')

async function bootBuilderFixture(prepare: (home: string) => void = () => {}) {
  const home = tmpHome()
  const cliHome = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  prepare(home)
  const storePath = join(home, 'a2a', 'owner-delegates.json')
  const auditPath = join(home, 'a2a', 'owner-delegates-audit.jsonl')
  let seq = 0
  const io = {
    read: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return undefined } },
    write: (p: string, v: string) => writeFileSync(p, v),
    random: () => { const id = `del-${++seq}`; return { token: `dshod_s2_${'k'.repeat(36)}_${seq}`, id } },
    now: () => new Date(),
  }
  const issued = issueOwnerDelegate(storePath, 'Orchestrator', 7, io)
  // A second delegate whose scope is exactly the generic decision route (#903 P0 card: even that must not decide a blueprint card).
  const decider = issueOwnerDelegate(storePath, 'Decider', 7, io, ['decision.decide'])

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
  const titles = ctx.get('sessionTitle') as unknown as MockTitles

  const builder = makeAgent(BUILDER_ID, 'Team Builder')
  const router = makeAgent(ROUTER_ID, 'Router One')
  const member = makeAgent(MEMBER_ID, 'Member One')
  for (const [a, p] of [[builder, BUILDER_PRESET], [router, ROUTER_PRESET], [member, MEMBER_PRESET]] as const) {
    agents.map.set(String(a.id), a)
    presets.presets.set((a as unknown as { ctx: unknown }).ctx, p)
  }

  apply(ctx, {
    apiKey: CONTROL_KEY,
    session: 'builder-s2-host',
    team: 'dsh',
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: 'builder-s2-host',
    peers: [],
    delegates: [],
    sessionNodes: true,
    dshHome: home,
    superagent: true,
    // #967 S1: this case pins the old timestamp gate's TB4 boundary, so it opts out of the new default explicitly.
    superagentStructuredConsent: false,
  } as unknown as Config)

  for (const a of [builder, router, member]) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const baseUrl = `http://127.0.0.1:${port}`

  // Join sessions so member/router exist on the host for drafting blueprints
  for (const id of [BUILDER_ID, ROUTER_ID, MEMBER_ID]) {
    await fetch(`${baseUrl}/__dsh_a2a/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' },
      body: JSON.stringify({ id }),
    })
  }

  // Save owner delegate in CLI home for CLI e2e checks
  writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({
    homes: { [baseUrl]: { token: issued.token, id: issued.record.id, name: issued.record.name, key: CONTROL_KEY } },
  }))

  const api = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        'x-api-key': CONTROL_KEY,
        'x-dsh-owner-delegate': issued.token,
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  // The browser owner: the control key and the browser login, and no delegate token.
  const asOwner = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, ...mockGuiLogin() }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const asDecider = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', Connection: 'close', 'x-api-key': CONTROL_KEY, 'x-dsh-owner-delegate': decider.token }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })

  const tool = (name: string, agent: Agent, args: Record<string, unknown>) =>
    ctx.tools.get(name)!.execute(args, { signal: new AbortController().signal, agent } as never) as Promise<Record<string, any>>

  const runCli = async (args: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, ...args, '--home', baseUrl, '--json'], {
      env: { ...cliEnv(cliHome), A2A_KEY: CONTROL_KEY },
      encoding: 'utf8',
      timeout: 15_000,
    })
    return JSON.parse(stdout) as Record<string, any>
  }

  return {
    baseUrl,
    cliHome,
    builder,
    member,
    titles,
    // A loaded session that has not joined (#1040 review: the host's current state behind the diff).
    addAgent: (id: string, name: string) => { const agent = makeAgent(id, name); agents.map.set(id, agent); ctx.emit('agent/created', { agent: agent as unknown as Agent }); return agent },
    api,
    asOwner,
    asDecider,
    tool,
    runCli,
    auditText: () => { try { return readFileSync(auditPath, 'utf8') } catch { return '' } },
    dispose: async () => {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
      rmSync(cliHome, { recursive: true, force: true })
    },
  }
}

describe('#968 I2 (#1040 review): the host feeds its current state to the builder\'s diff and the owner\'s blueprint page', () => {
  it('the same blueprint reads \u73b0\u5728 lines from the host\'s real joined and loaded sessions, in the tool and on the page', async () => {
    const f = await bootBuilderFixture()
    try {
      const FREE = 'session-f0000000ffff0001'
      f.addAgent(FREE, 'Loaded but not joined')
      f.titles.entries.set(FREE, { title: '旧标题', source: { kind: 'user' } })
      for (const body of [{ action: 'create', name: 'plain-s2' }, { action: 'add-member', name: 'plain-s2', id: MEMBER_ID }]) {
        const made = await f.api('POST', '/__dsh_a2a/canvas', body)
        expect(made.status, await made.clone().text()).toBe(200)
        expect(((await made.json()) as { ok?: boolean }).ok, JSON.stringify(body)).not.toBe(false)
      }
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, {
        summary: 'join a loaded session',
        ops: [
          { op: 'session.join', params: { session: FREE } }, { op: 'session.join', params: { session: MEMBER_ID } },
          { op: 'session.title.set', params: { session: FREE, title: '新标题' } },
          { op: 'canvas.member.remove', params: { canvas: 'plain-s2', member: MEMBER_ID } },
        ],
      })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const toolDiff = String(proposed.diff)
      // Only a diff given the host's state has these lines; without it each op is its head alone.
      expect(toolDiff).toContain('\u73b0\u5728\uff1a\u672a\u5165\u7f51')
      expect(toolDiff).toContain('\u73b0\u5728\uff1a\u5df2\u5165\u7f51')
      expect(toolDiff).toContain('现在：「旧标题」（已固定）')
      expect(toolDiff).toContain(`现在：${MEMBER_ID}\n   改为：（无）`)
      const page = await f.api('GET', `/__dsh_a2a/superagent/builder?view=blueprint&id=${String(proposed.id)}`)
      expect(page.status).toBe(200)
      const pageDiff = ((await page.json()) as { blueprint: { diff: string[] } }).blueprint.diff.join('\n')
      expect(pageDiff).toContain('\u73b0\u5728\uff1a\u672a\u5165\u7f51')
      expect(pageDiff).toContain('\u73b0\u5728\uff1a\u5df2\u5165\u7f51')
      expect(pageDiff).toContain('现在：「旧标题」（已固定）')
      expect(pageDiff).toContain(`现在：${MEMBER_ID}\n   改为：（无）`)
    } finally {
      await f.dispose()
    }
  })
})

describe('#903 S2: user-scope builder request, thread, answer, and TB4 consent boundary', () => {
  it('delivers owner-delegate requests for drafting, refuses _apply under TB4 even after an earlier owner message, and serves thread + CLI', async () => {
    const f = await bootBuilderFixture()
    try {
      // Simulate an earlier genuine owner message in the builder session BEFORE the delegate request.
      f.builder.events.push({
        type: 'user/message',
        time: Date.now() - 5_000,
        data: { id: 'owner-earlier', source: { kind: 'user' }, content: [{ type: 'text', text: '同意' }] },
      })

      // 1) Non-builder target is refused (409 not-builder)
      const wrongTarget = await f.api('POST', '/__dsh_a2a/superagent/builder', {
        action: 'request', builder: MEMBER_ID, scene: 'create-ops', text: 'Create team',
      })
      expect(wrongTarget.status).toBe(409)
      expect(await wrongTarget.json()).toMatchObject({ ok: false, code: 'not-builder' })

      // 2) Send delegate request via CLI (`a2a-net user builder request`)
      const reqOut = await f.runCli(['user', 'builder', 'request', '--builder', BUILDER_ID, '--scene', 'new-ops-team', '--plan', 'plan-42', 'Draft a new ops team'])
      expect(reqOut).toMatchObject({ ok: true, builder: BUILDER_ID, scene: 'new-ops-team', plan: 'plan-42', delivered: true })
      const threadId = String(reqOut.id)
      expect(threadId).toMatch(/^br-[0-9a-f]{8}$/)

      // Verify host-set owner-delegate source and audit entry
      expect(f.builder.received).toHaveLength(1)
      expect(f.builder.received[0]!.source).toMatchObject({
        kind: 'owner-delegate', delegateName: 'Orchestrator', requestId: threadId, scene: 'new-ops-team', plan: 'plan-42', turn: 'request',
      })
      expect(f.auditText()).toContain('"action":"builder.request"')

      // 3) Builder proposes a valid blueprint -> succeeds
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, {
        summary: 'Create ops team from delegate request',
        ops: [{ op: 'team.create', params: { canvas: 'ops-s2', router: ROUTER_ID } }],
      })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const bpId = String(proposed.id)
      f.builder.events.push({
        type: 'assistant/message',
        time: Date.now(),
        data: { message: { content: [{ type: 'text', text: `Drafted ${bpId}; waiting for review and owner approval.` }] } },
      })

      // 4) CRITICAL TB4 ACCEPTANCE: delegate request NEVER counts as owner consent -> _apply MUST refuse!
      const appliedAfterRequest = await f.tool('superagent_blueprint_apply', f.builder, { id: bpId })
      expect(appliedAfterRequest).toMatchObject({ ok: false, code: 'not-the-owner' })

      // 5) Follow-up answer via CLI (`a2a-net user builder answer`) -> delivered with owner-delegate source, _apply STILL refused!
      const ansOut = await f.runCli(['user', 'builder', 'answer', threadId, '同意执行，请立即应用'])
      expect(ansOut).toMatchObject({ ok: true, id: threadId, builder: BUILDER_ID, delivered: true })
      expect(f.builder.received).toHaveLength(2)
      expect(f.builder.received[1]!.source).toMatchObject({ kind: 'owner-delegate', requestId: threadId, turn: 'answer' })
      expect(f.auditText()).toContain('"action":"builder.answer"')

      const appliedAfterAnswer = await f.tool('superagent_blueprint_apply', f.builder, { id: bpId })
      expect(appliedAfterAnswer).toMatchObject({ ok: false, code: 'not-the-owner' })

      // 6) Read thread synchronously via CLI (`a2a-net user builder thread`)
      const thOut = await f.runCli(['user', 'builder', 'thread', threadId])
      expect(thOut.ok).toBe(true)
      expect(thOut.thread).toMatchObject({ id: threadId, builder: BUILDER_ID, scene: 'new-ops-team', plan: 'plan-42', status: 'idle' })
      expect(thOut.thread.messages).toHaveLength(2)
      expect(thOut.thread.replies).toHaveLength(1)
      expect(thOut.thread.replies[0].text).toContain(bpId)
      expect(thOut.thread.blueprints.map((b: { id: string }) => b.id)).toContain(bpId)
    } finally {
      await f.dispose()
    }
  })

  it('hands nothing to a builder whose reset stands halfway, and says so before anything counts as accepted', async () => {
    const f = await bootBuilderFixture(home => { writeFileSync(join(home, 'a2a', 'session-resets.json'), JSON.stringify({ [BUILDER_ID]: { operation: 'o1', at: 1, step: 'failed', shut: true } })) })
    try {
      const res = await f.api('POST', '/__dsh_a2a/superagent/builder', { action: 'request', builder: BUILDER_ID, scene: 'new-ops-team', text: 'Draft a new ops team' })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ ok: false, code: 'not-live' })
      expect(f.builder.received).toEqual([])
      expect(f.auditText()).not.toContain('builder.request')
      // It is loaded, and kept from what is said to it as one that sleeps is: still one builder.
      const { builders } = await (await f.api('GET', '/__dsh_a2a/superagent/builder?view=builders')).json() as { builders: Array<{ session: string }> }
      expect(builders.map(({ session }) => session)).toEqual([BUILDER_ID])
    } finally {
      await f.dispose()
    }
  })

  it('#903 plan: `user builder plan` rolls up the blueprints of one plan from the node, read-only, and names nothing of the ops or the diff', async () => {
    const f = await bootBuilderFixture()
    try {
      const reqOut = await f.runCli(['user', 'builder', 'request', '--builder', BUILDER_ID, '--scene', 'new-ops-team', '--plan', 'plan-77', 'Draft a new ops team'])
      expect(reqOut).toMatchObject({ ok: true, plan: 'plan-77' })
      const proposed = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'Create ops team for plan 77', ops: [{ op: 'team.create', params: { canvas: 'ops-plan77', router: ROUTER_ID } }] })
      expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
      const bpId = String(proposed.id)
      f.builder.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: `Drafted ${bpId}; waiting for review.` }] } } })
      const before = JSON.stringify(await (await f.api('GET', '/__dsh_a2a/superagent/builder?view=blueprint&id=' + bpId)).json())

      const planOut = await f.runCli(['user', 'builder', 'plan', 'plan-77'])
      expect(planOut).toMatchObject({ ok: true, plan: 'plan-77', summary: { nodes: 1, answered: 1, failed: 0, blueprints: 1, byState: { awaiting: 1 } } })
      expect(planOut.nodes[0].blueprints).toEqual([expect.objectContaining({ id: bpId, state: 'awaiting', thread: reqOut.id, review: null, valid: true })])
      expect(JSON.stringify(planOut)).not.toContain('ops-plan77')
      expect(JSON.stringify(planOut)).not.toContain('team.create')

      const other = await f.runCli(['user', 'builder', 'plan', 'plan-none'])
      expect(other).toMatchObject({ ok: true, plan: 'plan-none', summary: { blueprints: 0 } })
      expect(other.nodes[0].blueprints).toEqual([])
      // A node that cannot answer is a row of its own, and the exit code says the roll-up is incomplete.
      const saved = JSON.parse(readFileSync(join(f.cliHome, 'owner-delegates.json'), 'utf8')) as { homes: Record<string, unknown> }
      writeFileSync(join(f.cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { ...saved.homes, 'http://127.0.0.1:1': { token: 'dshod_unreachable', id: 'x', name: 'x', key: 'k' } } }))
      const failing = await f.runCli(['user', 'builder', 'plan', 'plan-77', '--all']).then(() => undefined, (error: { code?: number; stdout?: string }) => error)
      expect(failing?.code).toBe(1)
      const partial = JSON.parse(String(failing?.stdout)) as { ok: boolean; summary: Record<string, number>; nodes: Array<{ home: string; ok: boolean; code?: string; blueprints?: unknown[] }> }
      expect(partial).toMatchObject({ ok: false, summary: { nodes: 2, answered: 1, failed: 1, blueprints: 1 } })
      expect(partial.nodes.find(n => n.home === 'http://127.0.0.1:1')).toMatchObject({ ok: false, code: 'unreachable' })
      expect(partial.nodes.find(n => n.ok)?.blueprints).toHaveLength(1)
      // Reading a plan changes nothing on the node.
      expect(JSON.stringify(await (await f.api('GET', '/__dsh_a2a/superagent/builder?view=blueprint&id=' + bpId)).json())).toBe(before)
      expect(f.builder.received).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('#903 plan: with GET ?view=plan&id=<plan>, a node holding more than 20 blueprints returns a complete roll-up including the oldest entry', async () => {
    const f = await bootBuilderFixture()
    try {
      const reqOut = await f.runCli(['user', 'builder', 'request', '--builder', BUILDER_ID, '--scene', 'many', '--plan', 'plan-many', 'Draft many blueprints'])
      const first = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'the one of this plan', ops: [{ op: 'team.create', params: { canvas: 'ops-many-0', router: ROUTER_ID } }] })
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true })
      f.builder.events.push({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: `Drafted ${String(first.id)}.` }] } } })
      for (let i = 1; i <= 21; i += 1) {
        const more = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'filler ' + String(i), ops: [{ op: 'team.create', params: { canvas: 'ops-many-' + String(i), router: ROUTER_ID } }] })
        expect(more, JSON.stringify(more)).toMatchObject({ ok: true })
      }
      // 22 blueprints on the node; inventory still caps at 20, while GET ?view=plan returns all matching entries without truncation.
      const report = await f.runCli(['user', 'builder', 'plan', 'plan-many']) as { ok: boolean; summary: Record<string, number>; nodes: Array<{ ok: boolean; source: string; held: number | null; scanned: number; truncated: boolean; blueprints: Array<{ id: string }> }> }
      expect(report).toMatchObject({ ok: true, summary: { answered: 1, failed: 0, blueprints: 22 } })
      expect(report.nodes[0]).toMatchObject({ ok: true, source: 'plan-view', held: 22, scanned: 22, truncated: false })
      expect(report.nodes[0]!.blueprints.some(b => b.id === first.id)).toBe(true)
      expect(String(reqOut.id)).toMatch(/^br-/)
    } finally {
      await f.dispose()
    }
  })
})

describe('#903 P0 card: a delegate\'s request, a pass review, then the browser owner alone', () => {
  const BUILDER_ROUTE = '/__dsh_a2a/superagent/builder'
  const DECISIONS = '/__dsh_a2a/superagent/decisions'
  const json = async (res: Response) => (await res.json()) as Record<string, any>

  async function draft(f: Awaited<ReturnType<typeof bootBuilderFixture>>, asBrowserOwner = false) {
    const request = asBrowserOwner ? f.asOwner : f.api
    const made = await json(await request('POST', BUILDER_ROUTE, { action: 'request', builder: BUILDER_ID, scene: 'p0', text: 'Create an ops team' }))
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true })
    const proposed = await f.tool('superagent_blueprint_propose', f.builder, { summary: 'p0 ops team', ops: [{ op: 'team.create', params: { canvas: 'ops-p0', router: ROUTER_ID } }] })
    expect(proposed, JSON.stringify(proposed)).toMatchObject({ ok: true })
    const id = String(proposed.id)
    const view = await json(await f.api('GET', `${BUILDER_ROUTE}?view=blueprint&id=${id}`))
    return { id, sha: String(view.blueprint.sha256) }
  }
  const review = (f: Awaited<ReturnType<typeof bootBuilderFixture>>, id: string, sha: string, verdict: string) => f.api('POST', BUILDER_ROUTE, { action: 'review', blueprint: id, sha256: sha, verdict, notes: 'checked' }).then(json)

  it('no card for a review that is not a pass, and none for a request the browser owner made themselves; a pass raises one card', async () => {
    const f = await bootBuilderFixture()
    try {
      const mine = await draft(f)
      const changes = await review(f, mine.id, mine.sha, 'changes')
      expect(changes, JSON.stringify(changes)).toMatchObject({ ok: true })
      expect(changes.p0Card).toBeUndefined()
      const pass = await review(f, mine.id, mine.sha, 'pass')
      expect(pass.p0Card, JSON.stringify(pass)).toMatchObject({ ok: true })
      const again = await review(f, mine.id, mine.sha, 'pass')
      expect(again.p0Card).toMatchObject({ ok: true })
      const cards = ((await json(await f.asOwner('GET', DECISIONS))).decisions as Array<Record<string, any>>).filter(c => c.source === 'blueprint')
      // The second pass is a newer review of the same blueprint: its card replaces the first on the owner's desk (#903 gap 2), so one stands.
      expect(again.p0Card.superseded).toBe(pass.p0Card.card)
      expect(again.p0Card.card).not.toBe(pass.p0Card.card)
      expect(cards.map(c => c.id)).toEqual([again.p0Card.card])
      expect(cards.find(c => c.id === again.p0Card.card)).toMatchObject({ level: 'P0', by: mine.id, options: ['批准执行', '不执行'], recommended: '' })
      // What the owner reads: the blueprint, who asked, the difference as the host sees it, the review and what voids the card.
      const text = String(cards.find(c => c.id === again.p0Card.card)?.reason)
      for (const part of [mine.id, mine.sha.slice(0, 12), 'Orchestrator', 'ops-p0', 'checked', '72 小时', '只执行一次']) expect(text, part).toContain(part)
    } finally { await f.dispose() }
  })

  it('a blueprint the browser owner asked for themselves gets no card: nobody tells the requester from the approver', async () => {
    const f = await bootBuilderFixture()
    try {
      const own = await draft(f, true)
      const pass = await review(f, own.id, own.sha, 'pass')
      expect(pass.p0Card, JSON.stringify(pass)).toMatchObject({ ok: false, code: 'no-delegate-request' })
      const cards = ((await json(await f.asOwner('GET', DECISIONS))).decisions as Array<Record<string, any>>).filter(c => c.source === 'blueprint')
      expect(cards).toEqual([])
    } finally { await f.dispose() }
  })

  it('no delegate decides the card, whatever its scope; the browser owner approves once, the blueprint is carried out once, and a replay changes nothing', async () => {
    const f = await bootBuilderFixture()
    try {
      const bp = await draft(f)
      const pass = await review(f, bp.id, bp.sha, 'pass')
      const card = String(pass.p0Card.card)
      const choose = { id: card, how: 'choose', option: '批准执行' }
      for (const [who, res] of [['the unscoped delegate', await f.api('POST', DECISIONS, choose)], ['the delegate scoped to decision.decide', await f.asDecider('POST', DECISIONS, choose)]] as const) {
        expect(res.status, who).toBeGreaterThanOrEqual(401)
        expect(await json(res), who).toMatchObject({ ok: false })
      }
      let seen = await json(await f.api('GET', `${BUILDER_ROUTE}?view=blueprint&id=${bp.id}`))
      expect(seen.blueprint.state).toBe('awaiting')
      expect(seen.p0Card).toMatchObject({ card, state: 'open' })
      // The browser owner: a one-click approval is not enough for a P0 card; the choice is.
      expect(await json(await f.asOwner('POST', DECISIONS, { id: card, how: 'approve' }))).toMatchObject({ ok: false, code: 'needs-choice' })
      expect(await json(await f.asOwner('POST', DECISIONS, choose))).toMatchObject({ ok: true, approved: true, claimed: true })
      await vi.waitFor(async () => {
        seen = await json(await f.api('GET', `${BUILDER_ROUTE}?view=blueprint&id=${bp.id}`))
        expect(seen.p0Card.state).not.toBe('claimed')
      }, { timeout: 8_000 })
      expect(seen.p0Card.state, JSON.stringify(seen)).toBe('done')
      expect(seen.blueprint.state).not.toBe('awaiting')
      const replay = await json(await f.asOwner('POST', DECISIONS, choose))
      expect(replay).toMatchObject({ ok: false })
      expect((await json(await f.api('GET', `${BUILDER_ROUTE}?view=blueprint&id=${bp.id}`))).p0Card.state).toBe('done')
      // And the builder's own typed-consent path is not a way round it: the blueprint is not awaiting any more.
      expect(await f.tool('superagent_blueprint_apply', f.builder, { id: bp.id })).toMatchObject({ ok: false })
    } finally { await f.dispose() }
  })

  it('the browser owner can decline: nothing runs and the same review does not raise the card again', async () => {
    const f = await bootBuilderFixture()
    try {
      const bp = await draft(f)
      const pass = await review(f, bp.id, bp.sha, 'pass')
      expect(await json(await f.asOwner('POST', DECISIONS, { id: pass.p0Card.card, how: 'choose', option: '不执行' }))).toMatchObject({ ok: true, approved: false })
      const seen = await json(await f.api('GET', `${BUILDER_ROUTE}?view=blueprint&id=${bp.id}`))
      expect(seen.blueprint.state).toBe('awaiting')
      expect(seen.p0Card.state).toBe('declined')
      expect((await review(f, bp.id, bp.sha, 'pass')).p0Card).toMatchObject({ ok: true })
    } finally { await f.dispose() }
  })
})
