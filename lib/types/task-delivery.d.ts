export interface TaskDelivery {
    version: 1;
    taskId: string;
    messageId: string;
    sessionId: string;
    fingerprint: string;
    callerKey?: string;
    /** Distinguishes task births from receipt-only or synchronous receiptless occurrences. */
    taskExpected?: true;
    /** Local terminal bookkeeping proof; retained with the occurrence through the replay window. */
    terminalRecorded?: true;
    createdAt: number;
    state: 'reserved' | 'enqueued' | 'claimed' | 'cancelled' | 'failed';
    /** When it came to this state; left out of one that an older version wrote. */
    changedAt?: number;
}
export declare const TASK_DELIVERY_CAP = 512;
/** Keep completed/cancelled occurrence identities through the server idempotency window. */
export declare const TASK_DELIVERY_RETENTION_MS: number;
export declare function deliveryFingerprint(sessionId: string, text: string, sender?: string, localFrom?: string): string;
export declare function parseTaskDelivery(raw: unknown): TaskDelivery | undefined;
