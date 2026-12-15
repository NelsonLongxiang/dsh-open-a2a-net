/**
 * #1416 parked follow-ups: an A2A follow-up that stays queued on an idle session past the grace period is
 * reported, and waking the session queues its last next-turn entry again so the driver takes the queue in
 * order, without reordering or losing an entry when the host refuses.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ParkedFollowups, queuedFollowups, resumeParkedFollowups } from '../../src/parked-followups.ts'

const relay = (id: string, taskId?: string): UserMessage => ({
  id: `a2a-followup-${id}`,
  role: 'user',
  content: [{ type: 'text', text: `relay ${id}` }],
  source: { kind: 'a2a-relay', form: 'relay', senderSessionId: 'dsh', ...(taskId !== undefined ? { taskId } : {}) },
} as unknown as UserMessage)

const typed = (id: string): UserMessage => ({ id, role: 'user', content: [{ type: 'text', text: 'typed' }], source: { kind: 'user' } } as unknown as UserMessage)

interface FakeSeat {
  status: string
  inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[]; remove: ReturnType<typeof vi.fn>; append: ReturnType<typeof vi.fn> }
  followup: ReturnType<typeof vi.fn>
}

/** An Agent whose followup appends and wakes, as the host's does. */
function seat(status: string, queue: UserMessage[]): FakeSeat & Agent {
  const s = {
    id: 'session-aaaa1111',
    status,
    inbox: {
      nextTurn: [...queue],
      nextStep: [] as UserMessage[],
      remove: vi.fn((id: string) => {
        const at = s.inbox.nextTurn.findIndex(message => message.id === id)
        if (at < 0) return false
        s.inbox.nextTurn.splice(at, 1)
        return true
      }),
      append: vi.fn((_target: string, message: UserMessage) => { s.inbox.nextTurn.push(message) }),
    },
    followup: vi.fn((message: UserMessage) => {
      s.inbox.nextTurn.push(message)
      s.status = 'running'
    }),
  }
  return s as unknown as FakeSeat & Agent
}

describe('#1416 parked follow-ups', () => {
  it('lists only A2A follow-ups from the next-turn queue', () => {
    expect(queuedFollowups(seat('idle', [typed('u1'), relay('p1')])).map(message => message.id)).toEqual(['a2a-followup-p1'])
    const unreadable = { get inbox(): never { throw new Error('gone') } } as unknown as Agent
    expect(queuedFollowups(unreadable)).toEqual([])
  })

  it('reports an entry once it has stayed queued on an idle session for the grace period', () => {
    let now = 1_000_000
    const tracker = new ParkedFollowups(() => 60_000, () => now)
    const agents = new Map<string, Agent>([['session-aaaa1111', seat('idle', [relay('p1', 'task-1'), relay('p2')])]])
    expect(tracker.observe(agents)).toEqual([])
    now += 59_999
    expect(tracker.observe(agents)).toEqual([])
    now += 1
    expect(tracker.observe(agents)).toEqual([
      { sessionId: 'session-aaaa1111', messageId: 'a2a-followup-p1', taskId: 'task-1', since: new Date(1_000_000).toISOString() },
      { sessionId: 'session-aaaa1111', messageId: 'a2a-followup-p2', since: new Date(1_000_000).toISOString() },
    ])
  })

  it('forgets an entry when the session runs, takes it, or is no longer live', () => {
    let now = 0
    const tracker = new ParkedFollowups(() => 10, () => now)
    const agent = seat('idle', [relay('p1')])
    const agents = new Map<string, Agent>([['session-aaaa1111', agent]])
    tracker.observe(agents)
    now = 10
    expect(tracker.observe(agents)).toHaveLength(1)
    // A running driver takes queued work itself: the clock restarts once it is idle again.
    agent.status = 'running'
    expect(tracker.observe(agents)).toEqual([])
    agent.status = 'idle'
    expect(tracker.observe(agents)).toEqual([])
    now = 20
    expect(tracker.observe(agents)).toHaveLength(1)
    agent.inbox.nextTurn.length = 0
    expect(tracker.observe(agents)).toEqual([])
    agent.inbox.nextTurn.push(relay('p1'))
    tracker.observe(agents)
    now = 30
    expect(tracker.observe(new Map())).toEqual([])
    expect(tracker.observe(agents)).toEqual([])
  })

  it('wakes an idle session by queueing its last next-turn entry again, keeping the queue order', () => {
    const agent = seat('idle', [relay('p1'), typed('u1'), relay('p2')])
    const taint = vi.fn()
    expect(resumeParkedFollowups(agent, taint)).toEqual({ ok: true, woken: true, parked: ['a2a-followup-p1', 'a2a-followup-p2'] })
    expect(taint).toHaveBeenCalledOnce()
    expect(agent.followup).toHaveBeenCalledOnce()
    expect(agent.followup.mock.calls[0]![0]).toBe(agent.inbox.nextTurn[2])
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual(['a2a-followup-p1', 'u1', 'a2a-followup-p2'])
  })

  it('queues a trailing entry of another kind again unchanged, so the parked one still runs first', () => {
    const agent = seat('idle', [relay('p1'), typed('u2')])
    const last = agent.inbox.nextTurn[1]
    expect(resumeParkedFollowups(agent, () => undefined)).toMatchObject({ ok: true, woken: true, parked: ['a2a-followup-p1'] })
    expect(agent.followup).toHaveBeenCalledWith(last)
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual(['a2a-followup-p1', 'u2'])
  })

  it('leaves a running session, and a session with nothing parked, untouched', () => {
    const running = seat('running', [relay('p1')])
    expect(resumeParkedFollowups(running, () => undefined)).toMatchObject({ ok: false, code: 'running' })
    const plain = seat('idle', [typed('u1')])
    expect(resumeParkedFollowups(plain, () => undefined)).toEqual({ ok: true, woken: false, parked: [] })
    for (const agent of [running, plain]) {
      expect(agent.inbox.remove).not.toHaveBeenCalled()
      expect(agent.followup).not.toHaveBeenCalled()
    }
  })

  it('puts the entry back without waking when the host refuses it, and never queues it twice', () => {
    const refused = seat('idle', [relay('p1'), relay('p2')])
    refused.followup.mockImplementation(() => { throw new Error('host refused') })
    expect(resumeParkedFollowups(refused, () => undefined)).toEqual({ ok: false, code: 'requeue-failed', error: 'host refused' })
    expect(refused.inbox.nextTurn.map(message => message.id)).toEqual(['a2a-followup-p1', 'a2a-followup-p2'])
    expect(refused.inbox.append).toHaveBeenCalledOnce()
    // The host may throw after it already queued the entry: it stays queued once.
    const inserted = seat('idle', [relay('p1')])
    inserted.followup.mockImplementation((message: UserMessage) => { inserted.inbox.nextTurn.push(message); throw new Error('late failure') })
    expect(resumeParkedFollowups(inserted, () => undefined)).toMatchObject({ ok: false, code: 'requeue-failed' })
    expect(inserted.inbox.append).not.toHaveBeenCalled()
    expect(inserted.inbox.nextTurn.map(message => message.id)).toEqual(['a2a-followup-p1'])
  })

  it('refuses a host that does not expose the queue calls it needs', () => {
    const agent = seat('idle', [relay('p1')])
    ;(agent.inbox as { append?: unknown }).append = undefined
    expect(resumeParkedFollowups(agent, () => undefined)).toMatchObject({ ok: false, code: 'inbox-unavailable' })
    expect(agent.inbox.nextTurn).toHaveLength(1)
  })
})
