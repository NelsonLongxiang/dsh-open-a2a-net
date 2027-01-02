import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { mkdtempSync } from '../temp-dirs.ts'
import { bootNode } from './harness.ts'

const makeInterruptedEvents = (m: UserMessage) => [
  { type: 'agent/inbox/spliced', time: 1_700_000_000_000, data: { target: 'next-turn', start: 0, inserted: [m] } },
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'agent/inbox/spliced', time: 1_700_000_001_000, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  { type: 'agent/inbox/spliced', time: 1_700_000_002_000, data: { target: 'next-turn', start: 0, inserted: [m] } },
]

function makeAgent(id: string, m: UserMessage) {
  const nextTurn = [m]
  const agent = {
    id,
    status: 'idle',
    session: { id, events: makeInterruptedEvents(m) },
    inbox: {
      nextTurn,
      nextStep: [],
      remove: vi.fn((mid: string) => {
        const at = nextTurn.findIndex(x => x.id === mid)
        if (at < 0) return false
        nextTurn.splice(at, 1)
        return true
      }),
      append: vi.fn((_t: string, item: UserMessage) => { nextTurn.push(item) }),
    },
    followup: vi.fn((item: UserMessage) => { nextTurn.push(item); agent.status = 'running' }),
    steer: vi.fn(),
  }
  return agent
}

describe('scheduleInterruptedResume host wiring', () => {
  const say = (id: string, kind = 'user'): UserMessage => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind } }) as unknown as UserMessage
  const quiet = (id: string, events: object[] = []) => { const agent = makeAgent(id, say('none')); agent.inbox.nextTurn.length = 0; agent.session.events = events as never; return agent }
  const spliced = (time: number, start: number, removedCount: number, inserted: UserMessage[], outcome?: string, target = 'next-turn'): object => ({ type: 'agent/inbox/spliced', time, data: { target, start, removedCount, inserted, ...(outcome === undefined ? {} : { outcome }) } })
  const session = (digit: number): string => `session-${String(digit).repeat(8)}-0000-4000-8000-00000000000${String(digit)}`
  type Extra = ReturnType<typeof quiet>
  /** A host that starts with what the last stop noted, and the sessions it has. `stop` tells it of the next one; it is never ended. */
  const started = async (noted: object, loaded: Extra[], go: (at: { kept: () => Record<string, unknown>; stop: () => void }) => Promise<void>, Tools?: typeof ToolRuntime): Promise<void> => {
    const home = mkdtempSync(join(tmpdir(), 'a2a-int-wire-')), file = join(home, 'a2a', 'waited-at-stop.json'), host = (): void => {}, live = [...loaded]
    mkdirSync(join(home, 'a2a'), { recursive: true }); writeFileSync(file, JSON.stringify(noted)); process.on('SIGTERM', host)
    const others = process.listeners('SIGTERM'), n = await bootNode({ name: 'intWireD', session: 'intWireD', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000, home, ...(Tools === undefined ? {} : { Tools }) } as never)
    try {
      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }, roots = svc.roots.bind(svc), get = svc.get.bind(svc)
      svc.roots = () => [...roots(), ...live]; svc.get = (id: unknown) => live.find(agent => agent.id === String(id)) ?? get(id)
      for (const agent of loaded) n.ctx.emit('agent/created', { agent: agent as never })
      const [told] = process.listeners('SIGTERM').filter(one => !others.includes(one)); expect(process.listeners('SIGTERM')[0]).toBe(told)
      await go({ kept: () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>, stop: () => { told!('SIGTERM') } })
    } finally { await n.dispose(); expect(process.listeners('SIGTERM')).toEqual(others); process.off('SIGTERM', host) }
  }
  const AT = Math.floor(performance.timeOrigin) - 60_000, LONG = AT - 7 * 3_600_000
  const waiting = (agent: Extra): string[] => agent.inbox.nextTurn.map(message => message.id)
  const stoppedWith = (at: number): object[] => [spliced(at - 20, 0, 0, [say('taken back'), say('first'), say('second')]), spliced(at - 10, 0, 1, [], 'canceled'), spliced(at + 1, 0, 2, [], 'canceled')]
  const both = (at: number, ran = true): object => ({ at, ran, words: { first: at, second: at } })

  it('puts back what waited when the host was stopped, and begins with it; what waited for a person, or has waited long, waits on', async () => {
    const now = quiet(session(4), stoppedWith(AT)), old = quiet(session(5), stoppedWith(LONG)), rested = quiet(session(6), stoppedWith(AT))
    // One word of it was taken for a step that never began: that alone begins nothing either after so long.
    const half = quiet(session(7), [spliced(LONG - 9, 0, 0, [say('first'), say('second')]), { type: 'turn/start', time: LONG - 8, data: {} }, spliced(LONG - 7, 0, 1, []), spliced(LONG + 1, 0, 1, [], 'canceled'), { type: 'turn/end', time: LONG + 2, data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }])
    const beside = quiet(session(8), [spliced(AT - 9, 0, 0, [say('first', 'agent-instructions')], undefined, 'next-step'), spliced(AT + 1, 0, 1, [], 'canceled', 'next-step')]), all = [now, old, rested, half, beside]
    await started({ [now.id]: both(AT), [old.id]: both(LONG), [rested.id]: both(AT, false), [half.id]: both(LONG), [beside.id]: both(AT) }, all, async ({ kept, stop }) => {
      await vi.waitFor(() => { expect(kept()).toEqual({}) }, { timeout: 3_000 }); await new Promise(resolve => setTimeout(resolve, 60))
      expect(all.map(waiting)).toEqual([['first', 'second'], ['first', 'second'], ['first', 'second'], ['first', 'second'], ['first']])
      expect(all.map(agent => agent.status)).toEqual(['running', 'idle', 'idle', 'idle', 'idle'])
      // The next stop knows of those that were waiting for a person that they were.
      stop(); expect(kept()[now.id]).toEqual({ at: expect.any(Number), ran: true, words: { first: expect.any(Number), second: expect.any(Number) } }); expect(kept()[old.id]).toMatchObject({ ran: false })
    })
  })

  it('keeps what an earlier stop noted when the next one comes before it was put back', async () => {
    const soon = quiet(session(4), stoppedWith(AT)); soon.inbox.nextTurn.push(say('third'))
    await started({ [soon.id]: both(AT) }, [soon], async ({ kept, stop }) => { stop(); expect(kept()[soon.id]).toMatchObject({ words: { first: AT, second: AT, third: expect.any(Number) } }); await Promise.resolve() })
  })

  it('loads at its start, one after the other, only those that were at work not long ago', async () => {
    const asked: string[] = []
    let most = 0, now = 0
    class WithSessions extends ToolRuntime {
      constructor(...of: ConstructorParameters<typeof ToolRuntime>) {
        super(...of)
        of[0].provide('sessionController' as never, { resolveAgent: async (id: unknown) => { asked.push(String(id)); most = Math.max(most, now += 1); await new Promise(resolve => setTimeout(resolve, 20)); now -= 1; return { error: { message: 'its log cannot be read' } } } } as never)
      }
    }
    const noted = { [session(4)]: both(AT), [session(5)]: both(LONG), [session(6)]: both(AT, false), [session(7)]: both(AT) }
    await started(noted, [], async ({ kept }) => {
      await vi.waitFor(() => { expect(asked).toEqual([session(4), session(7)]) }, { timeout: 3_000 }); await new Promise(resolve => setTimeout(resolve, 60))
      expect([asked.length, most]).toEqual([2, 1]); expect(kept()).toEqual(noted)
    }, WithSessions)
  })

  it('notes a word that was just taken, keeps what an earlier stop noted, and puts back into a session that is at work', async () => {
    const taken = quiet(session(4), [spliced(1, 0, 0, [say('only')]), { type: 'turn/start', time: 2, data: {} }, spliced(3, 0, 1, [])]), busy = quiet(session(5), stoppedWith(AT)), shut = quiet(session(6)); taken.status = busy.status = 'running'
    Object.assign(busy, { whenIdle: () => new Promise(() => {}) })
    await started({ [busy.id]: both(AT), [shut.id]: both(AT) }, [taken, busy], async ({ kept, stop }) => {
      await vi.waitFor(() => { expect(waiting(busy)).toEqual(['first', 'second']) }, { timeout: 3_000 }); expect(busy.followup).not.toHaveBeenCalled()
      expect(Object.keys(kept())).toEqual([shut.id])
      // One whose queue cannot be read keeps nobody else's words from being noted.
      Object.defineProperty(busy, 'inbox', { get: () => { throw new Error('closed') } })
      stop(); expect(kept()[taken.id]).toMatchObject({ ran: true, words: { only: expect.any(Number) } }); expect(kept()[shut.id]).toEqual(both(AT))
    })
  })

  it('auto-resumes an agent mounted with an interrupted unclaimed turn via takeUp', async () => {
    const n = await bootNode({ name: 'intWireA', session: 'intWireA', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const m = { id: 'm-wire-1', role: 'user', content: [{ type: 'text', text: 'woken on mount' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
      const extra = makeAgent('session-11112222-0000-4000-8000-000000000001', m)
      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
      const origRoots = svc.roots.bind(svc)
      const origGet = svc.get.bind(svc)
      svc.roots = () => [...origRoots(), extra]
      svc.get = (id: unknown) => (String(id) === extra.id ? extra : origGet(id))

      n.ctx.emit('agent/created', { agent: extra as never })
      await vi.waitFor(() => { expect(extra.followup).toHaveBeenCalledOnce() }, { timeout: 3_000 })
      expect(extra.followup).toHaveBeenCalledWith(m)
    } finally {
      await n.dispose()
    }
  })

  it('yields when goal-pickup is due within 1 minute (pre-boot restart store), and wakes immediately when goal-pickup is resting > 1 minute', async () => {
    const n = await bootNode({ name: 'intWireB', session: 'intWireB', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000 })
    try {
      const svc = n.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
      const origRoots = svc.roots.bind(svc)
      const origGet = svc.get.bind(svc)

      // 1) Resting > 1 min (15 min rest via goal_rest tool): interrupted resume MUST NOT wait, wakes immediately!
      const mLong = { id: 'm-wire-long', role: 'user', content: [{ type: 'text', text: 'wake past long rest' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
      const agentLong = makeAgent('session-22223333-0000-4000-8000-000000000002', mLong)
      n.ctx.provide('goals' as never, {
        get: (a: { id?: string }) => (a.id === agentLong.id ? { id: 'g-long', revision: 1, phase: 'active', activation: 'disarmed' } : undefined),
        disarm: vi.fn(),
        resume: vi.fn(),
      } as never)
      svc.roots = () => [...origRoots(), agentLong]
      svc.get = (id: unknown) => (String(id) === agentLong.id ? agentLong : origGet(id))

      // Trigger a 15-minute goal rest BEFORE mounting agentLong via agent/created
      await n.ctx.tools.get('a2a_goal_rest')?.execute({ minutes: 15 }, { agent: agentLong } as never)
      n.ctx.emit('agent/created', { agent: agentLong as never })
      await vi.waitFor(() => { expect(agentLong.followup).toHaveBeenCalledOnce() }, { timeout: 3_000 })

      // 2) Boot a second host with goalPickupOnRestart=true and goal-pickup.json scheduling agentSoon within 30s (<= 1m) -> scheduleInterruptedResume yields!
      const home2 = mkdtempSync(join(tmpdir(), 'a2a-int-wire-'))
      mkdirSync(join(home2, 'a2a'), { recursive: true })
      writeFileSync(join(home2, 'a2a', 'goal-pickup.json'), JSON.stringify({
        'session-00000000-0000-4000-8000-000000000000': { goal: 'g-first', at: Date.now() },
        'session-33334444-0000-4000-8000-000000000003': { goal: 'g-soon', at: Date.now() },
      }))
      const n2 = await bootNode({
        name: 'intWireC', session: 'intWireC', team: 'alpha', silent: true, sessionNodes: true, teamScope: false, asyncNudgeDelayMs: 86_400_000,
        home: home2,
        goalPickupOnRestart: true,
      } as never)
      try {
        const mSoon = { id: 'm-wire-soon', role: 'user', content: [{ type: 'text', text: 'let goal pickup take this' }], source: { kind: 'a2a-owner-proxy', delegateName: 'cli' } } as unknown as UserMessage
        const agentSoon = makeAgent('session-33334444-0000-4000-8000-000000000003', mSoon)
        const svc2 = n2.agents as unknown as { roots: () => unknown[]; get: (id: unknown) => unknown }
        const origRoots2 = svc2.roots.bind(svc2)
        const origGet2 = svc2.get.bind(svc2)
        svc2.roots = () => [...origRoots2(), agentSoon]
        svc2.get = (id: unknown) => (String(id) === agentSoon.id ? agentSoon : origGet2(id))

        n2.ctx.emit('agent/created', { agent: agentSoon as never })
        await new Promise(r => setTimeout(r, 120))
        expect(agentSoon.followup).not.toHaveBeenCalled()
      } finally {
        await n2.dispose()
      }
    } finally {
      await n.dispose()
    }
  })
})
