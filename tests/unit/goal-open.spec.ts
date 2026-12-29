/** Unit tests for the `goal-open` notice appended beside human messages while a goal keeps running. */
import { describe, expect, it } from 'vitest'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { GOAL_OPEN_TEXT, goalOpenNotice, goalRestedNotice, goalRestedText } from '../../src/goal-open.ts'
import { isOwnerSpoke, type GoalState, type RestCause } from '../../src/goal-pickup.ts'
import { NEUTRAL_SOURCES, sessionSource } from '../../src/node-self.ts'

const msg = (id: string, text: string, source: Record<string, unknown> = { kind: 'user' }): UserMessage =>
  ({ id: MessageId(id), role: 'user', content: [{ type: 'text', text }], source } as unknown as UserMessage)

const armed: GoalState = { id: 'g-1', revision: 2, phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 10 }

describe('goalOpenNotice', () => {
  it('appends one frozen goal-open notice for a human message (and deduplicates multiple human messages or retries)', () => {
    const one = msg('u-1', '先停在这里')
    const note = goalOpenNotice([one], armed, false)
    expect(note).toBeDefined()
    expect(Object.isFrozen(note)).toBe(true)
    expect(note).toEqual({
      id: MessageId('goal-open-u-1'),
      role: 'user',
      content: [{ type: 'text', text: GOAL_OPEN_TEXT }],
      source: { kind: 'goal-open' },
    })

    // Deputy messages (speaker.via) also count as human input because the host allows them to pause goals.
    const deputy = msg('u-dep', '先停', { kind: 'user', speaker: { kind: 'owner', id: 'o1', name: 'Owner', via: 'deputy' } })
    expect(goalOpenNotice([deputy], armed, false)?.id).toBe(MessageId('goal-open-u-dep'))

    // Two human messages in one step still yield a single deterministic notice, and calling again on the augmented batch adds none.
    const two = msg('u-2', '补充一句')
    const first = goalOpenNotice([one, two], armed, false)
    const second = goalOpenNotice([one, two], armed, false)
    expect(first?.id).toBe(MessageId('goal-open-u-2'))
    expect(second?.id).toBe(first?.id)
    expect(goalOpenNotice([one, two, first!], armed, false)).toBeUndefined()
  })

  it('omits the notice when there is no active goal with remaining rounds or auto-continuation', () => {
    const one = msg('u-1', '停下')
    expect(goalOpenNotice([one], undefined, false)).toBeUndefined()
    expect(goalOpenNotice([one], { ...armed, phase: 'paused' }, false)).toBeUndefined()
    expect(goalOpenNotice([one], { ...armed, phase: 'blocked' }, false)).toBeUndefined()
    expect(goalOpenNotice([one], { ...armed, phase: 'complete' }, false)).toBeUndefined()
    expect(goalOpenNotice([one], { ...armed, roundsStarted: 10, maxGoalRounds: 10 }, false)).toBeUndefined()
    expect(goalOpenNotice([one], { ...armed, activation: 'disarmed' }, false)).toBeUndefined()
  })

  it('omits the notice for scheduled prompts, peer messages, and goal rounds', () => {
    expect(goalOpenNotice([msg('s-1', 'tick', { kind: 'user', scheduled: { id: 'job-1' } })], armed, false)).toBeUndefined()
    expect(goalOpenNotice([msg('p-1', 'mail', { kind: 'a2a-relay' })], armed, false)).toBeUndefined()
    expect(goalOpenNotice([msg('a-1', 'mail', { kind: 'agent-message', senderSessionId: 's-other' })], armed, false)).toBeUndefined()
    expect(goalOpenNotice([msg('g-1', '<goal_round>', { kind: 'goal' })], armed, false)).toBeUndefined()
  })

  it('still appends when the goal is disarmed but resting for pickup', () => {
    const disarmed = { ...armed, activation: 'disarmed' }
    expect(goalOpenNotice([msg('u-r', '先停')], disarmed, true)?.id).toBe(MessageId('goal-open-u-r'))
    expect(goalOpenNotice([msg('u-r', '先停')], { ...disarmed, phase: 'paused' }, true)).toBeUndefined()
    expect(goalOpenNotice([msg('u-r', '先停')], { ...disarmed, roundsStarted: 10, maxGoalRounds: 10 }, true)).toBeUndefined()
  })

  it('does not count goal-open as owner speech or session input in node-self', () => {
    expect(isOwnerSpoke({ kind: 'goal-open' })).toBe(false)
    expect(NEUTRAL_SOURCES.has('goal-open')).toBe(true)
    const lookups = { tainted: () => false, local: () => true }
    // Alone in a log: not human input (fail-closed no-input, not remote evidence).
    expect(sessionSource([{ type: 'user/message', data: { source: { kind: 'goal-open' } } }], lookups)).toEqual({ local: false, via: 'no-input', evidence: false })
    // Beside a real human message: neutral, session remains local/clean.
    expect(sessionSource([
      { type: 'user/message', data: { source: { kind: 'user' } } },
      { type: 'user/message', data: { source: { kind: 'goal-open' } } },
    ], lookups)).toEqual({ local: true })
  })
})

describe('goalRestedNotice', () => {
  it('appends one single-line frozen goal-open notice beside the resumed goal message for every rest cause', () => {
    const goalMsg = msg('g-round-1', '<goal_round>', { kind: 'goal' })
    for (const [cause, minutes, reason] of [
      ['idle', 30, '只在等'],
      ['same-error', 15, '同一句报错'],
      ['same-mark', 15, '断点一直没往前走'],
      ['rest', 20, '主动歇着等'],
    ] as ReadonlyArray<[RestCause, number, string]>) {
      const woke = { goal: 'g-1', minutes, cause }
      const note = goalRestedNotice([goalMsg], armed, woke)
      expect(note, cause).toBeDefined()
      expect(Object.isFrozen(note)).toBe(true)
      expect(note?.source).toEqual({ kind: 'goal-open' })
      expect(note?.id).toBe(MessageId('goal-rested-g-round-1'))
      const text = (note!.content[0] as { text: string }).text
      expect(text).toBe(goalRestedText(woke))
      expect(text).not.toContain('\n')
      expect(text).toContain(`歇了 ${String(minutes)} 分钟`)
      expect(text).toContain(reason)
      expect(text).toContain('update_goal')
      expect(text).toContain('blocked')
      expect(text).toContain('blocked_reason')
      expect(text).toContain('a2a_goal_rest')
      expect(text).toContain('新的断点')
    }
  })

  it('omits the notice when not woke, goal mismatched/inactive, no goal message, or goal-open already present', () => {
    const goalMsg = msg('g-round-1', '<goal_round>', { kind: 'goal' })
    const woke = { goal: 'g-1', minutes: 15, cause: 'same-mark' as const }
    expect(goalRestedNotice([goalMsg], armed, undefined)).toBeUndefined()
    expect(goalRestedNotice([goalMsg], { ...armed, id: 'g-other' }, woke)).toBeUndefined()
    expect(goalRestedNotice([goalMsg], { ...armed, phase: 'paused' }, woke)).toBeUndefined()
    expect(goalRestedNotice([msg('u-1', 'hi')], armed, woke)).toBeUndefined()
    const existing = goalRestedNotice([goalMsg], armed, woke)!
    expect(goalRestedNotice([goalMsg, existing], armed, woke)).toBeUndefined()
  })
})
