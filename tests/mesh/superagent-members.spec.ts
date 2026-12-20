// @vitest-environment node
/**
 * #1031: lightweight member read endpoint `GET /__dsh_a2a/superagent/members`.
 * Covers response shape (primary + multi-team `?teamId=`, router/member/observer/unloaded/repo/tip),
 * authorization parity with `GET /__dsh_a2a/superagent` (control key, scoped owner delegate, cross-site 403, 404/405),
 * and a heavy-team (50 active tickets, multi-MB full state) size + latency comparison.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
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
import { issueOwnerDelegate, revokeOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { OBSERVER_PRESET, MEMBER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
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

class MockSessionTitle extends Service {
  constructor(ctx: Context) { super(ctx, 'sessionTitle') }
  get(session: { title?: string } | undefined): { title?: string } | undefined {
    return session?.title !== undefined ? { title: session.title } : undefined
  }
}

interface TestAgent extends Agent { host?: Context }

function makeAgent(id: string, name: string): TestAgent {
  const agentCtx = { sessionId: id }
  return {
    id: SessionId(id),
    ctx: agentCtx,
    session: { id: SessionId(id), events: [] as unknown[], title: name },
    followup(): void {},
    steer(): void {},
  } as unknown as TestAgent
}

const CONTROL_KEY = 'fixture-control-key'
const R1_ID = 'session-a1111111aaaa1111'
const M1_ID = 'session-b1111111bbbb1111'
const O1_ID = 'session-c1111111cccc1111'
const U1_ID = 'session-d1111111dddd1111'
const R2_ID = 'session-a2222222aaaa2222'
// An imported session (#1552): the team labels it `import-<8hex>`, as `id8` shows it.
const M2_ID = 'import-b2222222-bbbb-4222-8222-222222222222'
const SERVED_ID = 'session-e1111111eeee1111'

/**
 * Seed 50 realistic open tickets (~8 MB total JSON) directly into the primary team's state.json
 * together with matching parked bindings in executor.json (since #1051 boot reconciliation marks
 * unbound `running` assignments `deliveryFailed` -> `stage: 'person'`, which counts toward
 * `teams[].waiting`).
 */
function seedHeavyStore(home: string, ticketCount = 50, waitingOnPerson = 5): void {
  const dir = join(home, 'a2a', 'superagent')
  mkdirSync(dir, { recursive: true })
  const now = '2026-12-03T12:00:00.000Z'
  // ~140 KB per ticket across report summaries, inputs, and trigger text -> ~7-8 MB for 50 tickets.
  const heavyReport = 'Detailed engineering status report: '.repeat(1_800) // ~64 KB
  const heavyInput = 'Verification log line and diff context: '.repeat(1_600) // ~64 KB
  const heavyPrompt = 'Work request specification and acceptance checklist: '.repeat(250) // ~12.5 KB

  const triggers: unknown[] = []
  const dispositions: unknown[] = []
  const threads: unknown[] = []
  const tickets: unknown[] = []
  const decisions: unknown[] = []
  const parked: Array<{ member: string; ticketId: string; assignmentId: string; at: string }> = []

  for (let i = 0; i < ticketCount; i++) {
    const id = `tk-heavy-${String(i).padStart(3, '0')}`
    const asgnId = `asgn-${String(i).padStart(3, '0')}`
    const trigId = `tr-heavy-${String(i).padStart(3, '0')}`
    const threadKey = `workbench:th-heavy-${String(i).padStart(3, '0')}`
    const waiting = i < waitingOnPerson

    triggers.push({
      id: trigId,
      channel: { source: 'workbench', thread: `th-heavy-${String(i).padStart(3, '0')}` },
      actor: { source: 'workbench', id: 'owner' },
      at: now,
      text: `${heavyPrompt}#${i}`,
    })
    dispositions.push([trigId, { kind: 'accepted', ticketId: id, at: now }])
    threads.push({
      key: threadKey,
      ref: { source: 'workbench', id: `th-heavy-${String(i).padStart(3, '0')}` },
      createdAt: now,
      lastAt: now,
      subscriptions: [{ ticketId: id, kinds: ['result', 'attention'] }],
      pending: [],
    })
    decisions.push({
      id: `dec-heavy-${String(i).padStart(3, '0')}`,
      threadKey,
      kind: 'create-ticket',
      at: now,
      ticketId: id,
      triggerIds: [trigId],
      reason: [{ code: 'accepted', text: 'fixture heavy decision' }],
    })
    tickets.push({
      id,
      title: `Heavy ticket #${i}`,
      createdAt: now,
      updatedAt: now,
      mandate: {
        strength: 'strong',
        scope: `${heavyPrompt}#${i}`,
        basis: { via: 'owner' },
        actor: { source: 'workbench', id: 'owner' },
      },
      channels: [{ source: 'workbench', thread: `th-heavy-${String(i).padStart(3, '0')}` }],
      ...(waiting ? { attention: { question: `Please confirm option for ticket #${i}`, askedAt: now, from: 'router' } } : {}),
      assignments: [{
        id: asgnId,
        member: M1_ID,
        state: 'running',
        createdAt: now,
        report: { state: 'working', summary: `${heavyReport}#${i}`, at: now },
      }],
      inputs: [{ id: `in-${i}`, at: now, actor: { source: 'workbench', id: 'owner' }, text: `${heavyInput}#${i}` }],
      undelivered: [],
    })
    parked.push({ member: M1_ID, ticketId: id, assignmentId: asgnId, at: now })
  }

  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    v: 1,
    triggers,
    dispositions,
    threads,
    tickets,
    decisions,
    outbox: [],
  }))
  writeFileSync(join(dir, 'executor.json'), JSON.stringify({
    bindings: [],
    parked,
    repos: {},
  }))
}

async function bootFixture(options: { seedHeavy?: boolean; seedServed?: boolean } = {}) {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
  if (options.seedHeavy === true) seedHeavyStore(home, 50, 5)
  if (options.seedServed === true) {
    const dir = join(home, 'a2a', 'superagent')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      serves: {
        url: 'http://remote.example',
        key: 'A'.repeat(44),
        members: [SERVED_ID],
        team: 'other/canvas/far@deadbeef',
      },
    }))
  }

  const storePath = join(home, 'a2a', 'owner-delegates.json')
  let nextDelegate = 0
  const io = {
    read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } },
    write: (path: string, value: string) => writeFileSync(path, value),
    random: () => { const id = String(++nextDelegate); return { token: `dshod_members_${id}`, id } },
    now: () => new Date(),
  }
  const issue = (scope?: readonly OwnerAction[]) => issueOwnerDelegate(storePath, 'Fixture', 1, io, scope)
  const revoke = (id: string) => revokeOwnerDelegate(storePath, id, io)

  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockPresets)
  await ctx.plugin(MockSessionTitle)
  await ctx.plugin(MockGuiConnection)

  const agents = ctx.get('agents') as unknown as ManyAgents
  const presets = ctx.get('agentPresets') as unknown as MockPresets

  const defs: Array<[string, string, string]> = [
    [R1_ID, 'Router Alpha', ROUTER_PRESET],
    [M1_ID, 'Member Beta', MEMBER_PRESET],
    [O1_ID, 'Observer Gamma', OBSERVER_PRESET],
    [U1_ID, 'Offline Delta', MEMBER_PRESET],
    [R2_ID, 'Router Second', ROUTER_PRESET],
    [M2_ID, 'Member Second', MEMBER_PRESET],
    [SERVED_ID, 'Served Remote Worker', MEMBER_PRESET],
  ]
  const created = defs.map(([id, name, preset]) => {
    const a = makeAgent(id, name)
    agents.map.set(id, a)
    presets.presets.set((a as unknown as { ctx: unknown }).ctx, preset)
    a.host = ctx
    return a
  })

  apply(ctx, {
    apiKey: CONTROL_KEY,
    session: 'members-host',
    team: 'dsh',
    routeTimeoutMs: 5_000,
    flushTimeoutMs: 300_000,
    announce: true,
    cardTtlMs: 172_800_000,
    agentName: 'members-host',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    dshHome: home,
    superagent: true,
  } as unknown as Config)

  for (const a of created) ctx.emit('agent/created', { agent: a as unknown as Agent })
  const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
  const baseUrl = `http://127.0.0.1:${port}`
  const login = mockGuiLogin()
  const ownerHeaders = { 'x-api-key': CONTROL_KEY, ...login }

  const post = async (path: string, body: unknown, headers: Record<string, string> = ownerHeaders) =>
    await (await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
      body: JSON.stringify(body),
    })).json() as Record<string, any>

  for (const a of created) await post('/__dsh_a2a/join', { id: String(a.id) })

  // Primary team: router + active member + observer + unloaded member
  for (const id of [R1_ID, M1_ID, O1_ID, U1_ID]) {
    expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team-primary', id })).toMatchObject({ ok: true })
  }
  expect(await post('/__dsh_a2a/superagent', {
    action: 'settings',
    settings: {
      canvas: 'team-primary',
      router: R1_ID,
      repos: { [M1_ID]: 'org/repo-alpha', [O1_ID]: 'org/repo-obs' },
      profiles: { [M1_ID]: { role: 'Backend Dev', rules: [{ name: 'r1', text: 'Run tests', enabled: true }, { name: 'r2', text: 'Disabled rule', enabled: false }] } },
    },
  })).toMatchObject({ ok: true })

  // Secondary team
  for (const id of [R2_ID, M2_ID]) {
    expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team-second', id })).toMatchObject({ ok: true })
  }
  const added = await post('/__dsh_a2a/superagent/teams', { canvas: 'team-second', router: R2_ID })
  expect(added).toMatchObject({ ok: true, id: expect.any(String) })
  const secondTeamId = String(added.id)

  // Unload U1 so we can verify loaded: false while still on the canvas team
  const u1 = agents.map.get(U1_ID)!
  agents.map.delete(U1_ID)
  ctx.emit('agent/disposed', { agent: u1 })

  const send = (path: string, opts: { method?: string; key?: boolean; token?: string; origin?: string; headers?: Record<string, string> } = {}) =>
    fetch(baseUrl + path, {
      method: opts.method ?? 'GET',
      headers: {
        Connection: 'close',
        ...(opts.key ? { 'x-api-key': CONTROL_KEY } : {}),
        ...(opts.token !== undefined ? { 'x-dsh-owner-delegate': opts.token } : {}),
        ...(opts.origin !== undefined ? { Origin: opts.origin } : {}),
        ...(opts.headers ?? {}),
      },
    })

  return {
    ctx,
    baseUrl,
    secondTeamId,
    send,
    issue,
    revoke,
    dispose: async () => {
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

describe('the imported member answers to the short id its label shows (review of #1553, B1)', () => {
  it('moves a seat to it by that short id, by its first eight characters and by its full id', async () => {
    const f = await bootFixture()
    try {
      const move = async (to: string) => (await fetch(f.baseUrl + '/__dsh_a2a/superagent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': CONTROL_KEY, Connection: 'close' },
        body: JSON.stringify({ teamId: f.secondTeamId, action: 'move-seat', from: M2_ID, to }) })).json() as Record<string, unknown>
      const sec = await (await f.send(`/__dsh_a2a/superagent/members?teamId=${encodeURIComponent(f.secondTeamId)}`, { key: true })).json() as { members: Array<{ sessionId: string; name: string }> }
      const shown = /\(([^)]*)\)$/.exec(sec.members.find(m => m.sessionId === M2_ID)?.name ?? '')?.[1]
      expect(shown).toBe('import-b2222222')
      for (const to of [shown!, M2_ID.slice(0, 8), M2_ID]) expect(await move(to), to).toMatchObject({ ok: true })
    } finally { await f.dispose() }
  })
})

describe('GET /__dsh_a2a/superagent/members (#1031)', () => {
  it('#1472 owner switch is visible on both state surfaces and refuses scheduled activation while closed', async () => {
    const f = await bootFixture()
    try {
      const switchMember = async (action: string, headers: Record<string, string>) => fetch(f.baseUrl + '/__dsh_a2a/user/member/accept', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ id: M1_ID, action }) })
      const readState = async () => (await f.send('/__dsh_a2a/state', { key: true })).json() as Promise<{ sessions: Array<{ id: string; accepting?: boolean }> }>
      expect((await readState()).sessions.find(s => s.id === M1_ID)?.accepting).toBe(true)
      expect((await switchMember('off', { 'x-api-key': CONTROL_KEY })).status).toBe(401)
      const owner = { 'x-api-key': CONTROL_KEY, ...mockGuiLogin() }
      expect((await switchMember('off', owner)).status).toBe(200)
      expect((await readState()).sessions.find(s => s.id === M1_ID)?.accepting).toBe(false)
      const body = await (await f.send('/__dsh_a2a/superagent/members', { key: true })).json() as { members: Array<{ sessionId: string; accepting?: boolean }> }
      expect(body.members.find(m => m.sessionId === M1_ID)?.accepting).toBe(false)
      const resolve = f.ctx.waterfall.bind(f.ctx) as (name: string, id: string, next: () => Promise<unknown>) => Promise<unknown>
      const next = vi.fn(async () => 'activated')
      const injected: string[] = ['previously queued reminder']
      const scheduled = async (text: string) => { await resolve('schedule/resolve-agent', M1_ID, next); injected.push(text) }
      await expect(scheduled('new reminder')).rejects.toThrow('turned off new work')
      expect(next).not.toHaveBeenCalled()
      expect(injected).toEqual(['previously queued reminder'])
      expect((await switchMember('on', owner)).status).toBe(200)
      await scheduled('new reminder')
      expect(injected).toEqual(['previously queued reminder', 'new reminder'])
    } finally { await f.dispose() }
  })

  it('returns only lightweight member metadata for primary and secondary teams, and enforces 404/405', async () => {
    const f = await bootFixture()
    try {
      const res = await f.send('/__dsh_a2a/superagent/members', { key: true })
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, any>

      // Strictly lightweight top-level shape — no tickets, threads, deliverables, reports, or activity.
      expect(Object.keys(body).sort()).toEqual(['canvas', 'members', 'router', 'teamId'])
      expect(body.teamId).toBe('')
      expect(body.canvas).toBe('team-primary')
      expect(body.router).toBe(R1_ID)
      for (const forbidden of ['tickets', 'threads', 'deliverables', 'reviews', 'outbound', 'refusals', 'credentialAudit', 'mcp', 'settingsHistory', 'memberTools', 'health', 'settings']) {
        expect(body).not.toHaveProperty(forbidden)
      }

      const byId = new Map<string, Record<string, any>>((body.members as Array<Record<string, any>>).map(m => [m.sessionId, m]))
      expect(byId.size).toBe(4)
      expect(byId.get(R1_ID)).toMatchObject({ sessionId: R1_ID, name: 'Router Alpha (a1111111)', role: 'router', loaded: true })
      expect(byId.get(M1_ID)).toMatchObject({
        sessionId: M1_ID,
        name: 'Member Beta (b1111111)',
        role: 'member',
        loaded: true,
        repo: 'org/repo-alpha',
        tip: '角色：Backend Dev\n规则 r1：Run tests',
      })
      expect(byId.get(O1_ID)).toMatchObject({ sessionId: O1_ID, name: 'Observer Gamma (c1111111)', role: 'observer', loaded: true, repo: 'org/repo-obs' })
      expect(byId.get(U1_ID)).toMatchObject({ sessionId: U1_ID, name: U1_ID, role: 'member', loaded: false })

      // Secondary team selection via ?teamId=
      const sec = await f.send(`/__dsh_a2a/superagent/members?teamId=${encodeURIComponent(f.secondTeamId)}`, { key: true })
      expect(sec.status).toBe(200)
      const secBody = await sec.json() as Record<string, any>
      expect(secBody.teamId).toBe(f.secondTeamId)
      expect(secBody.canvas).toBe('team-second')
      expect(secBody.router).toBe(R2_ID)
      expect((secBody.members as Array<{ sessionId: string; role: string }>).map(m => [m.sessionId, m.role])).toEqual([
        [R2_ID, 'router'],
        [M2_ID, 'member'],
      ])
      expect((secBody.members as Array<{ sessionId: string; name: string }>).find(m => m.sessionId === M2_ID)?.name).toBe('Member Second (import-b2222222)')

      // Unknown team -> 404; non-GET -> 405
      const missing = await f.send('/__dsh_a2a/superagent/members?teamId=no-such-team', { key: true })
      expect(missing.status).toBe(404)
      const methodNotAllowed = await f.send('/__dsh_a2a/superagent/members', { method: 'POST', key: true })
      expect(methodNotAllowed.status).toBe(405)
    } finally { await f.dispose() }
  })

  it('excludes sessions listed only in settings.serves.members so served-team workers are never mistaken for local team members', async () => {
    const f = await bootFixture({ seedServed: true })
    try {
      // Full state exposes serves.members separately as before.
      const fullRes = await f.send('/__dsh_a2a/superagent', { key: true })
      expect(fullRes.status).toBe(200)
      const fullBody = await fullRes.json() as { serves?: { members?: string[] }; settings?: { members?: string[] } }
      expect(fullBody.serves?.members).toEqual([SERVED_ID])
      expect(fullBody.settings?.members).not.toContain(SERVED_ID)

      // Lightweight /members returns only this team's own roster, never serves.members.
      const res = await f.send('/__dsh_a2a/superagent/members', { key: true })
      expect(res.status).toBe(200)
      const body = await res.json() as { members: Array<{ sessionId: string; role: string }> }
      const ids = body.members.map(m => m.sessionId)
      expect(ids).toEqual([R1_ID, M1_ID, O1_ID, U1_ID])
      expect(ids).not.toContain(SERVED_ID)
    } finally { await f.dispose() }
  })

  it('enforces the same control-route and scoped-delegate authorization as GET /__dsh_a2a/superagent', async () => {
    const f = await bootFixture()
    try {
      const teamReader = f.issue(['team.read'])
      const sessionReader = f.issue(['session.read'])
      const revocable = f.issue(['team.read'])
      f.revoke(revocable.record.id)

      // Parity matrix against GET /__dsh_a2a/superagent
      for (const path of ['/__dsh_a2a/superagent', '/__dsh_a2a/superagent/members']) {
        expect((await f.send(path)).status).toBe(401)
        expect((await f.send(path, { key: true })).status).toBe(200)
        expect((await f.send(path, { token: teamReader.token })).status).toBe(200)
        expect((await f.send(path, { token: sessionReader.token })).status).toBe(403)
        expect((await f.send(path, { token: sessionReader.token, key: true })).status).toBe(403)
        expect((await f.send(path, { token: revocable.token })).status).toBe(401)
        expect((await f.send(path, { token: 'dshod_invalid_token' })).status).toBe(401)
        expect((await f.send(path, { origin: 'https://evil.example', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
      }
    } finally { await f.dispose() }
  })

  it('stays a few KB and sub-second on a 50-ticket heavy team while full /superagent stays untouched', async () => {
    const f = await bootFixture({ seedHeavy: true })
    try {
      // Measure old full-state endpoint
      const tFull0 = performance.now()
      const fullRes = await f.send('/__dsh_a2a/superagent', { key: true })
      const fullText = await fullRes.text()
      const fullMs = performance.now() - tFull0
      const fullBytes = Buffer.byteLength(fullText, 'utf8')
      expect(fullRes.status).toBe(200)
      const fullJson = JSON.parse(fullText) as { tickets: unknown[] }
      expect(fullJson.tickets).toHaveLength(50)
      expect(fullBytes).toBeGreaterThan(4 * 1024 * 1024)

      // Measure new lightweight members endpoint (5 runs to measure steady-state latency)
      let membersBytes = 0
      const samplesMs: number[] = []
      let membersJson: Record<string, any> = {}
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        const res = await f.send('/__dsh_a2a/superagent/members', { key: true })
        const text = await res.text()
        samplesMs.push(performance.now() - t0)
        expect(res.status).toBe(200)
        membersBytes = Buffer.byteLength(text, 'utf8')
        membersJson = JSON.parse(text) as Record<string, any>
      }
      const membersMaxMs = Math.max(...samplesMs)
      expect(membersJson.members).toHaveLength(4)
      expect(membersBytes).toBeLessThan(4 * 1024)
      expect(fullBytes / membersBytes).toBeGreaterThan(1000)
      expect(membersMaxMs).toBeLessThan(1000)

      // /teams also exposes zero-clone waiting count so nexus-stage never needs full state for other teams
      const teamsRes = await f.send('/__dsh_a2a/superagent/teams', { key: true })
      expect(teamsRes.status).toBe(200)
      const teamsJson = await teamsRes.json() as { teams: Array<{ id: string; waiting?: number }> }
      expect(teamsJson.teams.find(t => t.id === '')?.waiting).toBe(5)
      expect(teamsJson.teams.find(t => t.id === f.secondTeamId)?.waiting).toBe(0)

      // Emit concise benchmark summary for PR verification evidence
      console.info(`[#1031 bench] 50-ticket team: full=/__dsh_a2a/superagent ${fullBytes} bytes (${fullMs.toFixed(1)} ms) vs members=/__dsh_a2a/superagent/members ${membersBytes} bytes (max ${membersMaxMs.toFixed(1)} ms, ratio ${(fullBytes / membersBytes).toFixed(0)}x smaller)`)
    } finally { await f.dispose() }
  })
})
