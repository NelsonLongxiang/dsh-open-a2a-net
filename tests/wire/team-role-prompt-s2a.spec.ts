// @vitest-environment node
/**
 * #961 S2a wire telemetry: `GET /__dsh_a2a/state` exposes read-only `teamRolePrompt` metrics
 * and live team-session `providerCache` usage in both Arm A (`superagentTeamRoleInPrompt: false`,
 * without registering any systemPrompt section) and Arm B (`superagentTeamRoleInPrompt: true`),
 * and omits it when `superagent: false`.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../src/superagent/host/ygl-home.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/superagent/host/ygl-home.ts')>(),
  ensureTeamYglHome: async () => 'present',
  ensureTeamYglProject: async () => 'present',
  startWhenYglKnown: () => () => {},
}))
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CanvasStore } from '../../src/canvas-store.ts'
import { JoinedSessions } from '../../src/joined-store.ts'
import { apply, type Config } from '../../src/index.ts'
import { SuperagentHost } from '../../src/superagent/host/index.ts'
import { TEAM_ROLE_SECTION_NAME, type TeamRolePromptStateView } from '../../src/superagent/host/team-role-prompt.ts'

class FakeAgents extends Service {
  readonly agents: Agent[] = []
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.agents] }
  get(id: Agent['id']): Agent | undefined { return this.agents.find(a => a.id === id) }
}

const ROUTER_ID = 'session-96100001-router'
const MEMBER_ID = 'session-96100002-member'
const OUTSIDER_ID = 'session-96100003-outsider'

function makeAgent(id: string, events: readonly unknown[]): Agent {
  return {
    id: SessionId(id),
    status: 'idle',
    session: { snapshotEvents: () => events, events },
    inbox: { nextTurn: [], nextStep: [], remove: () => false, append: () => {} },
    followup: vi.fn(),
    steer: vi.fn(),
  } as unknown as Agent
}

async function seedPrimaryTeam(home: string): Promise<void> {
  const joined = new JoinedSessions(join(home, 'a2a', 'joined.json'))
  joined.add(ROUTER_ID)
  joined.add(MEMBER_ID)
  const canvas = new CanvasStore(join(home, 'a2a', 'canvas.json'))
  expect(canvas.create('ops')).toBe('ops')
  canvas.addMember('ops', ROUTER_ID)
  canvas.addMember('ops', MEMBER_ID)
  const host = new SuperagentHost({
    home: join(home, 'a2a'),
    canvasTeam: name => (name === 'ops' ? { local: [ROUTER_ID, MEMBER_ID], remote: [] } : undefined),
    logger: { info: () => {}, warn: () => {} },
    deliverToSession: () => true,
    interval: () => () => {},
  })
  expect(host.saveSettings(
    {
      canvas: 'ops',
      router: ROUTER_ID,
      acceptMode: 'auto',
      rules: [{ name: 'take-docs', text: 'Accept docs work', enabled: true }],
      dispatch: 'Route docs to Alice.',
      profiles: {
        [MEMBER_ID]: {
          role: 'Docs engineer',
          rules: [{ name: 'docs-only', text: 'Only docs repo', enabled: true }],
        },
      },
      repos: { [MEMBER_ID]: 'acme/docs' },
      sources: { workbench: true, a2a: false },
    },
    () => true,
    id => (id === ROUTER_ID ? 'superagent-router' : 'superagent-member'),
  )).toMatchObject({ ok: true })
  await host.stop()
}

interface Mounted { ctx: Context; agents: FakeAgents; port: number; dispose: () => Promise<void> }

async function mount(opts: { superagent: boolean; superagentTeamRoleInPrompt: boolean }): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = new FakeAgents(ctx)
  const home = mkdtempSync(join(tmpdir(), 'a2a-team-role-s2a-'))
  await seedPrimaryTeam(home)
  apply(ctx, {
    apiKey: '',
    originClaimWindow: true,
    session: 's2a-961',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 's2a node',
    peers: [],
    delegates: [],
    sessionNodes: true,
    wakeJoinedOnBoot: false,
    wakeReconcile: false,
    wakePrewarmDelayMs: 0,
    wakePrewarmQuietMs: 0,
    wakeBootStaggerMs: 3_000,
    stateColdRowsTtlMs: 5_000,
    cardCacheTtlMs: 60_000,
    cardCacheNegativeTtlMs: 30_000,
    remoteRowsTtlMs: 15_000,
    dshHome: home,
    cardTtlMs: 172_800_000,
    superagent: opts.superagent,
    superagentTeamRoleInPrompt: opts.superagentTeamRoleInPrompt,
  } satisfies Config)
  return { ctx, agents, port: (ctx as unknown as { webServer: WebServer }).webServer.port, dispose: async () => { await ctx.fiber.dispose() } }
}

const mounted: Array<() => Promise<void>> = []
afterEach(async () => {
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
})

const addLive = (m: Mounted, agent: Agent): void => {
  m.agents.agents.push(agent)
  m.ctx.emit('agent/created', { agent })
}

const readState = async (port: number): Promise<{ teamRolePrompt?: TeamRolePromptStateView }> =>
  (await (await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json()) as { teamRolePrompt?: TeamRolePromptStateView }

describe('#961 S2a: GET /__dsh_a2a/state teamRolePrompt telemetry', () => {
  it('Arm A (flag off): registers no a2a:team-role section yet reports providerCache from live team sessions only', async () => {
    const m = await mount({ superagent: true, superagentTeamRoleInPrompt: false })
    mounted.push(m.dispose)
    const member = makeAgent(MEMBER_ID, [
      { type: 'assistant/message', data: { usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 200 } } },
    ])
    const outsider = makeAgent(OUTSIDER_ID, [
      { type: 'assistant/message', data: { usage: { inputTokens: 9999, outputTokens: 999, cacheReadTokens: 8888, cacheWriteTokens: 777 } } },
    ])
    addLive(m, member)
    addLive(m, outsider)

    const prompt = await m.ctx.systemPrompt.assemble({ agent: member })
    expect(prompt.sections.some(s => s.name === TEAM_ROLE_SECTION_NAME)).toBe(false)
    expect(renderPrompt(prompt)).not.toContain('your role: Docs engineer')

    const state = await readState(m.port)
    expect(state.teamRolePrompt).toEqual({
      enabled: false,
      hits: 0,
      misses: 0,
      errors: 0,
      notAssembled: 0,
      fallbacks: 0,
      cacheSize: 0,
      lastAssembledAt: null,
      providerCache: {
        sessionsScanned: 1,
        assistantSteps: 1,
        usageReportedSteps: 1,
        cacheReportedSteps: 1,
        inputTokens: 1000,
        outputTokens: 50,
        cacheReadTokens: 800,
        cacheWriteTokens: 200,
      },
    })
  })

  it('Arm B (flag on): registers a2a:team-role, tracks hits/misses/cacheSize/lastAssembledAt, and rolls up live team providerCache', async () => {
    const m = await mount({ superagent: true, superagentTeamRoleInPrompt: true })
    mounted.push(m.dispose)
    const member = makeAgent(MEMBER_ID, [
      { type: 'assistant/message', data: { usage: { inputTokens: 600, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 500 } } },
      { type: 'assistant/message', data: { usage: { inputTokens: 620, outputTokens: 45, cacheReadTokens: 500, cacheWriteTokens: 100 } } },
    ])
    addLive(m, member)

    const first = await m.ctx.systemPrompt.assemble({ agent: member })
    expect(first.sections.some(s => s.name === TEAM_ROLE_SECTION_NAME)).toBe(true)
    expect(renderPrompt(first)).toContain('your role: Docs engineer')
    const second = await m.ctx.systemPrompt.assemble({ agent: member })
    expect(renderPrompt(second)).toContain('your role: Docs engineer')

    const state = await readState(m.port)
    expect(state.teamRolePrompt).toBeDefined()
    expect(state.teamRolePrompt).toMatchObject({
      enabled: true,
      hits: 1,
      misses: 1,
      errors: 0,
      notAssembled: 0,
      fallbacks: 0,
      cacheSize: 1,
      providerCache: {
        sessionsScanned: 1,
        assistantSteps: 2,
        usageReportedSteps: 2,
        cacheReportedSteps: 2,
        inputTokens: 1220,
        outputTokens: 85,
        cacheReadTokens: 500,
        cacheWriteTokens: 600,
      },
    })
    expect(typeof state.teamRolePrompt?.lastAssembledAt).toBe('number')
  })

  it('omits teamRolePrompt from state when superagent is disabled', async () => {
    const m = await mount({ superagent: false, superagentTeamRoleInPrompt: false })
    mounted.push(m.dispose)
    const state = await readState(m.port)
    expect(state.teamRolePrompt).toBeUndefined()
  })
})
