/** Host-owned observation, never a task lifecycle or a proof of consumption. */
import type { Agent } from '@deepseek-ai/dsh-agent';
export declare const ACCEPTANCE_UNKNOWN_NOTE = "\u63A5\u7EB3\u72B6\u6001\u672A\u77E5\uFF0C\u8BF7\u7528\u539F task id \u5BF9\u8D26\uFF0C\u4E0D\u8981\u6362 id \u91CD\u6D3E";
export declare const ACCEPTANCE_INSERTED_NOTE = "\u5DF2\u9001\u8FBE\u3001\u540E\u7EED\u5904\u7406\u672A\u786E\u8BA4\uFF0C\u8BF7\u6309\u539F task id \u5BF9\u8D26\uFF0C\u4E0D\u8981\u91CD\u6D3E";
export declare class FollowupAcceptanceUnknown extends Error {
    constructor();
}
/** A read failure leaves the event floor unknown, never implicitly zero. */
export declare function hostEventCount(agent: Agent): number | undefined;
/** Only a host occurrence in the exact target session can establish acceptance. */
export declare function hostInserted(agent: Agent, sessionId: string, messageId: string, eventFloor: number | undefined): boolean;
/** A conflict seen before invoking followup is a definite pre-admission refusal. */
export declare function pendingMessage(agent: Agent, messageId: string): boolean;
