/**
 * Append a host notice beside a human message when the session's goal will keep running on its own,
 * so the model knows a follow-up round is scheduled and which tool pauses the goal if asked to stop.
 */
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { GoalState, RestCause, WokeFromRest } from './goal-pickup.ts'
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

const REST_CAUSE_TEXT: Readonly<Record<RestCause, string>> = {
  idle: '前几轮只在等、没动手',
  'same-error': '前几轮末了都是同一句报错',
  'same-mark': '前几轮断点一直没往前走',
  rest: '上一轮主动歇着等',
}

/** One-line host notice placed beside the resumed `<goal_round>` message after a rest. */
export function goalRestedText(woke: WokeFromRest): string {
  return `[宿主提示 · 歇了 ${String(woke.minutes)} 分钟] 原因：${REST_CAUSE_TEXT[woke.cause]}。真缺外部条件就调 update_goal（action 写 blocked，blocked_reason 写缺什么、谁能给）；只是等，这一轮最后调 a2a_goal_rest；有能做的就接着做，做完写新的断点。`
}

/**
 * Build the one-shot `goal-open` notice for the first goal round resumed after a rest, or undefined when none applies.
 * Appended beside the `<goal_round>` message (`source.kind === 'goal'`).
 */
export function goalRestedNotice(
  messages: readonly UserMessage[],
  goal: GoalState | undefined,
  woke: WokeFromRest | undefined,
): UserMessage | undefined {
  if (woke === undefined || goal === undefined || goal.phase !== 'active' || goal.id !== woke.goal) return undefined
  if (messages.some(message => message.source.kind === 'goal-open')) return undefined
  let goalMsg: UserMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    if ((messages[i]!.source as { readonly kind?: unknown }).kind === 'goal') { goalMsg = messages[i]; break }
  }
  if (goalMsg === undefined) return undefined
  return freezeMessage<UserMessage>({
    id: MessageId(`goal-rested-${String(goalMsg.id)}`),
    role: 'user',
    content: [{ type: 'text', text: goalRestedText(woke) }],
    source: { kind: 'goal-open' },
  })
}
