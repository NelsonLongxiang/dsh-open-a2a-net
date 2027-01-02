/**
 * Append a host notice beside a human message when the session's goal will keep running on its own,
 * so the model knows a follow-up round is scheduled and which tool pauses the goal if asked to stop.
 */
import { type UserMessage } from '@deepseek-ai/dsh-llm';
import type { GoalState, WokeFromRest } from './goal-pickup.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** Host notice appended beside a human message while an active goal keeps running. */
        'goal-open': {
            kind: 'goal-open';
        };
    }
}
/** Notice shown to the model beside a human message when another goal round will follow. */
export declare const GOAL_OPEN_TEXT = "[\u5BBF\u4E3B\u63D0\u793A \u00B7 \u76EE\u6807\u8FD8\u5F00\u7740]\n\u8FD9\u4E00\u8F6E\u5B8C\u4E86\uFF0C\u5BBF\u4E3B\u4F1A\u81EA\u5DF1\u5F00\u4E0B\u4E00\u8F6E\u3002\u4E0A\u9762\u8FD9\u53E5\u8BDD\u8981\u662F\u53EB\u4F60\u505C\uFF08\u505C\u4E0B\u3001\u5148\u522B\u505A\u4E86\u3001\u505A\u5B8C\u8FD9\u8F6E\u5C31\u505C\uFF09\uFF0C\u5148\u8C03 get_goal\uFF0C\u518D\u62FF\u5B83\u7ED9\u7684 goal_id \u548C revision \u8C03 update_goal\uFF0Caction \u5199 pause\uFF1B\u53EA\u56DE\u4E00\u53E5\uFF0C\u505C\u4E0D\u4F4F\u5B83\u3002\u8BF4\u7684\u662F\u522B\u7684\u4E8B\uFF0C\u76EE\u6807\u7167\u65E7\uFF0C\u4E0D\u7528\u63D0\u8FD9\u4E00\u884C\u3002";
/**
 * Build the `goal-open` notice for a proposed step, or undefined when none applies.
 * Appended only when the batch carries a human message, the goal is active with rounds left,
 * and either the host will auto-continue (`armed`) or pickup will resume it (`resting`).
 */
export declare function goalOpenNotice(messages: readonly UserMessage[], goal: GoalState | undefined, resting: boolean): UserMessage | undefined;
/** One-line host notice placed beside the resumed `<goal_round>` message after a rest. */
export declare function goalRestedText(woke: WokeFromRest): string;
/**
 * Build the one-shot `goal-open` notice for the first goal round resumed after a rest, or undefined when none applies.
 * Appended beside the `<goal_round>` message (`source.kind === 'goal'`).
 */
export declare function goalRestedNotice(messages: readonly UserMessage[], goal: GoalState | undefined, woke: WokeFromRest | undefined): UserMessage | undefined;
