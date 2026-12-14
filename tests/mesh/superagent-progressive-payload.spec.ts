// @vitest-environment node
/**
 * #909 S4w acceptance on the real plugin wiring (ADR §4.3 items 1–3 and 6): the same host twice, switch off and on, and for
 * each kind of session the tool list its model is actually offered. Also the session mark a root call leaves (§2.3 B1-1).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'
import { ASSISTANT_TOOLS } from '../../src/superagent/host/role-tools.ts'
import { A2A_BUDGETS, A2A_TOOL_MANIFEST } from '../../src/superagent/host/tool-manifest.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

const SESSIONS = {
  router: 'session-a9090000aaaa0001', member: 'session-b9090000bbbb0002', observer: 'session-c9090000cccc0003',
  builder: 'session-d9090000dddd0004', assistant: 'session-e9090000eeee0005', plain: 'session-f9090000ffff0006',
} as const
type Kind = keyof typeof SESSIONS
const KINDS = Object.keys(SESSIONS) as Kind[]
const PRESETS: Partial<Record<Kind, string>> = { builder: 'superagent-builder', assistant: 'personal-assistant', observer: 'superagent-observer' }
/** Tools of other plugins and the host: the switch must leave them alone. */
const OTHERS = ['bash', 'read', 'schedule_list']

interface Offered { readonly name: string; readonly description: string; readonly parameters: unknown }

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
  inspectCompositions(agentCtx: unknown): ReadonlyArray<{ id: string }> { const id = this.presets.get(agentCtx); return id === undefined ? [] : [{ id }] }
}

interface Seen { readonly offered: Record<Kind, Offered[]>; readonly taintedVia: Partial<Record<Kind, string>> }

/** Results handed to the host's `tools/post-execute` listener, as the tool runtime hands them: who called, by which name. */
const CALLS: ReadonlyArray<readonly [Kind, string, unknown, unknown]> = [
  ['member', 'a2a', { domain: 'network', action: 'teams' }, { ok: true, teams: [{ local: false }] }],
  ['observer', 'a2a', { domain: 'network', action: 'teams' }, { ok: true, teams: [{ local: true }] }],
  ['plain', 'a2a', { action: 'help' }, { ok: true, teams: [{ local: false }] }],
]

async function host(progressive: boolean): Promise<Seen> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(ManyAgents)
  await ctx.plugin(MockGuiConnection)
  await ctx.plugin(MockPresets)
  const presets = ctx.get('agentPresets') as unknown as MockPresets
  for (const name of OTHERS) {
    ctx.tools.register(defineTool({ name, description: `the host's own ${name}`, parameters: {}, output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: name }] }, execute: async () => ({ ok: true }) } as never))
  }
  const agents = ctx.get('agents') as unknown as ManyAgents
  const presetKey = {}
  createScope(ctx, presetKey)
  const made = {} as Record<Kind, Agent>
  for (const kind of KINDS) {
    const id = SESSIONS[kind], cwd = mkdtempSync(join(tmpdir(), `a2a-ws-${kind}-`))
    const agent = { id: SessionId(id), cwd, session: { id: SessionId(id), events: [] as unknown[], title: kind, header: { cwd } }, inbox: { nextTurn: [], nextStep: [] }, followup(): void {}, steer(): void {} } as Record<string, unknown>
    const scope = createScope(ctx, agent, { parent: presetKey })
    agent.ctx = Object.create(scope.ctx, { tools: { value: scope.ctx.get('tools') } }) as Context
    if (PRESETS[kind] !== undefined) presets.presets.set(agent.ctx, PRESETS[kind]!)
    made[kind] = agent as unknown as Agent
  }
  const dshHome = tmpHome()
  const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: { port: number } }).webServer.port)}`
  apply(ctx, {
    apiKey: 'secret-control-key', session: 'host-909', team: 'dsh', originClaimUrl: baseUrl, routeTimeoutMs: 5_000, flushTimeoutMs: 300_000,
    announce: true, cardTtlMs: 172_800_000, agentName: 'sa-909', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false,
    dshHome, superagent: true, superagentProgressiveDisclosure: progressive,
  } as unknown as Config)
  const post = async (path: string, body: unknown) => {
    const res = await fetch(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...mockGuiLogin(), 'x-a2a-api-key': 'secret-control-key' }, body: JSON.stringify(body) })
    return await res.json() as Record<string, any>
  }
  try {
    // Sessions appear once the plugin has registered everything, so no restriction is made from a half-built catalogue.
    for (const kind of KINDS) { agents.map.set(SESSIONS[kind], made[kind]); ctx.emit('agent/created', { agent: made[kind] }) }
    const team = [SESSIONS.router, SESSIONS.member, SESSIONS.observer]
    for (const id of team) expect(await post('/__dsh_a2a/join', { id })).toMatchObject({ id })
    for (const id of team) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
    const set = await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: SESSIONS.router } })
    expect(set.ok, JSON.stringify(set)).toBe(true)
    // A turn start is when the host brings a session's visible tools in line with its role.
    for (const kind of KINDS) ctx.emit('agent/created', { agent: made[kind] })
    await new Promise(resolve => setTimeout(resolve, 100))
    const out = {} as Record<Kind, Offered[]>
    for (const kind of KINDS) out[kind] = ctx.tools.schemas(made[kind] as unknown as object).map(t => ({ name: t.name, description: t.description, parameters: (t as { parameters?: unknown }).parameters }))
    for (const [kind, name, args, value] of CALLS) {
      await ctx.waterfall('tools/post-execute' as never, ...([{ callId: `c-${kind}`, name, arguments: args, agent: made[kind] }, { isError: false, value }, () => Promise.resolve({ kind: 'accept' })] as never[]))
    }
    const file = join(dshHome, 'a2a', 'node-taint.json')
    const rows = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { sessions: Array<{ session: string; via: string }> }).sessions : []
    const taintedVia = Object.fromEntries(CALLS.flatMap(([kind]) => rows.filter(r => r.session === SESSIONS[kind]).map(r => [kind, r.via])))
    return { offered: out, taintedVia }
  } finally { await ctx.fiber.dispose() }
}

const OURS = new Set<string>([...A2A_TOOL_MANIFEST.map(e => e.legacyName), 'a2a_host_quiet', 'a2a'])
const ours = (list: Offered[]): Offered[] => list.filter(t => OURS.has(t.name))
const others = (list: Offered[]): Offered[] => list.filter(t => !OURS.has(t.name))
const names = (list: Offered[]): string[] => list.map(t => t.name).sort()
const chars = (list: Offered[]): number => list.reduce((n, t) => n + [...t.description].length, 0)
const bytes = (list: Offered[]): number => list.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0)
const hasRoot = (list: Offered[]): boolean => list.some(t => t.name === 'a2a')
const pilot = (name: string): boolean => /^a2a_ticket_(read|report|ack|handback|request|note)$|^superagent_blueprint_(propose|apply|withdraw)$/.test(name)

let off: Record<Kind, Offered[]>
let on: Record<Kind, Offered[]>
let tainted: Seen['taintedVia']

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
afterEach(() => { vi.unstubAllGlobals() })

describe('#909 S4w: what each kind of session is offered, switch off and on', () => {
  beforeAll(async () => {
    vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
    off = (await host(false)).offered
    const switched = await host(true)
    on = switched.offered
    tainted = switched.taintedVia
  }, 60_000)

  it('the fixture really restricts by role, so the numbers below mean something', () => {
    expect(names(off.router)).toContain('superagent_route')
    expect(names(off.router)).not.toContain('bash')
    expect(names(off.member)).toEqual(expect.arrayContaining(['a2a_ticket_report', 'bash']))
    expect(names(off.member)).not.toContain('superagent_route')
    expect(names(off.observer)).toContain('a2a_ticket_note')
    expect(names(off.builder)).toContain('superagent_blueprint_propose')
    expect(names(off.assistant)).toContain('a2a_whoami')
    expect(names(off.plain)).not.toContain('a2a_ticket_report')
    for (const kind of KINDS) expect(hasRoot(off[kind]), kind).toBe(false)
  })

  it('marks the session that called through the root as the legacy tool it resolves to would', () => {
    expect(tainted).toEqual({ member: 'a2a-teams' })
  })

  it('only adds the root: no other tool appears or goes, for anyone', () => {
    for (const kind of KINDS) {
      expect(names(on[kind]).filter(n => n !== 'a2a'), kind).toEqual(names(off[kind]))
      expect(ours(on[kind]).length, kind).toBeLessThanOrEqual(ours(off[kind]).length + 1)
      expect(others(on[kind]), kind).toEqual(others(off[kind]))
    }
    expect(Object.fromEntries(KINDS.map(k => [k, hasRoot(on[k])]))).toEqual({ router: true, member: true, observer: true, builder: true, assistant: false, plain: true })
  })

  it('keeps the root within its budgets', () => {
    const root = on.member.find(t => t.name === 'a2a')!
    expect([...root.description].length).toBeLessThanOrEqual(A2A_BUDGETS.rootDescriptionChars)
    expect(Buffer.byteLength(JSON.stringify(root))).toBeLessThanOrEqual(A2A_BUDGETS.rootDefinitionBytes)
  })

  it('cuts the two pilots\' long descriptions by at least 80%', () => {
    for (const kind of ['member', 'observer', 'builder'] as const) {
      const before = chars(off[kind].filter(t => pilot(t.name)))
      expect(before, kind).toBeGreaterThan(0)
      expect(chars(on[kind].filter(t => pilot(t.name))), kind).toBeLessThanOrEqual(before * 0.2)
    }
    const builderRead = (name: string): boolean => name === 'superagent_org_read' || name === 'superagent_rule_templates' || name === 'superagent_net_doctor'
    const beforeRead = chars(off.builder.filter(t => builderRead(t.name)))
    const afterRead = chars(on.builder.filter(t => builderRead(t.name)))
    expect(beforeRead).toBeGreaterThan(0)
    expect(afterRead).toBeLessThanOrEqual(beforeRead * 0.2)
    for (const t of on.builder.filter(x => builderRead(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a builder/'), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    const cardTools = (name: string): boolean => name === 'a2a_card_cast' || name === 'a2a_card_draft' || name === 'a2a_card_queue'
    const beforeCard = chars(off.observer.filter(t => cardTools(t.name)))
    const afterCard = chars(on.observer.filter(t => cardTools(t.name)))
    expect(beforeCard).toBeGreaterThan(0)
    expect(afterCard).toBeLessThanOrEqual(beforeCard * 0.2)
    for (const t of on.observer.filter(x => cardTools(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a card/'), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    const memberRules = (name: string): boolean => name === 'a2a_member_rules_propose' || name === 'a2a_member_rules_apply'
    for (const kind of ['member', 'observer'] as const) {
      const beforeMember = chars(off[kind].filter(t => memberRules(t.name)))
      const afterMember = chars(on[kind].filter(t => memberRules(t.name)))
      expect(beforeMember, kind).toBeGreaterThan(0)
      expect(afterMember, kind).toBeLessThan(beforeMember)
      for (const t of on[kind].filter(x => memberRules(x.name))) {
        expect(t.description.startsWith('Legacy alias: a2a member/'), `${kind}:${t.name}`).toBe(true)
        expect(t.description.length, `${kind}:${t.name}`).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      }
    }
    const routerTeamTool = (name: string): boolean => /^superagent_(split|route|read|reply|note|status|request|assign|rules_propose|rules_apply|decision_propose)$|^a2a_tool_request$/.test(name)
    const beforeRouter = chars(off.router.filter(t => routerTeamTool(t.name)))
    const afterRouter = chars(on.router.filter(t => routerTeamTool(t.name)))
    expect(beforeRouter).toBeGreaterThan(0)
    expect(afterRouter).toBeLessThanOrEqual(beforeRouter * 0.2)
    for (const t of on.router.filter(x => routerTeamTool(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a '), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    const builderIssue = (name: string): boolean => name === 'superagent_issue_propose' || name === 'superagent_issue_file'
    const beforeIssue = chars(off.builder.filter(t => builderIssue(t.name)))
    const afterIssue = chars(on.builder.filter(t => builderIssue(t.name)))
    expect(beforeIssue).toBeGreaterThan(0)
    expect(afterIssue).toBeLessThanOrEqual(beforeIssue * 0.25)
    for (const t of on.builder.filter(x => builderIssue(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a builder/'), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    const s3CoreNetFile = (name: string): boolean => /^a2a_(task_read|exposure|report|file_fetch|file_grants|file_revoke)$/.test(name)
    for (const kind of ['member', 'observer', 'plain'] as const) {
      const beforeCore = chars(off[kind].filter(t => s3CoreNetFile(t.name)))
      const afterCore = chars(on[kind].filter(t => s3CoreNetFile(t.name)))
      expect(beforeCore, kind).toBeGreaterThan(0)
      expect(afterCore, kind).toBeLessThanOrEqual(beforeCore * 0.2)
      for (const t of on[kind].filter(x => s3CoreNetFile(x.name))) {
        expect(t.description.startsWith('Legacy alias: a2a '), `${kind}:${t.name}`).toBe(true)
        expect(t.description.length, `${kind}:${t.name}`).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
      }
    }
    // S3h: non-superagent s5-high-risk send tools (`a2a_route`, `a2a_file_send`) carry their compact aliases on plain sessions.
    const s3hSend = (name: string): boolean => name === 'a2a_route' || name === 'a2a_file_send'
    const beforeSend = chars(off.plain.filter(t => s3hSend(t.name)))
    const afterSend = chars(on.plain.filter(t => s3hSend(t.name)))
    expect(beforeSend).toBeGreaterThan(0)
    expect(afterSend).toBeLessThanOrEqual(beforeSend * 0.2)
    for (const t of on.plain.filter(x => s3hSend(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a '), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
    // S3i (#1361, already merged into next/0.8): superagent s5-high-risk tools carry their compact aliases on observer sessions (48/48 complete).
    const s3iDecisionOutbound = (name: string): boolean => name === 'a2a_decision_propose' || name === 'a2a_decision_decide' || name === 'a2a_outbound_request'
    const beforeDecisionOutbound = chars(off.observer.filter(t => s3iDecisionOutbound(t.name)))
    const afterDecisionOutbound = chars(on.observer.filter(t => s3iDecisionOutbound(t.name)))
    expect(beforeDecisionOutbound).toBeGreaterThan(0)
    expect(afterDecisionOutbound).toBeLessThanOrEqual(beforeDecisionOutbound * 0.2)
    for (const t of on.observer.filter(x => s3iDecisionOutbound(x.name))) {
      expect(t.description.startsWith('Legacy alias: a2a '), t.name).toBe(true)
      expect(t.description.length, t.name).toBeLessThanOrEqual(A2A_BUDGETS.legacyAliasChars)
    }
  })
  it('a session that gets the root pays less in total, definitions included; one that does not pays no more', () => {
    for (const kind of KINDS) {
      if (hasRoot(on[kind])) expect(bytes(ours(on[kind])), kind).toBeLessThan(bytes(ours(off[kind])))
      else expect(bytes(ours(on[kind])), kind).toBeLessThanOrEqual(bytes(ours(off[kind])))
    }
  })

  it('never turns a tool a rootless session may call into a pointer to the root it lacks', () => {
    const mayCall = { assistant: ASSISTANT_TOOLS }
    expect(KINDS.filter(k => !hasRoot(on[k]))).toEqual(Object.keys(mayCall))
    for (const [kind, allowed] of Object.entries(mayCall) as Array<[Kind, readonly string[]]>) {
      const callable = on[kind].filter(t => OURS.has(t.name) && allowed.includes(t.name))
      expect(names(callable), kind).toContain('a2a_whoami')
      expect(callable.filter(t => t.description.startsWith('Legacy alias:')).map(t => t.name), kind).toEqual([])
    }
  })
})
