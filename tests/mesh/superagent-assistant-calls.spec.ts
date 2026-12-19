// @vitest-environment node
/**
 * #931 R2c: `GET /__dsh_a2a/superagent/assistant-calls` — the `a2a_user` calls of one team's assistant, for the team panel.
 * Only that team's rows (the audit file is the node's, shared by every team), the fixed fields only (never the arguments),
 * and the same authorization as the other team reads.
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const M2_ID = 'session-b2222222bbbb2222'
const SERVED_ID = 'session-e1111111eeee1111'

async function bootFixture() {
  const home = tmpHome()
  mkdirSync(join(home, 'a2a'), { recursive: true })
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
    home,
    agents,
    post,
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


const auditPath = (home: string): string => join(home, 'a2a', 'owner-delegates-audit.jsonl')
const DIGEST = 'a'.repeat(32)
const row = (caller: string, action: string, over: Record<string, unknown> = {}): string => JSON.stringify({ at: '2026-12-10T10:00:00.000Z', id: null, name: 'team-assistant', method: 'TOOL', path: '/__dsh_a2a/a2a_user', caller, action, target: '', argsDigest: DIGEST, ...over })

describe('GET /__dsh_a2a/superagent/assistant-calls (#931 R2c)', () => {
  it('lists the calls the observer really made, with fixed fields only, and none from another team', async () => {
    const f = await bootFixture()
    try {
      const observer = f.agents.map.get(O1_ID)!
      const run = (arguments_: Record<string, unknown>) => f.ctx.tools.execute({ callId: 'c' as never, name: 'a2a_user', arguments: arguments_, agent: observer, signal: new AbortController().signal }) as Promise<{ value: unknown }>
      expect(await f.post('/__dsh_a2a/superagent', { action: 'settings', settings: { assistantScope: { enabled: true, allow: ['teams', 'state', 'decisions'] } } })).toMatchObject({ ok: true })
      await run({ command: 'teams' })
      await run({ command: 'state', args: { only: ['tickets'], secret_note: 'MARKER-ARGUMENT-BODY' } })
      await run({ command: 'sessions' }) // not listed: refused before any audit row
      const body = await (await f.send('/__dsh_a2a/superagent/assistant-calls', { key: true })).json() as { ok: boolean; team: string; calls: Array<Record<string, string>> }
      expect(body.ok).toBe(true)
      expect(body.team).toBe('team-primary')
      expect(body.calls.map(call => call.command)).toEqual(['state', 'teams'])
      for (const call of body.calls) {
        expect(Object.keys(call).sort()).toEqual(['argsDigest', 'at', 'command', 'session', 'target'])
        expect(call.session).toBe(O1_ID)
        expect(call.argsDigest).toMatch(/^[0-9a-f]{32}$/)
      }
      expect(JSON.stringify(body)).not.toContain('MARKER-ARGUMENT-BODY')
      expect(readFileSync(auditPath(f.home), 'utf8')).not.toContain('MARKER-ARGUMENT-BODY')
      // The second team has made none: its list is empty, not the first team's.
      const second = await (await f.send(`/__dsh_a2a/superagent/assistant-calls?teamId=${encodeURIComponent(f.secondTeamId)}`, { key: true })).json() as { ok: boolean; team: string; calls: unknown[] }
      expect(second).toMatchObject({ ok: true, team: f.secondTeamId, calls: [] })
    } finally { await f.dispose() }
  })

  it('lists only the rows of the team asked for, however the node\'s audit is interleaved, and the limit counts that team\'s rows', async () => {
    const f = await bootFixture()
    try {
      mkdirSync(join(f.home, 'a2a'), { recursive: true })
      const lines = [
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams'),
        row(`a2a_user:${f.secondTeamId}:session-s1`, 'a2a_user.state', { at: '2026-12-10T10:00:01.000Z' }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.decisions', { at: '2026-12-10T10:00:02.000Z' }),
        row(`a2a_user:${f.secondTeamId}:session-s1`, 'a2a_user.teams', { at: '2026-12-10T10:00:03.000Z' }),
        row('a2a_user:team-primary:session-p2', 'a2a_user.state', { at: '2026-12-10T10:00:04.000Z', target: 'tk-1' }),
        row(`a2a_user:${f.secondTeamId}:session-s1`, 'a2a_user.decisions', { at: '2026-12-10T10:00:05.000Z' }),
      ]
      appendFileSync(auditPath(f.home), `${lines.join('\n')}\n`)
      const read = async (query: string) => await (await f.send(`/__dsh_a2a/superagent/assistant-calls${query}`, { key: true })).json() as { calls: Array<Record<string, string>> }
      const primary = await read('')
      expect(primary.calls.map(call => `${call.session}:${call.command}`)).toEqual(['session-p2:state', 'session-p1:decisions', 'session-p1:teams'])
      expect(primary.calls[0]).toMatchObject({ target: 'tk-1', at: '2026-12-10T10:00:04.000Z' })
      const second = await read(`?teamId=${encodeURIComponent(f.secondTeamId)}`)
      expect(second.calls.map(call => call.command)).toEqual(['decisions', 'teams', 'state'])
      // Rows that merely look like this team's (a longer team name, a caller with more parts) neither show nor use up the limit.
      appendFileSync(auditPath(f.home), `${[row('a2a_user:team-primary-x:session-p9', 'a2a_user.state', { at: '2026-12-10T10:00:06.000Z' }), row('a2a_user:team-primary:session-p9:more', 'a2a_user.state', { at: '2026-12-10T10:00:07.000Z' })].join('\n')}\n`)
      expect((await read('?limit=1')).calls.map(call => `${call.session}:${call.command}`)).toEqual(['session-p2:state'])
      // Two newest of the primary team, though four newer rows belong to the other team.
      expect((await read('?limit=2')).calls.map(call => call.command)).toEqual(['state', 'decisions'])
      expect((await read(`?teamId=${encodeURIComponent(f.secondTeamId)}&limit=1`)).calls.map(call => call.command)).toEqual(['decisions'])
    } finally { await f.dispose() }
  })

  it('leaves out rows that are not what the tool writes: another name, path or method, a caller of no team, odd fields', async () => {
    const f = await bootFixture()
    try {
      mkdirSync(join(f.home, 'a2a'), { recursive: true })
      const good = row('a2a_user:team-primary:session-p1', 'a2a_user.teams')
      const bad = [
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { name: 'browser-owner' }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { path: '/__dsh_a2a/superagent' }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { method: 'POST' }),
        row('a2a_user:team-primary-x:session-p1', 'a2a_user.teams'),
        row('a2a_user:team-primary:session-p1:extra', 'a2a_user.teams'),
        row('a2a_user:team-primary:', 'a2a_user.teams'),
        row('a2a_user:team-primary:session p1', 'a2a_user.teams'),
        row('a2a_user:team-primary:session-p1', 'rm -rf /'),
        row('a2a_user:team-primary:session-p1', 'a2a_user.TEAMS'),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { target: '<b>x</b>' }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { target: 7 }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { argsDigest: 'hello world' }),
        row('a2a_user:team-primary:session-p1', 'a2a_user.teams', { argsDigest: undefined }),
        row('team-primary:session-p1', 'a2a_user.teams'),
        'not json at all',
      ]
      writeFileSync(auditPath(f.home), `${[...bad, good].join('\n')}\n`)
      const body = await (await f.send('/__dsh_a2a/superagent/assistant-calls', { key: true })).json() as { calls: Array<Record<string, string>> }
      expect(body.calls).toHaveLength(1)
      expect(body.calls[0]).toMatchObject({ session: 'session-p1', command: 'teams' })
    } finally { await f.dispose() }
  })

  it('is empty when nothing was audited yet, and validates the limit and the team', async () => {
    const f = await bootFixture()
    try {
      expect(await (await f.send('/__dsh_a2a/superagent/assistant-calls', { key: true })).json()).toMatchObject({ ok: true, calls: [] })
      for (const bad of ['0', '201', '-1', 'x', '1.5', '']) {
        const res = await f.send(`/__dsh_a2a/superagent/assistant-calls?limit=${bad}`, { key: true })
        expect(res.status, `limit=${bad}`).toBe(400)
      }
      expect((await f.send('/__dsh_a2a/superagent/assistant-calls?limit=200', { key: true })).status).toBe(200)
      expect((await f.send('/__dsh_a2a/superagent/assistant-calls?teamId=no-such-team', { key: true })).status).toBe(404)
      expect((await f.send('/__dsh_a2a/superagent/assistant-calls', { method: 'POST', key: true })).status).toBe(405)
    } finally { await f.dispose() }
  })

  it('has the same authorization as the other team reads', async () => {
    const f = await bootFixture()
    try {
      const teamReader = f.issue(['team.read'])
      const sessionReader = f.issue(['session.read'])
      const revocable = f.issue(['team.read'])
      f.revoke(revocable.record.id)
      const path = '/__dsh_a2a/superagent/assistant-calls'
      expect((await f.send(path)).status).toBe(401)
      expect((await f.send(path, { key: true })).status).toBe(200)
      expect((await f.send(path, { token: teamReader.token })).status).toBe(200)
      expect((await f.send(path, { token: sessionReader.token })).status).toBe(403)
      expect((await f.send(path, { token: sessionReader.token, key: true })).status).toBe(403)
      expect((await f.send(path, { token: revocable.token })).status).toBe(401)
      expect((await f.send(path, { token: 'dshod_invalid_token' })).status).toBe(401)
      expect((await f.send(path, { origin: 'https://evil.example', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
    } finally { await f.dispose() }
  })
})
