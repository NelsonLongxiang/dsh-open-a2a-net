// @vitest-environment node
/**
 * #931 5f: `GET /__dsh_a2a/superagent/assistant-scope` answers the owner's browser only; the scope it saves through the team
 * settings is read back as the host holds it and kept in the settings history; and the settings page has words for every
 * command the host offers.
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

import { assistantScopeCommands } from '../../src/superagent/host/assistant-user.ts'
import { ASSISTANT_SCOPE_GROUPS } from '../../nexus-stage/src/wb-assistant-scope.ts'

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
    login,
    post,
    ownerHeaders,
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


const PATH = '/__dsh_a2a/superagent/assistant-scope'
type View = { ok: boolean; scope: { enabled: boolean; allow: string[]; armedAt?: string } | null; active: boolean; commands: Array<{ command: string; category: string }> }

describe('the owner\'s assistant scope page (#931 5f)', () => {
  it('answers the owner\'s browser, with nothing set at first and the commands that can be turned on', async () => {
    const f = await bootFixture()
    try {
      const res = await f.send(PATH, { headers: f.ownerHeaders })
      expect(res.status).toBe(200)
      const view = await res.json() as View
      expect(view).toMatchObject({ ok: true, scope: null, active: false })
      expect(view.commands.map(row => row.command)).toEqual(assistantScopeCommands().map(row => row.command))
      expect(view.commands.map(row => row.command)).not.toContain('help')
      expect(view.commands.map(row => row.command)).not.toContain('api')
      expect(view.commands.map(row => row.command)).not.toContain('issue')
    } finally { await f.dispose() }
  })

  it('refuses everyone else: no login, the control key alone, and every kind of delegate', async () => {
    const f = await bootFixture()
    try {
      const everything = f.issue()
      const reader = f.issue(['team.read'])
      for (const [name, opts] of [
        ['nothing', {}], ['the control key', { key: true }], ['an unscoped delegate', { token: everything.token, key: true }],
        ['a team reader', { token: reader.token }], ['a team reader with the key', { token: reader.token, key: true }],
      ] as const) {
        const res = await f.send(PATH, opts)
        expect([401, 403], name).toContain(res.status)
        expect(JSON.stringify(await res.json()), name).not.toContain('commands')
      }
      expect((await f.send(PATH, { origin: 'https://evil.example', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
    } finally { await f.dispose() }
  })

  it('refuses a write from the control key or a delegate, and takes it from the owner\'s browser', async () => {
    const f = await bootFixture()
    try {
      const everything = f.issue()
      const body = { action: 'settings', settings: { assistantScope: { enabled: true, allow: ['state', 'session prompt'] } } }
      for (const headers of [{ 'x-api-key': CONTROL_KEY }, { 'x-api-key': CONTROL_KEY, 'x-dsh-owner-delegate': everything.token }] as Array<Record<string, string>>) {
        expect(await f.post('/__dsh_a2a/superagent', body, headers)).toMatchObject({ ok: false })
      }
      expect((await (await f.send(PATH, { headers: f.ownerHeaders })).json() as View).scope).toBeNull()
      expect(await f.post('/__dsh_a2a/superagent', body)).toMatchObject({ ok: true })
      const view = await (await f.send(PATH, { headers: f.ownerHeaders })).json() as View
      expect(view.active).toBe(true)
      expect(view.scope).toMatchObject({ enabled: true, allow: ['state', 'session prompt'] })
      expect(view.scope?.armedAt).toBeTruthy()
      // Turned off again, what was ticked is kept and nothing is in force.
      expect(await f.post('/__dsh_a2a/superagent', { action: 'settings', settings: { assistantScope: { enabled: false, allow: ['state'] } } })).toMatchObject({ ok: true })
      expect(await (await f.send(PATH, { headers: f.ownerHeaders })).json()).toMatchObject({ active: false, scope: { enabled: false, allow: ['state'] } })
      expect(await f.post('/__dsh_a2a/superagent', body)).toMatchObject({ ok: true })
      // The change is in the team's settings history.
      const state = await (await f.send('/__dsh_a2a/superagent', { key: true })).json() as { settingsHistory: Array<{ by: string; changes: Array<{ field: string; to: string }> }> }
      const saved = state.settingsHistory.find(row => row.changes.some(change => change.field === 'assistantScope'))
      expect(state.settingsHistory.filter(row => row.changes.some(change => change.field === 'assistantScope'))).toHaveLength(3)
      expect(saved?.by).toBe('owner')
      expect(saved?.changes.find(change => change.field === 'assistantScope')?.to).toContain('session prompt')
    } finally { await f.dispose() }
  })

  it('answers for the team asked for, and takes GET only', async () => {
    const f = await bootFixture()
    try {
      expect(await f.post('/__dsh_a2a/superagent', { action: 'settings', settings: { assistantScope: { enabled: true, allow: ['teams'] } } })).toMatchObject({ ok: true })
      const second = await (await f.send(`${PATH}?teamId=${encodeURIComponent(f.secondTeamId)}`, { headers: f.ownerHeaders })).json() as View
      expect(second.scope).toBeNull()
      expect((await f.send(`${PATH}?teamId=no-such-team`, { headers: f.ownerHeaders })).status).toBe(404)
      expect((await f.send(PATH, { method: 'POST', headers: f.ownerHeaders })).status).toBe(405)
    } finally { await f.dispose() }
  })

  it('has words on the settings page for exactly the commands the host offers', () => {
    expect(ASSISTANT_SCOPE_GROUPS.flatMap(group => group.items.map(item => item.command)).sort()).toEqual(assistantScopeCommands().map(row => row.command).sort())
  })
})
