// @vitest-environment node
/**
 * #931 R1d: on the real plugin wiring the observer's `a2a_ticket_read { kind: 'context' }` reads a loaded teammate's own
 * events. Before this the host named no log reader and every such read answered `no-log`.
 */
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
import { OWNER_INPUT_REDACTED } from '../../src/superagent/host/observer-context.ts'
import { MEMBER_PRESET, OBSERVER_PRESET, ROUTER_PRESET } from '../../src/superagent/host/role-tools.ts'
import { mkdtempSync } from '../temp-dirs.ts'
import { MockGuiConnection, mockGuiLogin, tmpHome } from './harness.ts'

const ROUTER = 'session-a9310000aaaa0001', MEMBER = 'session-b9310000bbbb0002', OBSERVER = 'session-c9310000cccc0003'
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
  { type: 'turn/end', time: 6, data: { turn: 7, reason: { kind: 'completed' } } },
  // #1259: the next turn opens with an environment line and the team assistant's own words.
  { type: 'turn/start', time: 7, data: { turn: 8 } },
  { type: 'user/message', time: 8, data: { content: [{ type: 'text', text: 'environment words' }], source: { kind: 'runtime-context' } } },
  { type: 'user/message', time: 9, data: { content: [{ type: 'text', text: 'please rebase before you push' }], source: { kind: 'a2a-team-assistant' } } },
  { type: 'turn/end', time: 10, data: { turn: 8, reason: { kind: 'completed' } } },
]

let ctx: Context
let agents: ManyAgents
const made = new Map<string, Agent>()

const read = async (args: object) => (await ctx.tools.execute({ callId: 'read' as never, name: 'a2a_ticket_read', arguments: args, agent: made.get(OBSERVER)!, signal: new AbortController().signal }) as { value: Record<string, unknown> }).value

describe('#931 R1d the observer context read on the real wiring', () => {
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
    agents = ctx.get('agents') as unknown as ManyAgents
    const presets = ctx.get('agentPresets') as unknown as MockPresets
    for (const [id, preset] of [[ROUTER, ROUTER_PRESET], [MEMBER, MEMBER_PRESET], [OBSERVER, OBSERVER_PRESET]] as const) {
      const cwd = mkdtempSync(join(tmpdir(), 'a2a-ws-931d-'))
      const agent = { id: SessionId(id), cwd, ctx: { sessionId: id }, session: { id: SessionId(id), events: id === MEMBER ? EVENTS : [], header: { cwd } }, followup(): void {}, steer(): void {} } as unknown as Agent
      made.set(id, agent)
      agents.map.set(id, agent)
      presets.presets.set((agent as unknown as { ctx: unknown }).ctx, preset)
    }
    const baseUrl = `http://127.0.0.1:${String((ctx as unknown as { webServer: { port: number } }).webServer.port)}`
    apply(ctx, {
      apiKey: KEY, session: 'host-931d', team: 'dsh', originClaimUrl: baseUrl, routeTimeoutMs: 5_000, flushTimeoutMs: 300_000, announce: true,
      cardTtlMs: 172_800_000, agentName: 'sa-931d', peers: [], delegates: [], sessionNodes: true, wakeJoinedOnBoot: false, dshHome: tmpHome(), superagent: true,
    } as unknown as Config)
    for (const agent of made.values()) ctx.emit('agent/created', { agent })
    const post = async (path: string, body: unknown) => await (await fetch(baseUrl + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...mockGuiLogin(), 'x-a2a-api-key': KEY }, body: JSON.stringify(body) })).json() as Record<string, unknown>
    for (const id of made.keys()) expect(await post('/__dsh_a2a/join', { id })).toMatchObject({ id })
    for (const id of made.keys()) expect(await post('/__dsh_a2a/canvas', { action: 'add-member', name: 'team', id })).toMatchObject({ ok: true })
    expect(await post('/__dsh_a2a/superagent', { action: 'settings', settings: { canvas: 'team', router: ROUTER } })).toMatchObject({ ok: true })
  }, 60_000)

  afterAll(async () => { await ctx.fiber.dispose(); vi.unstubAllGlobals() })

  it('reads the teammate\'s turns: the owner\'s line redacted, the team assistant\'s own line shown (#1259)', async () => {
    const out = await read({ kind: 'context', session_id: MEMBER, view: 'turns' })
    expect(out).toMatchObject({ ok: true, session: MEMBER, view: 'turns' })
    expect(out.turns).toEqual([
      { turnIndex: 7, at: 2, inputKind: 'user', inputText: OWNER_INPUT_REDACTED, assistantText: 'the build is red', toolCalls: [{ name: 'bash', ok: false, errorCode: 'exit-1' }] },
      { turnIndex: 8, at: 8, inputKind: 'a2a-team-assistant', inputText: 'please rebase before you push', assistantText: null, toolCalls: [] },
    ])
    expect(JSON.stringify(out)).not.toMatch(/must not see|environment words/)
  })

  it('the errors view names the failed call', async () => {
    expect(await read({ kind: 'context', session_id: MEMBER, view: 'errors' })).toMatchObject({ ok: true, errors: [{ turnIndex: 7, tool: 'bash', code: 'exit-1' }] })
  })

  it('the summary view (the default) carries the host\'s facts and no session text', async () => {
    const out = await read({ kind: 'context', session_id: MEMBER })
    expect(out).toMatchObject({ ok: true, session: MEMBER, view: 'summary', role: 'member', lastStopReason: 'completed', openTickets: [], lastReport: null, lessonBalance: null, balanceUnavailableReason: expect.any(String) })
    expect(['working', 'idle']).toContain(out.state)
    expect(JSON.stringify(out)).not.toContain('the build is red')
    expect(JSON.stringify(out)).not.toContain('must not see')
  })

  it('a teammate this host has no longer loaded answers no-log', async () => {
    agents.map.delete(MEMBER)
    ctx.emit('agent/disposed' as never, ...([{ agent: made.get(MEMBER) }] as never[]))
    expect(await read({ kind: 'context', session_id: MEMBER, view: 'turns' })).toMatchObject({ ok: false, code: 'no-log' })
  })
})
