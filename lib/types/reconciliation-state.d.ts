/** #351 reminder observations only: never a task lifecycle or acknowledgement. */
export declare const REMINDER_SCAN_MS = 60000;
export declare const REMINDER_MIN_MS = 120000;
export declare const REMINDER_LONG_MS: number;
export declare const REMINDER_WARNING_MS: number;
export interface ReminderState {
    version: 1;
    /** Who was told last. Who is told next is whoever holds the task then. */
    targetId: string;
    attempts: number;
    deliveredCount: number;
    lastAttemptAt: number;
    nextAt: number;
    requestId: string;
    lastResult: 'reserved' | 'delivered' | 'failed' | 'unknown';
    lastDeliveredAt?: number;
    noticeAttemptedAt?: number;
    notifiedAt?: number;
    escalationAt?: number;
    deliveryNoticeAt?: number;
    /** #709 R2: the delivery-blocked summary's stable message id, so the host's inbox and history say if it was taken. */
    deliveryNoticeId?: string;
    diagnostic?: 'metadata-reset';
}
export declare function parseReminder(raw: unknown): ReminderState | undefined;
export declare function nextReminderDelay(attempts: number): number;
export interface ReminderView {
    reminderAttempts: number;
    reminderDelivered: number;
    reminderLastAt: number;
    reminderNextAt: number;
    repeatedlyUnreconciled: boolean;
    reminderResult: string;
    reminderDiagnostic?: 'metadata-reset';
}
export declare function reminderView(state: ReminderState | undefined, now?: number): Partial<ReminderView>;
