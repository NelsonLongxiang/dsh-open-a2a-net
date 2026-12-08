/**
 * Team-scoped admission over canvas teams, and the removal of roster teams (#282): what an old host still has on disk
 * (`a2a/teams.json`, `teamJoinAllowlist`) admits nobody, and boot says so.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { envelopeFor } from './envelope.ts'

class FakeAgentsService extends Service {
  agent: Agent | undefined

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  requireInitiator(): never {
    throw new Error('no initiator in this fiber')
  }

  roots(): Agent[] {
    return this.agent === undefined ? [] : [this.agent]
  }
}

/** One outbound-only config row with per-test overrides (defaults deny joins). */
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '',
    originClaimWindow: true, // #64: fixture posts unsigned deliveries (production default is closed)
    session: 'sess-1',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: true,
    agentName: 'test node',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    wakeReconcile: false,
    wakeReconcileIntervalMs: 60_000,
    wakeReconcileBackoffBaseMs: 5_000,
    wakeReconcileMaxBackoffMs: 600_000,
    // teamScopeRouting rides the schema default (phase-2: true) — the
    // helper must not pin the old default over it.
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    dshHome: '',
    cardTtlMs: 172_800_000,
    ...overrides,
  }
}

/** Module-level host mount for the S3 admission tests (route tool included). */
/** Canvas teams as the board stores them. */
function seedCanvas(home: string, teams: Record<string, readonly string[]>): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ formatVersion: 2, revision: 1, suspendedMembers: [], teams: Object.entries(teams).map(([name, members]) => ({ name, members })) }))
}

/** What a host from before #282 still has on disk. */
function seedOldRoster(home: string, rosters: Record<string, readonly string[]>): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'teams.json'), JSON.stringify({ memberships: Object.entries(rosters).map(([session, teams]) => ({ session, teams })) }))
}

async function mountHost(overrides: Partial<Config> = {}, canvas: Record<string, readonly string[]> = {}, oldRoster: Record<string, readonly string[]> = {}, warnings?: string[]): Promise<{ ctx: Context; port: number; route: ToolDefinition | undefined }> {
  const home = mkdtempSync(join(tmpdir(), 'a2a-team-s3-'))
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
  if (Object.keys(canvas).length > 0) seedCanvas(home, canvas)
  if (Object.keys(oldRoster).length > 0) seedOldRoster(home, oldRoster)
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(FakeAgentsService)
  // levels.default admits warn.
  if (warnings !== undefined) {
    (ctx.logger as unknown as { exporter(sink: { colors: number; levels: { default: number }; export: (message: { name: string; type: string; args: unknown[] }) => void }): unknown })
      .exporter({ colors: 0, levels: { default: 3 }, export: message => { if (message.name === 'a2a' && message.type === 'warn') warnings.push(message.args.map(String).join(' ')) } })
  }
  ctx.provide('sessionPersistence', {
    list: async () => [{ id: SessionId('agent-1') }],
  } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
  apply(ctx, makeConfig({ dshHome: home, ...overrides }))
  // Mount agent-1 live so the join gate passes and the S3 assertions
  // exercise the team-scope layer, not the join gate.
  const agents = ctx.get('agents') as unknown as FakeAgentsService
  const live = { id: SessionId('agent-1'), session: { events: [] }, steer: vi.fn() } as unknown as Agent
  agents.agent = live
  ctx.emit('agent/created', { agent: live })
  const port = (ctx as unknown as { webServer: WebServer }).webServer.port
  return {
    ctx,
    port,
    route: ctx.tools.get('a2a_route'),
  }
}

describe('roster teams are removed (#282)', () => {
  it('no join tool and no roster route; an old roster file and allowlist admit nobody', async () => {
    const old = { teamScopeRouting: true, announce: true, teamJoinAllowlist: ['dsh/review-gate'] } as unknown as Partial<Config>
    const { ctx, port, route } = await mountHost(old, {}, { 'agent-1': ['dsh/review-gate', 'dsh'], 'session-abcdef12-0000-0000-0000-000000000000': ['dsh'] })
    try {
      expect(ctx.tools.get('a2a_team_join')).toBeUndefined()
      expect(ctx.tools.get('a2a_team_leave')).toBeUndefined()
      const op = await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/roster-op`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'dissolve', name: 'review-gate' }) })
      expect(op.status).toBe(404)
      const out = await route?.execute({ team: 'dsh/review-gate', message: 'q' }, { agent: { id: SessionId('agent-1') } }) as { ok: boolean; error?: string }
      expect(out.ok).toBe(false)
      expect(out.error).toContain('has declared no team membership')
      const inbound = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, { method: 'POST', body: JSON.stringify({ team: 'dsh', message: 'probe', caller_session: 'dsh/abcdef12', wait: false }) })).json() as { error?: string }
      expect(inbound.error).toContain('declares no team membership')
      const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { sessions: Array<Record<string, unknown>>; registry: Record<string, unknown> }
      expect(state.registry).not.toHaveProperty('teams')
      for (const row of state.sessions) expect(row).not.toHaveProperty('teams')
    } finally { await ctx.fiber.dispose() }
  })
})

describe('boot tells a host that still carries roster inputs (#282)', () => {
  it('warns once for the allowlist and once for the roster file; a clean host is told nothing', async () => {
    const carried: string[] = []
    const old = { teamJoinAllowlist: ['dsh/review-gate'] } as unknown as Partial<Config>
    const stale = await mountHost(old, {}, { 'agent-1': ['dsh/review-gate'] }, carried)
    await stale.ctx.fiber.dispose()
    expect(carried.filter(line => line.includes('teamJoinAllowlist is ignored'))).toHaveLength(1)
    expect(carried.filter(line => line.includes('teams.json is ignored'))).toHaveLength(1)
    const clean: string[] = []
    const fresh = await mountHost({}, {}, {}, clean)
    await fresh.ctx.fiber.dispose()
    expect(clean.filter(line => line.includes('roster'))).toEqual([])
  })
})

describe('S3 team-scoped routing admission', () => {
  it('refuses a teamless session caller and a mismatched team when enforcement is on', async () => {
    const { ctx, route } = await mountHost({ teamScopeRouting: true })
    const exec = { agent: { id: SessionId('agent-1') } }
    const teamless = await route?.execute({ team: 'dsh/anything', message: 'q' }, exec) as { ok: boolean; error?: string }
    expect(teamless?.ok).toBe(false)
    expect(teamless?.error).toContain('has declared no team membership')
    await ctx.fiber.dispose()
    // A session with a seat of its own is told which teams it does have.
    const seeded = await mountHost({ teamScopeRouting: true }, { 'review-gate': ['agent-1'] })
    const mismatched = await seeded.route?.execute({ team: 'dsh/other-team', message: 'q' }, exec) as { ok: boolean; error?: string }
    expect(mismatched?.ok).toBe(false)
    expect(mismatched?.error).toContain('requires declared membership')
    expect(mismatched?.error).toContain('dsh/canvas/review-gate')
    await seeded.ctx.fiber.dispose()
  })

  it('a member caller passes admission (fails later on resolution) and host-side callers stay exempt', async () => {
    const { ctx, route } = await mountHost({ teamScopeRouting: true }, { pair: ['agent-1', 'dsh/nowhere-0000'] })
    const exec = { agent: { id: SessionId('agent-1') } }
    // Admission passes; dispatch then fails the normal resolution way —
    // the scope gate must not be the error a member sees.
    const routed = await route?.execute({ team: 'dsh/nowhere-0000', message: 'q' }, exec) as { ok: boolean; error?: string }
    expect(routed?.ok).toBe(false)
    expect(routed?.error).toContain('not published by any configured peer')
    // Host-side callers (no agent) stay exempt like the join gate.
    const hostSide = await route?.execute({ team: 'dsh/nowhere-0000', message: 'q' }, {}) as { ok: boolean; error?: string }
    expect(hostSide?.ok).toBe(false)
    expect(hostSide?.error).toContain('not published by any configured peer')
    await ctx.fiber.dispose()
  })

  it('enforcement off (default): a teamless session caller is not scope-refused', async () => {
    const { ctx, route } = await mountHost({})
    const exec = { agent: { id: SessionId('agent-1') } }
    const routed = await route?.execute({ team: 'dsh/nowhere-0000', message: 'q' }, exec) as { ok: boolean; error?: string }
    expect(routed?.ok).toBe(false)
    expect(routed?.error).toContain('not published by any configured peer')
    await ctx.fiber.dispose()
  })
})

describe('roster capability flag (phase-2 flip prerequisite)', () => {
  it('the card advertises roster:true and directory/registry rows mark pre-roster peers legacy', async () => {
    const { generateKeyPairSync } = await import('node:crypto')
    const { signCard } = await import('../../src/card.ts')
    const { privateKey } = generateKeyPairSync('ed25519')
    // A pre-roster peer: capabilities without the roster flag.
    const legacyCard = {
      ...signCard({ name: 'old node', session: 'sess-o', team: 'peer', capabilities: { route: true, async: true }, expiresAt: Date.now() + 60_000 }, privateKey),
      sessionTeams: [{ team: 'peer/eeee0000', name: 'old-session', description: 'd' }],
    }
    // A current peer: roster flag present.
    const newCard = {
      ...signCard({ name: 'new node', session: 'sess-n', team: 'peer2', capabilities: { route: true, async: true, roster: true }, expiresAt: Date.now() + 60_000 }, privateKey),
      sessionTeams: [{ team: 'peer2/ffff0000', name: 'new-session', description: 'd' }],
    }
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (url === 'http://peer-old/.well-known/agent-card.json' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(legacyCard) } as unknown as Response)
      }
      if (url === 'http://peer-new/.well-known/agent-card.json' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(newCard) } as unknown as Response)
      }
      return realFetch(url, init as never)
    })
    const home = mkdtempSync(join(tmpdir(), 'a2a-cap-flag-'))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ peers: ['http://peer-old', 'http://peer-new'], dshHome: home }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    await vi.waitFor(async () => {
      const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
        remote: Array<{ team: string; legacy?: boolean }>
        registry: { nodes: Array<{ id: string; legacy?: boolean; remote?: boolean }> }
      }
      expect(state.remote.find(row => row.team === 'peer2/ffff0000')?.legacy).toBeUndefined()
      expect(state.remote.find(row => row.team === 'peer/eeee0000')?.legacy).toBe(true)
      expect(state.registry.nodes.find(node => node.id === 'peer2/ffff0000')?.legacy).toBeUndefined()
      expect(state.registry.nodes.find(node => node.id === 'peer/eeee0000')?.legacy).toBe(true)
    }, { timeout: 5_000 })
    // Our own served card carries the roster capability.
    const served = JSON.parse(await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`)).text()) as { capabilities?: { roster?: unknown } }
    expect(served.capabilities?.roster).toBe(true)
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  })
})

describe('a peer that still publishes teamMemberships (#282)', () => {
  it('its card is accepted and the declarations reach no directory or state face', async () => {
    const { generateKeyPairSync } = await import('node:crypto')
    const { signCard } = await import('../../src/card.ts')
    const { privateKey } = generateKeyPairSync('ed25519')
    const card = {
      ...signCard({ name: 'peer node', session: 'sess-p', team: 'peer', capabilities: {}, expiresAt: Date.now() + 60_000 }, privateKey),
      sessionTeams: [{ team: 'peer/aa11bb22', name: 'remote-1', description: 'a remote session' }],
      teamMemberships: [{ node: 'peer/aa11bb22', team: 'dsh/canvas/review-gate' }],
    }
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (url === 'http://peer-x/.well-known/agent-card.json' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(card) } as unknown as Response)
      }
      // Everything else (the state route polls inside waitFor) goes through.
      return realFetch(url, init as never)
    })
    const home = mkdtempSync(join(tmpdir(), 'a2a-team-reader-'))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ peers: ['http://peer-x'], dshHome: home, teamScopeInfo: false }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const listed = await ctx.tools.get('a2a_teams')?.execute({}, { agent: undefined } as never) as { ok: boolean; teams: Array<Record<string, unknown>> }
    expect(listed.ok).toBe(true)
    const remoteRow = listed.teams.find(row => row.team === 'peer/aa11bb22')
    expect(remoteRow).toBeDefined()
    expect(remoteRow).not.toHaveProperty('teams')
    await vi.waitFor(async () => {
      const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as {
        remote: Array<Record<string, unknown>>
        registry: { nodes: Array<Record<string, unknown>> }
      }
      const row = state.remote.find(r => r.team === 'peer/aa11bb22')
      expect(row).toBeDefined()
      expect(row).not.toHaveProperty('teams')
      expect(state.registry.nodes.find(node => node.id === 'peer/aa11bb22' && node.remote === true)).not.toHaveProperty('teams')
    }, { timeout: 5_000 })
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  })
})

describe('S3 phase-3 enforcement (default-on + inbound shared-team admission)', () => {
  const mount = async (overrides: Partial<Config> = {}): Promise<{ ctx: Context; port: number }> => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-s3-p3-'))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const live = { id: SessionId('agent-1'), session: { events: [] }, steer: vi.fn() } as unknown as Agent
    agents.agent = live
    ctx.emit('agent/created', { agent: live })
    apply(ctx, makeConfig({ dshHome: home, ...overrides }))
    return { ctx, port: (ctx as unknown as { webServer: WebServer }).webServer.port }
  }
  const direct = async (port: number, team: string, caller: string): Promise<{ error?: string; routed?: boolean }> =>
    await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
      method: 'POST',
      body: JSON.stringify({ team, message: 'probe', caller_session: caller, wait: false }),
    })).json() as { error?: string; routed?: boolean }
  const joinNet = async (port: number): Promise<void> => {
    await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/join`, { method: 'POST', body: JSON.stringify({ id: 'agent-1' }) })
  }
  // The schema default (teamScopeRouting: true) is injected by the loader
  // in production; unit tests pass it explicitly to simulate the
  // loader-resolved runtime config — see the three behavior tests below.

  const sessionId = 'session-abcdef12-0000-0000-0000-000000000000'
  const callerTeam = 'dsh/abcdef12'

  it('local unteamed caller is refused on the spot; a canvas seat passes', async () => {
    // Round 1: no seat anywhere — the caller is teamless.
    const home = mkdtempSync(join(tmpdir(), 'a2a-s3-p3-local-'))
    const { ctx, port } = await mount({ teamScopeRouting: true, dshHome: home })
    await joinNet(port)
    const refused = await direct(port, callerTeam, callerTeam)
    // The caller is the joined node itself, but it sits nowhere — a
    // teamless node has no network even against its own host.
    expect(refused.error).toContain('declares no team membership')
    await ctx.fiber.dispose()
    // Round 2: the same session, joined and sitting in a canvas team, passes the gate.
    const home2 = mkdtempSync(join(tmpdir(), 'a2a-s3-p3-local2-'))
    seedCanvas(home2, { pair: [sessionId] })
    writeFileSync(join(home2, 'a2a', 'joined.json'), JSON.stringify({ sessions: [sessionId] }))
    const mounted = await mount({ teamScopeRouting: true, dshHome: home2 })
    const allowed = await direct(mounted.port, callerTeam, callerTeam)
    // The gate's verdict is what this test proves; whatever comes after
    // (dispatch-layer text) is out of scope here.
    expect(allowed.error ?? '').not.toContain('declares no team membership')
    expect(allowed.error ?? '').not.toContain('none is routable on this node')
    expect(allowed.error ?? '').not.toContain('shares no team')
    await mounted.ctx.fiber.dispose()
  })

  it('gh#7 N3/V5: a remote caller is refused on first contact and after the sweep — its own card never admits it', async () => {
    const { generateKeyPairSync } = await import('node:crypto')
    const { signCard } = await import('../../src/card.ts')
    const { privateKey } = generateKeyPairSync('ed25519')
    // The remote node's card declares its session into the TARGET's own
    // team — the self-serve-admission shape (V5b). Under N3 the card is the
    // caller's claim about itself: no basis. Only an operator-added canvas
    // remote member ref admits a foreign-zone handle.
    const remoteCard = {
      ...signCard({ name: 'remote', session: 'sess-r', team: 'remote-zone', capabilities: { route: true, async: true, roster: true }, expiresAt: Date.now() + 60_000 }, privateKey),
      sessionTeams: [{ team: 'remote-zone/1234abcd', name: 'remote-session', description: 'd' }],
      teamMemberships: [{ node: 'remote-zone/1234abcd', team: 'dsh' }],
    }
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (url === 'http://peer-remote/.well-known/agent-card.json' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(remoteCard) } as unknown as Response)
      }
      return realFetch(url, init as never)
    })
    const home = mkdtempSync(join(tmpdir(), 'a2a-s3-p3-remote-'))
    const { ctx, port } = await mount({ teamScopeRouting: true, dshHome: home, peers: ['http://peer-remote'] })
    await joinNet(port)
    // First contact: no operator link exists — refused immediately. The
    // old fail-open window (learn-and-admit-once) is gone with N3.
    const first = await direct(port, callerTeam, 'remote-zone/1234abcd')
    expect(first.error ?? '').toContain('no operator-established link')
    // The sweep still learns the card (the directory row appears)…
    await vi.waitFor(async () => {
      const state = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json() as { remote: Array<{ team: string }> }
      expect(state.remote.find(row => row.team === 'remote-zone/1234abcd')).toBeDefined()
    }, { timeout: 5_000 })
    // …but the learned card's team claims still do not admit the caller.
    const second = await direct(port, callerTeam, 'remote-zone/1234abcd')
    expect(second.error ?? '').toContain('no operator-established link')
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  })
})

describe('a2a_teams output schema covers row fields (!85 regression pin)', () => {
  it('the teams-row schema source declares legacy so strict validation never rejects a legacy row', async () => {
    // Behavioral proof lives in the legacy-flag test. This pin reads
    // the schema source so a future field addition cannot silently skip
    // the output-schema declaration again (the 0.5.45 all-break defect).
    const { readFileSync } = await import('node:fs')
    // gh#77 B3-R moved the a2a_teams registration to src/tools/info.ts — the
    // pin follows the schema's new home (path-only change, same assertions).
    const source = readFileSync(join(process.cwd(), 'src', 'tools', 'info.ts'), 'utf8')
    const schemaStart = source.indexOf("name: 'a2a_teams'")
    const schemaSection = source.slice(schemaStart, source.indexOf('      presentCall:', schemaStart))
    expect(schemaSection).toContain('via:')
    expect(schemaSection).toContain('legacy:')
  })
})

describe('discovery invisibility for unjoined sessions (owner ruling B)', () => {
  it('the served card advertises only joined session nodes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-invis-'))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    apply(ctx, makeConfig({ teamScopeRouting: true, dshHome: home, announce: true }))
    const port = (ctx as unknown as { webServer: WebServer }).webServer.port
    const card = await (await globalThis.fetch(`http://127.0.0.1:${String(port)}/.well-known/agent-card.json`, { headers: envelopeFor(home, port, 'dsh') })).json() as { sessionTeams?: Array<{ team: string }> }
    // No session in this bare harness joined the network: the card must not
    // advertise any session team (unjoined = invisible to peer discovery).
    expect((card.sessionTeams ?? []).length).toBe(0)
    await ctx.fiber.dispose()
  })
})

describe('a2a_whoami + structured join refusals (K3 feedback, 0.6.14)', () => {
  async function mountedWhoami(overrides: Partial<Config> = {}, canvas: Record<string, readonly string[]> = {}): Promise<{ ctx: Context; whoami: ToolDefinition | undefined }> {
    const home = mkdtempSync(join(tmpdir(), 'a2a-whoami-'))
    mkdirSync(join(home, 'a2a'), { recursive: true })
    writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
    if (Object.keys(canvas).length > 0) seedCanvas(home, canvas)
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(FakeAgentsService)
    ctx.provide('sessionPersistence', {
      list: async () => [{ id: SessionId('agent-1') }],
    } as unknown as import('@deepseek-ai/dsh-session-persistence').SessionPersistence)
    apply(ctx, makeConfig({ dshHome: home, ...overrides }))
    const agents = ctx.get('agents') as unknown as FakeAgentsService
    const live = { id: SessionId('agent-1'), session: { events: [] }, steer: vi.fn() } as unknown as Agent
    agents.agent = live
    ctx.emit('agent/created', { agent: live })
    return { ctx, whoami: ctx.tools.get('a2a_whoami') }
  }

  it('answers an UNJOINED session without any gate: joined=false, no handle, no allowlist, initiator-face note', async () => {
    const { ctx, whoami } = await mountedWhoami()
    const answer = await whoami?.execute({}, { agent: { id: SessionId('agent-outside-0000-0000') } }) as {
      ok: boolean; face: string; node: { id: string; team?: string; joined: boolean; live: boolean }
      note: string
    }
    expect(answer?.ok).toBe(true)
    expect(answer?.face).toBe('session')
    expect(answer?.node.joined).toBe(false)
    expect(answer?.node.live).toBe(false)
    expect(answer?.node.team).toBeUndefined()
    expect(answer).not.toHaveProperty('allowlist')
    expect(answer?.note).toContain('outbound routing still works')
    await ctx.fiber.dispose()
  })

  it('answers a joined node with handle and its canvas teams', async () => {
    const { ctx, whoami } = await mountedWhoami({}, { 'review-gate': ['agent-1'] })
    const answer = await whoami?.execute({}, { agent: { id: SessionId('agent-1') } }) as {
      node: { team?: string; joined: boolean; live: boolean }
      teams: { canvas: string[] }
      lastRefusals: Array<{ team: string; reason: string }>
    }
    expect(answer?.node.joined).toBe(true)
    expect(answer?.node.live).toBe(true)
    // id8 passes short labels through ('agent-1') and hashes UUID-shaped ids —
    // the guarantee under test is the zone-qualified handle shape, not the tail.
    expect(answer?.node.team).toMatch(/^dsh\//)
    expect(answer?.teams).not.toHaveProperty('roster')
    expect(answer?.teams.canvas).toEqual(['review-gate'])
    await ctx.fiber.dispose()
  })

  it('host face answers with the bare node team (the 能发即能收 invariant)', async () => {
    const { ctx, whoami } = await mountedWhoami()
    const answer = await whoami?.execute({}, {}) as { ok: boolean; face: string; node: { team: string } }
    expect(answer?.face).toBe('host')
    expect(answer?.node.team).toBe('dsh')
    await ctx.fiber.dispose()
  })
})
