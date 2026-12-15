/**
 * #1416 at the host: a follow-up left queued on an idle session is listed on the state route, and the
 * owner's control route wakes that session so its driver takes the queue. A running, archived or
 * unloadable session is refused with the step to take.
 */
import { mkdtempSync } from '../temp-dirs.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply, type Config } from '../../src/index.ts'

/** Registry holding the fake agents the host reports as live roots. */
class FakeAgents extends Service {
  readonly agents: Agent[] = []
  constructor(ctx: Context) { super(ctx, 'agents') }
  requireInitiator(): Agent { throw new Error('no initiator in this fiber') }
  roots(): Agent[] { return [...this.agents] }
  get(id: Agent['id']): Agent | undefined { return this.agents.find(a => a.id === id) }
}

const parked = (id: string): UserMessage => ({
  id: `a2a-followup-${id}`,
  role: 'user',
  content: [{ type: 'text', text: 'relayed work' }],
  source: { kind: 'a2a-relay', form: 'relay', senderSessionId: 'dsh' },
} as unknown as UserMessage)

type Seat = Agent & { status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }; followup: ReturnType<typeof vi.fn>; session: { events: unknown[] } }

/** An idle seat holding queued follow-ups; its followup queues and starts a turn, as the host's does. */
function makeSeat(id: string, queue: UserMessage[], status = 'idle'): Seat {
  const seat = {
    id: SessionId(id),
    status,
    session: { events: [] as unknown[] },
    inbox: {
      nextTurn: [...queue],
      nextStep: [] as UserMessage[],
      remove(messageId: string): boolean {
        const at = seat.inbox.nextTurn.findIndex(message => message.id === messageId)
        if (at < 0) return false
        seat.inbox.nextTurn.splice(at, 1)
        return true
      },
      append(_target: string, message: UserMessage): void { seat.inbox.nextTurn.push(message) },
    },
    followup: vi.fn((message: UserMessage) => {
      seat.inbox.nextTurn.push(message)
      seat.status = 'running'
    }),
    steer: vi.fn(),
  }
  return seat as unknown as Seat
}

interface Mounted { ctx: Context; agents: FakeAgents; port: number; dispose: () => Promise<void> }

async function mount(archived?: readonly string[]): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(TimerService)
  if (archived !== undefined) ctx.provide('workspaceRegistry', { get archivedSessionIds(): readonly string[] { return archived } })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const agents = new FakeAgents(ctx)
  const home = mkdtempSync(join(tmpdir(), 'a2a-parked-1416-'))
  mkdirSync(join(home, 'a2a'), { recursive: true })
  apply(ctx, {
    apiKey: '',
    originClaimWindow: true,
    session: 'parked-1416',
    team: 'dsh',
    routeTimeoutMs: 60_000,
    flushTimeoutMs: 300_000,
    announce: false,
    agentName: 'parked node',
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
    parkedFollowupGraceMs: 0,
  } satisfies Config)
  return { ctx, agents, port: (ctx as unknown as { webServer: WebServer }).webServer.port, dispose: async () => { await ctx.fiber.dispose() } }
}

const mounted: Array<() => Promise<void>> = []
afterEach(async () => {
  while (mounted.length > 0) await (mounted.pop() as () => Promise<void>)()
})

const live = (m: Mounted, seat: Seat): void => {
  m.agents.agents.push(seat)
  m.ctx.emit('agent/created', { agent: seat })
}

const parkedRows = async (port: number): Promise<Array<{ sessionId: string; messageId: string; since: string }>> =>
  ((await (await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/state`)).json()) as { parkedFollowups?: Array<{ sessionId: string; messageId: string; since: string }> }).parkedFollowups ?? []

const resume = async (port: number, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`http://127.0.0.1:${String(port)}/__dsh_a2a/followups/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

describe('#1416 parked follow-ups at the host', () => {
  it('lists a parked follow-up on the state route and wakes its session on the owner\'s request', async () => {
    const m = await mount()
    mounted.push(m.dispose)
    const seat = makeSeat('session-aaaa1111', [parked('p1')])
    live(m, seat)
    expect(await parkedRows(m.port)).toMatchObject([{ sessionId: 'session-aaaa1111', messageId: 'a2a-followup-p1' }])
    const woken = await resume(m.port, { session: 'session-aaaa1111' })
    expect(woken).toEqual({ status: 200, body: { ok: true, session: 'session-aaaa1111', woken: true, parked: ['a2a-followup-p1'] } })
    // The same entry, queued again with its own id, started the turn that takes it.
    expect(seat.followup).toHaveBeenCalledOnce()
    expect((seat.followup.mock.calls[0]![0] as UserMessage).id).toBe('a2a-followup-p1')
    expect(seat.inbox.nextTurn.map(message => message.id)).toEqual(['a2a-followup-p1'])
    expect(await parkedRows(m.port)).toEqual([])
  })

  it('answers a session with nothing parked without touching it', async () => {
    const m = await mount()
    mounted.push(m.dispose)
    const seat = makeSeat('session-bbbb2222', [])
    live(m, seat)
    expect(await resume(m.port, { session: 'session-bbbb2222' })).toEqual({ status: 200, body: { ok: true, session: 'session-bbbb2222', woken: false, parked: [] } })
    expect(seat.followup).not.toHaveBeenCalled()
  })

  it('refuses a missing session id, a running session, an archived one and one the host cannot load', async () => {
    const m = await mount(['session-dddd4444'])
    mounted.push(m.dispose)
    const running = makeSeat('session-cccc3333', [parked('p3')], 'running')
    live(m, running)
    expect(await resume(m.port, {})).toMatchObject({ status: 400, body: { ok: false, code: 'followups-resume-input' } })
    expect(await resume(m.port, { session: 'session-cccc3333' })).toMatchObject({ status: 409, body: { ok: false, code: 'followups-resume-running' } })
    expect(running.followup).not.toHaveBeenCalled()
    expect(await resume(m.port, { session: 'session-dddd4444' })).toMatchObject({ status: 409, body: { ok: false, code: 'followups-resume-archived' } })
    // No wake face in this host: a cold session cannot be loaded here.
    const cold = await resume(m.port, { session: 'session-eeee5555' })
    expect(cold).toMatchObject({ status: 409, body: { ok: false, code: 'followups-resume-not-loaded' } })
    expect(typeof cold.body.next).toBe('string')
  })
})
