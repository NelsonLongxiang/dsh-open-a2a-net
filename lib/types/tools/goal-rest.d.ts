/**
 * `a2a_goal_rest`: a session lets its own goal wait. The host begins a running goal's next round at once, so a model that has nothing to do until
 * something changes elsewhere can only look again, round after round. With this it says for how long there is nothing to look at.
 * @module @nelsonlongxiang/dsh-open-a2a-net/tools/goal-rest
 */
import type { Context } from '@deepseek-ai/cordis';
export interface GoalRestDeps {
    readonly ctx: Context;
    /** @returns whether the session has a running goal with a round left. */
    readonly rest: (id: string, ms: number) => boolean;
    readonly now?: () => number;
}
export declare function registerGoalRest(d: GoalRestDeps): void;
