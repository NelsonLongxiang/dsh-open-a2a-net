import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TaskRecord } from './task-ledger.ts';
export interface ReconciliationScope {
    /** `blocked`: #708's once-per-debt notice for an answered task whose receipt is not yet confirmed delivered. */
    kind: 'reminder' | 'notice' | 'blocked';
    taskIds: readonly string[];
    /** Derived from the persisted reminder reservations, not wall-clock randomness. */
    requestId: string;
}
/** #708: answered (or receipt-undelivered) work whose receipt delivery is blocked — never a work reminder, one notice. */
export declare const receiptDeliveryBlocked: (row: TaskRecord) => boolean;
export declare const reconciliationDue: (row: TaskRecord) => boolean;
export declare class ReconciliationInbox {
    private readonly d;
    private readonly sending;
    constructor(d: {
        sender: string;
        rows: () => readonly TaskRecord[];
        taint: (agent: Agent) => void;
    });
    private prefix;
    private pending;
    private ours;
    /** Drop only this implementation's stale queued summaries, never legacy messages, tasks or claimed input. */
    available(agent: Agent): boolean;
    /** The stable message id a summary of this scope gets in this agent's inbox (the same one `send` uses). */
    messageIdFor(agent: Agent, scope: ReconciliationScope): string;
    /**
     * #709 review R2: where a summary stands, read from the host itself — still queued, taken into the session (its history
     * shows it claimed or as a user message), or gone without being taken (removed as stale). Throws when the inbox or
     * history cannot be read.
     */
    noticeState(agent: Agent, messageId: string): 'queued' | 'taken' | 'gone';
    send(agent: Agent, text: string, scope: ReconciliationScope): boolean;
}
