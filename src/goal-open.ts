/**
 * Append a host notice beside a human message when the session's goal will keep running on its own,
 * so the model knows a follow-up round is scheduled and which tool pauses the goal if asked to stop.
 */
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { GoalState } from './goal-pickup.ts'
import { isScheduledPrompt } from './node-self.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Host notice appended beside a human message while an active goal keeps running. */
    'goal-open': { kind: 'goal-open' }
  }
}

/** Notice shown to the model beside a human message when another goal round will follow. */
export const GOAL_OPEN_TEXT =
  '[宿主提示 · 目标还开着]\n这一轮完了，宿主会自己开下一轮。上面这句话要是叫你停（停下、先别做了、做完这轮就停），先调 get_goal，再拿它给的 goal_id 和 revision 调 update_goal，action 写 pause；只回一句，停不住它。说的是别的事，目标照旧，不用提这一行。'

/** Whether a message in a pre-step batch is direct human input (including owner-deputy messages, excluding scheduled prompts). */
const isHumanMessage = (message: UserMessage): boolean =>
  message.source.kind === 'user' && !isScheduledPrompt(message.source)

/**
 * Build the `goal-open` notice for a proposed step, or undefined when none applies.
 * Appended only when the batch carries a human message, the goal is active with rounds left,
 * and either the host will auto-continue (`armed`) or pickup will resume it (`resting`).
 */
export function goalOpenNotice(
  messages: readonly UserMessage[],
  goal: GoalState | undefined,
  resting: boolean,
): UserMessage | undefined {
  if (goal === undefined || goal.phase !== 'active') return undefined
  if ((goal.roundsStarted ?? 0) >= (goal.maxGoalRounds ?? Infinity)) return undefined
  if (goal.activation !== 'armed' && !resting) return undefined
  if (messages.some(message => message.source.kind === 'goal-open')) return undefined
  let human: UserMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isHumanMessage(messages[i]!)) { human = messages[i]; break }
  }
  if (human === undefined) return undefined
  return freezeMessage<UserMessage>({
    id: MessageId(`goal-open-${String(human.id)}`),
    role: 'user',
    content: [{ type: 'text', text: GOAL_OPEN_TEXT }],
    source: { kind: 'goal-open' },
  })
}
