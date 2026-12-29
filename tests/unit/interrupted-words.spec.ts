/**
 * FIRST-206: auto-resume a session on reload when its last turn ended before `step/start`
 * (`interrupted` or `aborted/disposed`) and returned claimed messages to `next-turn`, plus
 * non-owner queued-message visibility (`from` + 300-char `text`, no `said`).
 */
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  interruptedReturnedBatch,
  MAX_INTERRUPTED_RESUMES,
  resumeInterruptedTurn,
} from '../../src/parked-followups.ts'
import { ownerQueued } from '../../src/user-session-queue.ts'

interface FakeEvent {
  readonly type: string
  readonly time?: number
  readonly data?: Record<string, unknown>
}

const msg = (id: string, text: string, source: Record<string, unknown> = { kind: 'a2a-owner-proxy', delegateName: 'ops-cli' }): UserMessage => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source,
} as unknown as UserMessage)

const relayMsg = (id: string, text = 'relay body'): UserMessage => ({
  id: `a2a-followup-${id}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'a2a-relay', form: 'relay', senderSessionId: 'team-a/11223344' },
} as unknown as UserMessage)

const goalMsg = (id: string): UserMessage => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: '<goal_round>round 2</goal_round>' }],
  source: { kind: 'goal', goalId: 'g-1', revision: 1, round: 2 },
} as unknown as UserMessage)

const spliced = (
  target: 'next-turn' | 'next-step',
  start: number,
  removedCount: number,
  inserted: readonly UserMessage[],
  outcome?: 'canceled',
  time = 1_700_000_000_000,
): FakeEvent => ({
  type: 'agent/inbox/spliced',
  time,
  data: {
    target,
    start,
    ...(removedCount > 0 ? { removedCount } : {}),
    inserted,
    ...(outcome !== undefined ? { outcome } : {}),
  },
})

function makeSeat(status: string, nextTurn: UserMessage[], events: FakeEvent[], nextStep: UserMessage[] = []) {
  const s = {
    id: 'session-aaaa1111-0000-4000-8000-000000000001',
    status,
    session: { events },
    inbox: {
      nextTurn: [...nextTurn],
      nextStep: [...nextStep],
      remove: vi.fn((id: string) => {
        const at = s.inbox.nextTurn.findIndex(m => m.id === id)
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
  return s as unknown as typeof s & Agent
}

describe('FIRST-206: interrupted/disposed unclaimed words auto-resume', () => {
  it('Case A (interrupted before step/start + restoreInterrupted): wakes once, preserves FIFO order, no duplicate', () => {
    const m1 = msg('m-1', 'first interrupted proxy line')
    const m2 = msg('m-2', 'second waiting line')
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1]),
      spliced('next-turn', 1, 0, [m2]),
      { type: 'turn/start', data: { turn: 1 } },
      // claim next-turn[0] (m1)
      spliced('next-turn', 0, 1, []),
      // crash before step/start -> reload appends turn/end interrupted + restoreInterrupted()
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1]),
    ]
    const agent = makeSeat('idle', [m1, m2], events)
    const taint = vi.fn()

    const outcome = resumeInterruptedTurn(agent, { taint })
    expect(outcome).toEqual({ ok: true, woken: true, ids: ['m-1'], attempts: 1 })
    expect(taint).not.toHaveBeenCalled()
    expect(agent.followup).toHaveBeenCalledOnce()
    // Re-queued the tail (m2) to keep exact order [m1, m2]
    expect(agent.followup).toHaveBeenCalledWith(m2)
    expect(agent.inbox.nextTurn.map(m => m.id)).toEqual(['m-1', 'm-2'])
  })

  it('Case B (aborted/disposed before step/start + returnClaims): wakes once and preserves order', () => {
    const m1 = msg('m-disposed', 'sent right before unload', { kind: 'schedule', name: 'nightly-check' })
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      // returnClaims() runs BEFORE turn/end aborted/disposed
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
    ]
    const agent = makeSeat('idle', [m1], events)
    const taint = vi.fn()

    const outcome = resumeInterruptedTurn(agent, { taint })
    expect(outcome).toEqual({ ok: true, woken: true, ids: ['m-disposed'], attempts: 1 })
    expect(taint).not.toHaveBeenCalled()
    expect(agent.followup).toHaveBeenCalledOnce()
    expect(agent.inbox.nextTurn.map(m => m.id)).toEqual(['m-disposed'])
  })

  it('does NOT auto-resume when the owner pressed Stop (aborted/user with keepInbox)', () => {
    const m1 = msg('m-stop', 'stopped by owner')
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    ]
    const agent = makeSeat('idle', [m1], events)
    expect(resumeInterruptedTurn(agent)).toEqual({ ok: true, woken: false, reason: 'no-interrupted-return' })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('does NOT auto-resume an already-parked A2A follow-up that was never claimed by the interrupted turn', () => {
    const m1 = msg('m-1', 'already entered step')
    const parked = relayMsg('old-1', 'already sitting in next-turn')
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1]),
      spliced('next-turn', 1, 0, [parked]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      // step/start already happened -> claim settled, nothing returned!
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
    ]
    const agent = makeSeat('idle', [parked], events)
    expect(resumeInterruptedTurn(agent)).toEqual({ ok: true, woken: false, reason: 'no-interrupted-return' })
    expect(agent.followup).not.toHaveBeenCalled()
  })

  it('taints when a claimed-and-returned A2A relay follow-up is resumed', () => {
    const r1 = relayMsg('claimed-1', 'claimed right before crash')
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [r1]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [r1]),
    ]
    const agent = makeSeat('idle', [r1], events)
    const taint = vi.fn()
    expect(resumeInterruptedTurn(agent, { taint })).toEqual({ ok: true, woken: true, ids: [String(r1.id)], attempts: 1 })
    expect(taint).toHaveBeenCalledOnce()
  })

  it('does NOT auto-resume goal rounds (leaves continuation to goal-pickup.ts) and never races an armed goal', () => {
    const g1 = goalMsg('goal-round-1')
    const eventsGoal: FakeEvent[] = [
      spliced('next-turn', 0, 0, [g1]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [g1]),
    ]
    const agentGoal = makeSeat('idle', [g1], eventsGoal)
    expect(resumeInterruptedTurn(agentGoal)).toEqual({ ok: true, woken: false, reason: 'none-queued' })
    expect(agentGoal.followup).not.toHaveBeenCalled()

    // Non-goal message when goal is already armed/driving
    const m1 = msg('m-non-goal', 'some proxy line')
    const eventsNonGoal: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1]),
    ]
    const agentArmed = makeSeat('idle', [m1], eventsNonGoal)
    expect(resumeInterruptedTurn(agentArmed, { goalRunning: true })).toEqual({ ok: true, woken: false, reason: 'goal-running' })
    expect(agentArmed.followup).not.toHaveBeenCalled()
  })

  it('enforces the loop guard across restarts: at most 2 auto-resumes per message, 3rd interrupt stays idle', () => {
    expect(MAX_INTERRUPTED_RESUMES).toBe(2)
    const m1 = msg('m-loop', 'keeps crashing in pre-step')
    const events: FakeEvent[] = [spliced('next-turn', 0, 0, [m1])]

    // Interrupt #1 -> auto-resume #1 allowed
    events.push(
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1]),
    )
    const a1 = makeSeat('idle', [m1], [...events])
    expect(resumeInterruptedTurn(a1)).toEqual({ ok: true, woken: true, ids: ['m-loop'], attempts: 1 })
    // Simulate waking splice (canceled remove + re-append) must NOT inflate interrupted count
    events.push(
      spliced('next-turn', 0, 1, [], 'canceled'),
      spliced('next-turn', 0, 0, [m1]),
    )

    // Interrupt #2 -> auto-resume #2 allowed
    events.push(
      { type: 'turn/start', data: { turn: 2 } },
      spliced('next-turn', 0, 1, []),
      spliced('next-turn', 0, 0, [m1]),
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
    )
    const a2 = makeSeat('idle', [m1], [...events])
    expect(resumeInterruptedTurn(a2)).toEqual({ ok: true, woken: true, ids: ['m-loop'], attempts: 2 })
    events.push(
      spliced('next-turn', 0, 1, [], 'canceled'),
      spliced('next-turn', 0, 0, [m1]),
    )

    // Interrupt #3 -> STOP! Must stay idle until someone speaks.
    events.push(
      { type: 'turn/start', data: { turn: 3 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1]),
    )
    const a3 = makeSeat('idle', [m1], [...events])
    expect(interruptedReturnedBatch(events, [m1])).toEqual({
      eligible: [],
      exhausted: ['m-loop'],
      needsTaint: false,
      maxAttempts: 3,
    })
    expect(resumeInterruptedTurn(a3)).toEqual({ ok: true, woken: false, reason: 'retry-limit', ids: ['m-loop'] })
    expect(a3.followup).not.toHaveBeenCalled()

    // Mixed batch: exhausted head (m1) + fresh message (m2) returned together -> stop whole batch, leave for a person!
    const m2 = msg('m-fresh', 'fresh message in same batch')
    const mixedEvents: FakeEvent[] = [
      ...events.slice(0, -4),
      spliced('next-turn', 1, 0, [m2]),
      { type: 'turn/start', data: { turn: 3 } },
      spliced('next-turn', 0, 2, []),
      { type: 'turn/end', data: { turn: 3, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1, m2]),
    ]
    const aMixed = makeSeat('idle', [m1, m2], mixedEvents)
    expect(resumeInterruptedTurn(aMixed)).toEqual({ ok: true, woken: false, reason: 'retry-limit', ids: ['m-loop'] })
    expect(aMixed.followup).not.toHaveBeenCalled()
  })

  it('does not wake if returned message was already removed or session is already running', () => {
    const m1 = msg('m-recalled', 'removed before reload')
    const m2 = msg('m-other', 'unrelated parked')
    const events: FakeEvent[] = [
      spliced('next-turn', 0, 0, [m1, m2]),
      { type: 'turn/start', data: { turn: 1 } },
      spliced('next-turn', 0, 1, []),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      spliced('next-turn', 0, 0, [m1]),
    ]
    const agentGone = makeSeat('idle', [m2], events)
    expect(resumeInterruptedTurn(agentGone)).toEqual({ ok: true, woken: false, reason: 'none-queued' })
    expect(agentGone.followup).not.toHaveBeenCalled()

    const agentRunning = makeSeat('running', [m1, m2], events)
    expect(resumeInterruptedTurn(agentRunning)).toEqual({ ok: true, woken: false, reason: 'running' })
    expect(agentRunning.followup).not.toHaveBeenCalled()
  })
})

describe('FIRST-206: GET /user/session queued includes non-owner entries with from + 300-char text, no said', () => {
  it('lists owner and non-owner entries in exact read order, leaves owner fields unchanged, tags others with from and caps text at 300 chars', () => {
    const longText = '甲'.repeat(350)
    const nextStep: UserMessage[] = [
      msg('sched-step', '[SCHEDULE] nightly patrol', { kind: 'schedule', name: 'nightly' }),
    ]
    const nextTurn: UserMessage[] = [
      msg('dep-1', 'deputy line', { kind: 'user', speaker: { kind: 'owner', id: 'u1', name: 'Owner', via: { id: 'd1', name: 'Assistant' } }, requestId: 'r-dep' }),
      msg('proxy-1', longText, { kind: 'a2a-owner-proxy', delegateName: 'ops-cli', requestId: 'r-proxy' }),
      msg('owner-1', 'owner secret line', { kind: 'user', speaker: { kind: 'owner', id: 'u1', name: 'Owner' }, delegateId: 'del-1', delegateName: 'voice', requestId: 'r-own-1' }),
      relayMsg('a2a-1', 'task from peer'),
      msg('sched-user', 'scheduled template prompt', { kind: 'user', scheduled: { templateId: 't-1' }, templateName: 'morning-brief' }),
      goalMsg('goal-1'),
      msg('plug-1', 'plugin injected prompt', { kind: 'prompt-template-event', name: 'evt-hook' }),
    ]
    const events: FakeEvent[] = [
      spliced('next-step', 0, 0, nextStep, undefined, 1000),
      spliced('next-turn', 0, 0, nextTurn, undefined, 2000),
    ]
    const agent = makeSeat('idle', nextTurn, events, nextStep)
    const queued = ownerQueued({
      agent: () => agent,
      stored: () => ({ nextTurn: [], nextStep: [] }),
      kept: () => [],
    }, agent.id)

    expect(queued).toEqual([
      { text: '[SCHEDULE] nightly patrol', at: 1000, from: { kind: 'schedule', name: 'nightly' } },
      { text: 'deputy line', at: 2000, from: { kind: 'deputy', name: 'Assistant' } },
      { text: '甲'.repeat(300), cut: true, at: 2000, from: { kind: 'agent', name: 'ops-cli' } },
      { text: 'owner secret line', at: 2000, request_id: 'r-own-1', said: 'r-own-1' },
      { text: 'task from peer', at: 2000, from: { kind: 'a2a', name: 'team-a/11223344' } },
      { text: 'scheduled template prompt', at: 2000, from: { kind: 'schedule', name: 'morning-brief' } },
      { text: '<goal_round>round 2</goal_round>', at: 2000, from: { kind: 'goal' } },
      { text: 'plugin injected prompt', at: 2000, from: { kind: 'plugin', name: 'evt-hook' } },
    ])
    for (const row of queued ?? []) {
      if (row.from !== undefined) {
        expect(row.said).toBeUndefined()
        expect(row.request_id).toBeUndefined()
      }
    }
  })
})
