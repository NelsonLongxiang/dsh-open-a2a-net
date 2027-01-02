/** #356 sourced follow-up admission after the existing A2A authorization/queue gates. */
import type { Agent } from '@deepseek-ai/dsh-agent';
import { MessageId } from '@deepseek-ai/dsh-llm';
import type { TaskLedger } from './task-ledger.ts';
import { type TaskDelivery } from './task-delivery.ts';
export interface FollowupDeps {
    ledger: TaskLedger;
    taint: (target: Agent, localFrom?: string) => void;
    warn: (code: string) => void;
    /** Its session has taken this delivery up. */
    claimed?: (record: TaskDelivery) => void;
}
/** What takes a message out of a session's queue: the host's own controller. It loads the session when it is not loaded. */
export interface QueueController {
    updateQueue(request: {
        sessionId: Agent['id'];
        itemId: MessageId;
        action: {
            kind: 'remove';
        };
    }): Promise<unknown>;
}
/** Take one out. @returns false when it is not there any more: the session has it. */
export declare function takeOutOfQueue(controller: QueueController | undefined, sessionId: string, messageId: string): Promise<boolean>;
export declare class FollowupDelivery {
    private readonly d;
    constructor(d: FollowupDeps);
    deliver(agent: Agent, text: string, sender?: string, localFrom?: string, taskId?: string, callerKey?: string, taskExpected?: boolean, onMessageId?: (messageId: string) => void, oncePending?: boolean): 'inserted' | void;
    /** Only called after the existing cancel authorization has identified the original task. */
    withdraw(taskId: string, controller: QueueController | undefined, resolve: (id: string) => Agent | undefined): Promise<'removed' | 'claimed' | 'legacy'>;
    claimed(agent: Agent, messageId: string): void;
}
