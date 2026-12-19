// @vitest-environment node
/**
 * #931: a read that hands over text from a seat holding outside content passes the host's session mark to the reader.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
import { sessionSource } from '../../src/node-self.ts'
import { MEMBER_PRESET, OBSERVER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

const ROUTER = 'session-a9320000aaaa0001', MEMBER = 'session-b9320000bbbb0002', OBSERVER = 'session-c9320000cccc0003'
const KEY = 'fixture-control-key'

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

/** A turn as the host records it: the message that opened it, the reply, and one tool call that failed. */
const EVENTS = [
  { type: 'turn/start', time: 1, data: { turn: 7 } },
  { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'words the observer must not see' }], source: { kind: 'user' } } },
  { type: 'tool/call', time: 3, data: { turn: 7, callId: 'c1', name: 'bash' } },
  { type: 'tool/result', time: 4, data: { turn: 7, message: { toolCallId: 'c1', isError: true }, error: { code: 'exit-1' } } },
  { type: 'assistant/message', time: 5, data: { turn: 7, message: { content: [{ type: 'text', text: 'the build is red' }] } } },
  { type: 'turn/end', time: 6, data: { turn: 7 } },
]

let ctx: Context
let dshHome: string
const made = new Map<string, Agent>()

type Result = { value: Record<string, unknown>; presentationMeta?: Record<string, unknown>; meta?: Record<string, unknown> }
const read = async (args: object, as = OBSERVER) => await ctx.tools.execute({ callId: 'read' as never, name: 'a2a_ticket_read', arguments: args, agent: made.get(as)!, signal: new AbortController().signal }) as unknown as Result

const taintFile = () => join(dshHome, 'a2a', 'node-taint.json')
const marks = (): Record<string, string> => existsSync(taintFile())
  ? Object.fromEntries((JSON.parse(readFileSync(taintFile(), 'utf8')) as { sessions: Array<{ session: string; via: string }> }).sessions.map(r => [r.session, r.via]))
  : {}

/** The host's own way of marking a session: a result of a network read that named a team on another host. */
const markSession = async (id: string) => {
  await ctx.waterfall('tools/post-execute' as never, ...([{ callId: 'm', name: 'a2a_teams', arguments: {}, agent: made.get(id)! }, { isError: false, value: { ok: true, teams: [{ local: false }] } }, () => Promise.resolve({ kind: 'accept' })] as never[]))
}

describe('#931 a read passes the session mark on', () => {
  beforeAll(async () => {
    vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') })
    ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(TimerService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(ManyAgents)
    await ctx.plugin(MockPresets)
    await ctx.plugin(MockGuiConnection)
    const agents = ctx.get('agents') as unknown as ManyAgents
    const presets = ctx.get('agentPresets') as unknown as MockPresets
    for (const [id, preset] of [[ROUTER, ROUTER_PRESET], [MEMBER, MEMBER_PRESET], [OBSERVER, OBSERVER_PRESET]] as const) {
      const cwd = mkdtempSync(join(tmpdir(), 'a2a-ws-mark-'))
      const agent = { id: SessionId(id), cwd, ctx: { sessionId: id }, session: { id: SessionId(id), events: id === MEMBER ? EVENTS : [], header: { cwd } }, followup(): void {}, steer(): void {} } as unknown as Agent
      made.set(id, agent)
      agents.map.set(id, agent)
      presets.presets.set((agent as unknown as { ctx: unknown }).ctx, preset)
    }
    const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: { port: number } }).webServer.port)}`
    dshHome = tmpHome()
    apply(ctx, {
      apiKey: KEY, session: 'host-mark', team: 'dsh', originClaimUrl: baseUrl, routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true,
      cardTtlMs: 172_800_000, agentName: 'sa-mark', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome, superagent: true,
    } as unknown as Config)
    for (const agent of made.values()) ctx.emit('agent/created', { agent })
    const post = async (path: string, body: unknown) => await (await fetch(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...mockGuiLogin(), 'x-a2a-api-key': KEY }, body: JSON.stringify(body) })).json() as Record<string, unknown>
    for (const id of made.keys()) expect(await post('/__dsh_a2a/join', { id })).toMatchObject({ id })
    for (const id of made.keys()) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
    expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: ROUTER } })).toMatchObject({ ok: true })
  }, 60_000)

  afterAll(async () => { await ctx.fiber.dispose(); vi.unstubAllGlobals() })

  it('reading an unmarked teammate marks nobody', async () => {
    const out = await read({ kind: 'context', session_id: MEMBER, view: 'turns' })
    expect(out.value).toMatchObject({ ok: true, session: MEMBER })
    expect(out.value).not.toHaveProperty('carries_external')
    expect(marks()[OBSERVER]).toBeUndefined()
  })

  it('reading a marked teammate\'s context marks the observer, and the answer says so', async () => {
    await markSession(MEMBER)
    expect(marks()[MEMBER]).toBe('a2a-teams')
    const out = await read({ kind: 'context', session_id: MEMBER, view: 'turns' })
    expect(out.value).toMatchObject({ ok: true, carries_external: true })
    expect(marks()[OBSERVER]).toBe('a2a-ticket_read')
  })

  it('a read that names no marked seat says nothing of the kind', async () => {
    for (const args of [{ kind: 'context', session_id: ROUTER, view: 'turns' }, { kind: 'team' }, { kind: 'health' }]) {
      expect((await read(args)).value, JSON.stringify(args)).not.toHaveProperty('carries_external')
    }
  })

  it('the persisted result carries it too, so a log that is replayed without the mark still reads as outside', () => {
    const tool = ctx.tools.get('a2a_ticket_read') as unknown as { output: { presentationMeta(args: unknown, value: unknown): Record<string, unknown> } }
    const meta = tool.output.presentationMeta({ kind: 'context' }, { ok: true, carries_external: true })
    expect(meta).toEqual({ a2aOutboundBody: false, a2aCarriedMark: true })
    expect(tool.output.presentationMeta({ kind: 'context' }, { ok: true })).toEqual({ a2aOutboundBody: false })
    const said = { type: 'user/message', data: { source: { kind: 'user' } } }
    expect(sessionSource([said, { type: 'tool/result', data: { meta } }])).toMatchObject({ local: false, via: 'carried-mark', evidence: true })
    expect(sessionSource([said, { type: 'tool/result', data: { meta: { a2aOutboundBody: false } } }])).toEqual({ local: true })
  })
})
