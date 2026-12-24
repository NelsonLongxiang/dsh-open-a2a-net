/**
 * S5 information-plane scoping (now the unified teamScope switch; per-half keys removed #282 T1, owner directive 2026-10-20).
 * The read-only fleet tools (a2a_teams / a2a_status / a2a_probe) disclose
 * remote facts only inside the host's joined-team scope — what this host's
 * canvas teams name, plus explicit local join intent. [this host] rows, local
 * traffic, and a2a_tasks (own ledger, unscoped by ruling) stay. The open
 * plane remains supported at teamScope: false.
 *
 * Unit configs are literals (apply takes them as-is); the schema default
 * is injected by the loader in production, so scoped behavior tests pass
 * teamScope: true explicitly — the default itself is pinned by the
 * source assertion in the first test.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import { generateKeyPairSync } from 'node:crypto'
import { signCard } from '../../src/card.ts'
import type { A2aPeerCard } from '../../src/types.ts'
import { apply, type Config } from '../../src/index.ts'

/** Minimal agents face: one settable live root; no initiator fiber. */
class FakeAgentsService extends Service {
  agent: unknown
  constructor(ctx: Context) {
    super(ctx, 'agents')
  }
  requireInitiator(): never {
    throw new Error('no initiator in this fiber')
  }
  roots(): unknown[] {
    return this.agent === undefined ? [] : [this.agent]
  }
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: '', originClaimWindow: true /* #64: unsigned fixture deliveries */, session: 'sess-1', team: 'home-zone', routeTimeoutMs: 60_000, flushTimeoutMs: 300_000,
    announce: false, agentName: 'test node', peers: [], delegates: [], sessionNodes: false,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000, cardCacheNegativeTtlMs: 30_000, cardTtlMs: 172_800_000,
    dshHome: '', ...overrides,
  } as Config
}

function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-a2a-scope-'))
}

/** This host's board names one seat on peer-a and one on peer-b. */
function declareScope(home: string): void {
  declareCanvas(home, 'ops', ['zone-a/dock', 'zone-b/hub'])
}

/** Seed the explicit local network-join intent used by local handle resolution. */
function declareJoined(home: string, session: string): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: [session] }))
}

/** Seed one local canvas name so collision handling can be pinned. */
function declareCanvas(home: string, name: string, members: string[]): void {
  mkdirSync(join(home, 'a2a'), { recursive: true })
  writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name, members }] }))
}

function runContext(): { signal: AbortSignal } {
  return { signal: new AbortController().signal } as { signal: AbortSignal }
}

interface TeamRow { team: string; local?: boolean }

describe('S5 information-plane scoping (teamScope)', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // The fleet used by the behavior tests: peer-a publishes two session
  // teams (cargo, dock) and peer-b one (hub); peer-c advertises no roster
  // capability bit. With dock and hub on this host's board, those two rows
  // survive; cargo does not, although its card still claims a roster team
  // with dock (#282: nobody reads that), and neither do the process rows
  // or the legacy zone.
  const key = generateKeyPairSync('ed25519')
  const wireCards: Record<string, A2aPeerCard> = {
    'http://peer-a': {
      ...signCard({ name: 'peer-a', session: 'peer-host-a', team: 'zone-a', capabilities: { roster: true }, expiresAt: Date.now() + 3_600_000 }, key.privateKey),
      sessionTeams: [
        { team: 'zone-a/cargo', name: 'cargo seat', description: 'cargo work' },
        { team: 'zone-a/dock', name: 'dock seat', description: 'dock work' },
      ],
      teamMemberships: [{ node: 'zone-a/cargo', team: 'zone-a/dock' }],
    },
    'http://peer-b': {
      ...signCard({ name: 'peer-b', session: 'peer-host-b', team: 'zone-b', capabilities: { roster: true }, expiresAt: Date.now() + 3_600_000 }, key.privateKey),
      sessionTeams: [{ team: 'zone-b/hub', name: 'hub seat', description: 'hub work' }],
      teamMemberships: [{ node: 'zone-b/hub', team: 'zone-a/dock' }],
    },
    'http://peer-c': signCard({ name: 'peer-c', session: 'peer-host-c', team: 'zone-c', capabilities: {}, expiresAt: Date.now() + 3_600_000 }, key.privateKey),
  }

  function stubFleet(cards: Readonly<Record<string, A2aPeerCard>> = wireCards): void {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      const target = String(url)
      // Loopback (the mounted WebServer) passes through to the real stack.
      if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) return realFetch(target, init)
      if ((init?.method ?? 'GET') !== 'GET') return Promise.reject(new Error('unexpected method'))
      for (const [prefix, card] of Object.entries(cards)) {
        if (target.startsWith(prefix)) return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(card) } as unknown as Response)
      }
      return Promise.reject(new Error('unreachable'))
    })
  }

  async function mount(overrides: Partial<Config> = {}): Promise<Context> {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    apply(ctx, makeConfig({ peers: ['http://peer-a', 'http://peer-b', 'http://peer-c'], ...overrides }))
    return ctx
  }

  it('pins the schema default: teamScope ships default(true) (#282 T1: the per-half keys are gone)', () => {
    const source = readFileSync(new URL('../../src/config.ts', import.meta.url), 'utf8')
    expect(source).toContain('teamScope: s.boolean().default(true)')
    expect(source).not.toMatch(/teamScope(Routing|Info)\s*:\s*s\.boolean\(\)/)
  })

  it('a2a_teams scoped: only rows serving a joined team; [this host] rows and the note stay', async () => {
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const ctx = await mount({ teamScope: true, dshHome: home })
    const listed = await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { ok: boolean; teams: TeamRow[]; note?: string }
    const remote = listed.teams.filter(row => row.local !== true)
    expect(remote.map(row => row.team).sort()).toEqual(['zone-a/dock', 'zone-b/hub'])
    expect(listed.teams.some(row => row.local === true)).toBe(true)
    expect(listed.note).toContain('teamScope on')
    await ctx.fiber.dispose()
  })

  it('a2a_teams scoped with no joined teams keeps host-internal rows only, and says so', async () => {
    stubFleet()
    const ctx = await mount({ teamScope: true, dshHome: tmpHome() })
    const listed = await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { teams: TeamRow[]; note?: string }
    expect(listed.teams.every(row => row.local === true)).toBe(true)
    expect(listed.teams.some(row => row.team === 'home-zone')).toBe(true)
    expect(listed.note).toContain('0 joined teams')
    await ctx.fiber.dispose()
  })

  it('a2a_teams open plane () still lists the whole fleet', async () => {
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const ctx = await mount({ teamScope: false, dshHome: home })
    const listed = await ctx.tools.get('a2a_teams')?.execute({}, runContext()) as { teams: TeamRow[]; note?: string }
    expect(listed.teams.map(row => row.team).sort()).toEqual(['home-zone', 'home-zone/canvas/ops', 'zone-a', 'zone-a/cargo', 'zone-a/dock', 'zone-b', 'zone-b/hub', 'zone-c'])
    expect(listed.note).toBeUndefined()
    await ctx.fiber.dispose()
  })



  it('status/probe include a peer canvas serving an explicitly joined local handle', async () => {
    const home = tmpHome()
    declareJoined(home, 'agent-1')
    const canvasOnlyPeer: A2aPeerCard = {
      ...signCard({ name: 'peer-b', session: 'peer-host-b', team: 'zone-b', capabilities: { roster: true }, expiresAt: Date.now() + 3_600_000 }, key.privateKey),
      canvasOrg: [{ name: 'shared', team: 'zone-b/canvas/shared', members: ['home-zone/agent-1'] }],
    }
    stubFleet({ 'http://peer-b': canvasOnlyPeer })
    const ctx = await mount({ teamScope: true, dshHome: home })
    await ctx.tools.get('a2a_teams')?.execute({}, runContext())
    const status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as { peers: { url: string }[] }
    expect(status.peers.map(peer => peer.url)).toEqual(['http://peer-b'])
    const probed = await ctx.tools.get('a2a_probe')?.execute({}, runContext()) as { results: { url: string; reachable: boolean; team?: string }[] }
    expect(probed.results).toMatchObject([{ url: 'http://peer-b', reachable: true, team: 'zone-b' }])
    await ctx.fiber.dispose()
  })

  it('does not disclose a same-named remote canvas when its advertised members exclude joined locals', async () => {
    const home = tmpHome()
    declareJoined(home, 'agent-1')
    declareCanvas(home, 'shared', ['agent-1'])
    const collidingPeer: A2aPeerCard = {
      ...signCard({ name: 'peer-b', session: 'peer-host-b', team: 'dsh', capabilities: { roster: true }, expiresAt: Date.now() + 3_600_000 }, key.privateKey),
      canvasOrg: [{ name: 'shared', team: 'dsh/canvas/shared', members: ['dsh/remoteonly'] }],
    }
    stubFleet({ 'http://peer-b': collidingPeer })
    const ctx = await mount({ team: 'dsh', teamScope: true, dshHome: home })
    const status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as { peers: { url: string }[] }
    expect(status.peers).toEqual([])
    const swept = await ctx.tools.get('a2a_probe')?.execute({}, runContext()) as { results: { url: string }[] }
    expect(swept.results).toEqual([])
    const single = await ctx.tools.get('a2a_probe')?.execute({ url: 'http://peer-b' }, runContext()) as { results: { reachable: boolean; error?: string }[] }
    expect(single.results[0]?.reachable).toBe(false)
    expect(single.results[0]?.error).toContain('refused (not probed)')
    await ctx.fiber.dispose()
  })

  it('a2a_status scoped narrows peers to cards serving a joined team; the open plane keeps the fleet', async () => {
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const scoped = await mount({ teamScope: true, dshHome: home })
    const scopedStatus = await scoped.tools.get('a2a_status')?.execute({}, runContext()) as { peers: { url: string }[]; idempotency: unknown }
    expect(scopedStatus.peers.map(peer => peer.url).sort()).toEqual(['http://peer-a', 'http://peer-b'])
    expect(scopedStatus.idempotency).toBeDefined()
    await scoped.fiber.dispose()
    const open = await mount({ teamScope: false, dshHome: tmpHome() })
    const openStatus = await open.tools.get('a2a_status')?.execute({}, runContext()) as { peers: { url: string }[] }
    expect(openStatus.peers.map(peer => peer.url).sort()).toEqual(['http://peer-a', 'http://peer-b', 'http://peer-c'])
    await open.fiber.dispose()
  })

  it('a2a_status scoped: a host that shows up under a second address is one row, at the first look too', async () => {
    stubFleet({ 'http://peer-a': wireCards['http://peer-a']!, 'http://other-name': wireCards['http://peer-a']! })
    const home = tmpHome()
    declareScope(home)
    writeFileSync(join(home, 'a2a', 'peers.json'), JSON.stringify({ peers: [{ url: 'http://other-name', score: 0, seed: false }] }))
    const ctx = await mount({ teamScope: true, dshHome: home, peers: ['http://peer-a'] })
    for (const look of ['the first look', 'the second']) {
      expect((await ctx.tools.get('a2a_status')!.execute({}, runContext()) as { peers: unknown[] }).peers, look).toStrictEqual([{ url: 'http://peer-a', score: expect.any(Number) }])
    }
    await ctx.fiber.dispose()
  })

  it('a2a_probe scoped sweeps serving peers only; the open plane probes the fleet', async () => {
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const scoped = await mount({ teamScope: true, dshHome: home })
    const swept = await scoped.tools.get('a2a_probe')?.execute({}, runContext()) as { results: { url: string; reachable: boolean }[] }
    expect(swept.results.map(row => row.url).sort()).toEqual(['http://peer-a', 'http://peer-b'])
    expect(swept.results.every(row => row.reachable)).toBe(true)
    await scoped.fiber.dispose()
    const open = await mount({ teamScope: false, dshHome: tmpHome() })
    const fleet = await open.tools.get('a2a_probe')?.execute({}, runContext()) as { results: { url: string }[] }
    expect(fleet.results.map(row => row.url).sort()).toEqual(['http://peer-a', 'http://peer-b', 'http://peer-c'])
    await open.fiber.dispose()
  })

  it('a2a_probe scoped refuses a single URL that cannot prove service; a serving URL is probed', async () => {
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const ctx = await mount({ teamScope: true, dshHome: home })
    const refused = await ctx.tools.get('a2a_probe')?.execute({ url: 'http://peer-c' }, runContext()) as { results: { url: string; reachable: boolean; error?: string }[] }
    expect(refused.results).toHaveLength(1)
    expect(refused.results[0]?.reachable).toBe(false)
    expect(refused.results[0]?.error).toContain('refused (not probed)')
    const allowed = await ctx.tools.get('a2a_probe')?.execute({ url: 'http://peer-a' }, runContext()) as { results: { url: string; reachable: boolean; team?: string }[] }
    expect(allowed.results[0]?.reachable).toBe(true)
    expect(allowed.results[0]?.team).toBe('zone-a')
    await ctx.fiber.dispose()
  })

  it('a2a_probe scoped: a was-serving-but-down URL gets the normal down report, not a refusal', async () => {
    // Round 1: peer-a up — its card lands in the cache and proves service.
    stubFleet()
    const home = tmpHome()
    declareScope(home)
    const ctx = await mount({ teamScope: true, dshHome: home })
    const warm = await ctx.tools.get('a2a_probe')?.execute({ url: 'http://peer-a' }, runContext()) as { results: { reachable: boolean }[] }
    expect(warm.results[0]?.reachable).toBe(true)
    // Round 2: peer-a down (card TTL still warm — negative fetch fails) —
    // the stale card keeps the probe legitimate and the report names the
    // down state instead of a policy refusal.
    vi.stubGlobal('fetch', (url: string, init?: { method?: string }) => {
      if (String(url).startsWith('http://peer-a') && (init?.method ?? 'GET') === 'GET') return Promise.reject(new Error('connection reset by peer'))
      if ((init?.method ?? 'GET') !== 'GET') return Promise.reject(new Error('unexpected method'))
      return Promise.reject(new Error('unreachable'))
    })
    const probed = await ctx.tools.get('a2a_probe')?.execute({ url: 'http://peer-a' }, runContext()) as { results: { reachable: boolean; error?: string }[] }
    expect(probed.results[0]?.reachable).toBe(false)
    expect(probed.results[0]?.error).toContain('unreachable')
    expect(probed.results[0]?.error ?? '').not.toContain('refused')
    await ctx.fiber.dispose()
  })

  /**
   * R4 (review 66abc2cf on 5ff78ed): activity / inFlight narrowing
   * assertions — and the M2 regression pin: a teamless host must still
   * see traffic addressed to its own process-team face (pre-fix, the
   * `joined.size > 0` gate self-blinded exactly those rows).
   */
  describe('activity and inFlight narrowing (R4)', () => {
    interface StatusShape {
      peers: { url: string }[]
      inFlight: { team: string; peer: string }[]
      activity: { dir: string; team: string; peer: string; ok: boolean }[]
    }

    /** Mount with the HTTP face plus one live session node, so inbound
     * /a2a/direct traffic steers and lands in the activity ring. */
    async function mountHttp(teamScope: boolean, home: string): Promise<{ ctx: Context; port: number }> {
      mkdirSync(join(home, 'a2a'), { recursive: true })
      writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(FakeAgentsService)
      ctx.provide('sessionPersistence', { list: async () => [{ header: { id: SessionId('agent-1') } }] } as never)
      apply(ctx, makeConfig({ announce: true, peers: ['http://peer-a'], dshHome: home, teamScope }))
      const agents = ctx.get('agents') as unknown as FakeAgentsService
      const live = { id: SessionId('agent-1'), session: { events: [] }, steer: vi.fn() }
      agents.agent = live
      ctx.emit('agent/created', { agent: live })
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      return { ctx, port }
    }

    it('teamless host keeps its own-face inbound activity while foreign outbound is withheld (M2 pin)', async () => {
      stubFleet()
      const { ctx, port } = await mountHttp(true, tmpHome())
      // Inbound delivery to this host's own process team (fails delivery —
      // no initiator — but the attempt is host-internal traffic). Delivery
      // is async past the 202, so poll until the row lands.
      await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        body: JSON.stringify({ team: 'home-zone', message: 'probe', caller_session: 'zone-x/deadbeef12', wait: false }),
      })
      // Outbound attempt to a foreign team — remote dial fails (stub rejects
      // POST) but the activity row is out of scope on a teamless host.
      await ctx.tools.get('a2a_route')?.execute({ team: 'zone-a/dock', message: 'probe-out', async: true }, runContext()).catch(() => undefined)
      let status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as StatusShape
      const deadline = Date.now() + 3_000
      while (!status.activity.some(entry => entry.dir === 'in' && entry.team === 'home-zone') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
        status = await ctx.tools.get('a2a_status')?.execute({}, runContext()) as StatusShape
      }
      expect(status.activity.some(entry => entry.dir === 'in' && entry.team === 'home-zone')).toBe(true)
      expect(status.activity.some(entry => entry.team === 'zone-a/dock')).toBe(false)
      await ctx.fiber.dispose()
    })

    it('in-flight rows narrow to scope: a hung foreign dial shows on the open plane only', async () => {
      let dialed = false
      const realFetch = globalThis.fetch
      vi.stubGlobal('fetch', (url: string, init?: { method?: string; signal?: AbortSignal }) => {
        const target = String(url)
        if (target.startsWith('http://127.0.0.1') || target.startsWith('http://localhost')) return realFetch(target, init)
        if ((init?.method ?? 'GET') === 'GET') {
          const card = wireCards['http://peer-a']
          if (target.startsWith('http://peer-a')) return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(card) } as unknown as Response)
          return Promise.reject(new Error('unreachable'))
        }
        // The dial hangs until the test aborts it.
        dialed = true
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) })
        })
      })
      const scoped = await mountHttp(true, tmpHome())
      const scopedCtl = new AbortController()
      const scopedRoute = scoped.ctx.tools.get('a2a_route')?.execute({ team: 'zone-a/dock', message: 'probe', async: true }, { signal: scopedCtl.signal } as { signal: AbortSignal }) as Promise<unknown>
      const deadline = Date.now() + 3_000
      while (!dialed && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
      expect(dialed).toBe(true)
      const scopedStatus = await scoped.ctx.tools.get('a2a_status')?.execute({}, runContext()) as StatusShape
      expect(scopedStatus.inFlight.some(entry => entry.team === 'zone-a/dock')).toBe(false)
      scopedCtl.abort()
      await scopedRoute.catch(() => undefined)
      await scoped.ctx.fiber.dispose()

      dialed = false
      const open = await mountHttp(false, tmpHome())
      const openCtl = new AbortController()
      const openRoute = open.ctx.tools.get('a2a_route')?.execute({ team: 'zone-a/dock', message: 'probe', async: true }, { signal: openCtl.signal } as { signal: AbortSignal }) as Promise<unknown>
      const deadline2 = Date.now() + 3_000
      while (!dialed && Date.now() < deadline2) await new Promise(resolve => setTimeout(resolve, 25))
      expect(dialed).toBe(true)
      const openStatus = await open.ctx.tools.get('a2a_status')?.execute({}, runContext()) as StatusShape
      expect(openStatus.inFlight.some(entry => entry.team === 'zone-a/dock' && entry.peer === 'http://peer-a')).toBe(true)
      openCtl.abort()
      await openRoute.catch(() => undefined)
      await open.ctx.fiber.dispose()
    })
  })

  describe('scope follow-up G2/G4 (review artifact 688c0354d3 v2)', () => {
    it('G2: scoped a2a_status keeps the host-synthetic log-face rows (real-driven)', async () => {
    const home = tmpHome()
    // This one test needs the real HTTP face: mount WITH a WebServer so the
    // /a2a/log route exists and records the host-synthetic activity rows.
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    apply(ctx, makeConfig({ teamScope: true, dshHome: home }))
    const port = (ctx as unknown as { webServer: { port: number } }).webServer.port
    stubFleet()
    // Drive the /a2a/log face twice: an admitted caller (activity row
    // dir=in team='log' peer=caller) and an anonymous pass (gate off in
    // this harness) — both are host-synthetic face telemetry.
    await fetch(`http://127.0.0.1:${String(port)}/a2a/log?caller_session=home-zone`)
    await fetch(`http://127.0.0.1:${String(port)}/a2a/log`)
    const status = await ctx.tools.get('a2a_status')!.execute({}, runContext()) as { activity: Array<{ dir: string; team: string; peer: string; ok: boolean }> }
    const logRows = status.activity.filter(entry => entry.team === 'log')
    expect(logRows.length).toBe(2)
    expect(logRows.some(entry => entry.peer === 'home-zone' && entry.ok)).toBe(true)
    // The control: nothing about the pass-through widens real fleet rows —
    // with zero roster and zero canvas the peers list stays empty.
    expect((status.peers as unknown[]).length).toBe(0)
    await ctx.fiber.dispose()
  })

  it('G4: canvas membership widens the scope — the canvas remote teammate becomes visible', async () => {
    const home = tmpHome()
    mkdirSync(join(home, 'a2a'), { recursive: true })
    // Local member agent-1 (no roster declaration at all) + the remote
    // handle peer-b publishes (zone-b/hub). Canvas is the ONLY join intent.
    writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'ops', members: ['agent-1', 'zone-b/hub'] }] }))
    const ctx = await mount({ teamScope: true, dshHome: home })
    stubFleet()
    // a2a_teams: peer-b's hub row serves a scope member handle — visible;
    // peer-a and the legacy peer-c stay withheld.
    const listed = await ctx.tools.get('a2a_teams')!.execute({}, runContext()) as { teams: TeamRow[]; note: string }
    expect(listed.teams.some(row => row.team === 'zone-b/hub')).toBe(true)
    expect(listed.teams.some(row => row.team === 'zone-a/cargo')).toBe(false)
    expect(listed.teams.some(row => row.team === 'zone-c')).toBe(false)
    // a2a_status: the same card serves the scope, so the peer is visible.
    const status = await ctx.tools.get('a2a_status')!.execute({}, runContext()) as { peers: Array<{ url: string }> }
    expect(status.peers.map(peer => peer.url)).toEqual(['http://peer-b'])
    await ctx.fiber.dispose()
  })

  it('G4 live pin: canvas local-member conversion admits the local session handle — its own inbound activity survives scope (real-driven)', async () => {
    // n2 (review round PR #108): the LOCAL id→handle conversion branch in
    // joinedTeamScope (`${config.team}/${id8(member)}`) had only a static
    // shape assertion. This pin drives a REAL inbound delivery addressed to
    // the local session-team handle through the full path: canvas ops lists
    // local member agent-1 → scope ∋ home-zone/agent-1 → the inbound
    // activity row (team=home-zone/agent-1) survives scoping. Control: a
    // home without the canvas withholds the same row.
    const mountScoped = async (withCanvas: boolean): Promise<{ ctx: Context; port: number }> => {
      const home = tmpHome()
      mkdirSync(join(home, 'a2a'), { recursive: true })
      if (withCanvas) writeFileSync(join(home, 'a2a', 'canvas.json'), JSON.stringify({ teams: [{ name: 'ops', members: ['agent-1'] }] }))
      writeFileSync(join(home, 'a2a', 'joined.json'), JSON.stringify({ sessions: ['agent-1'] }))
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(TimerService)
      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
      await ctx.plugin(FakeAgentsService)
      ctx.provide('sessionPersistence', { list: async () => [{ header: { id: SessionId('agent-1') } }] } as never)
      apply(ctx, makeConfig({ announce: true, dshHome: home, teamScope: true }))
      const agents = ctx.get('agents') as unknown as FakeAgentsService
      const live = { id: SessionId('agent-1'), session: { events: [] }, steer: vi.fn() }
      agents.agent = live
      ctx.emit('agent/created', { agent: live })
      // Wake face stub: session-team deliveries (team=home-zone/agent-1)
      // resolve the cold joined session through sessionController.resolveAgent.
      ctx.provide('sessionController', { resolveAgent: async () => agents.agent } as never)
      const port = (ctx as unknown as { webServer: WebServer }).webServer.port
      return { ctx, port }
    }
    const inbound = async (port: number): Promise<void> => {
      await globalThis.fetch(`http://127.0.0.1:${String(port)}/a2a/direct`, {
        method: 'POST',
        body: JSON.stringify({ team: 'home-zone/agent-1', message: 'live pin', caller_session: 'ops-caller', wait: false }),
      })
    }

    // With canvas: the local handle is in scope — the row survives.
    const withCanvas = await mountScoped(true)
    await inbound(withCanvas.port)
    let statusWith = await withCanvas.ctx.tools.get('a2a_status')!.execute({}, runContext()) as { activity: { dir: string; team: string }[] }
    const deadline = Date.now() + 3_000
    while (!statusWith.activity.some(entry => entry.team === 'home-zone/agent-1') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
      statusWith = await withCanvas.ctx.tools.get('a2a_status')!.execute({}, runContext()) as typeof statusWith
    }
    expect(statusWith.activity.some(entry => entry.team === 'home-zone/agent-1')).toBe(true)
    await withCanvas.ctx.fiber.dispose()


    // Control: no canvas → the same inbound row is out of scope.
    const withoutCanvas = await mountScoped(false)
    await inbound(withoutCanvas.port)
    const statusWithout = await withoutCanvas.ctx.tools.get('a2a_status')!.execute({}, runContext()) as { activity: { dir: string; team: string }[] }
    expect(statusWithout.activity.some(entry => entry.team === 'home-zone/agent-1')).toBe(false)
    await withoutCanvas.ctx.fiber.dispose()
  })
  })
})
