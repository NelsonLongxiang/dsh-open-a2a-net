import { type Settler, type TaskAuthorization } from './task-auth.ts';
export interface ReceiptMailboxCommit {
    version: 1;
    transportId: string;
    fingerprint: string;
    handle: string;
    targetKey: string;
    from: string;
    message: string;
    settler: Settler;
    originalBirth?: string;
    at: number;
    phase: 'pending' | 'delivered' | 'refused';
    hash: string;
}
export declare const RECEIPT_MAILBOX_CAP = 64;
export declare const RECEIPT_MAILBOX_RETENTION_MS: number;
export declare function receiptMailboxBirth(row: {
    taskId: string;
    team: string;
    peer: string;
    startedAt: number;
    auth?: TaskAuthorization;
}): string;
export declare function receiptMailboxHash(r: Omit<ReceiptMailboxCommit, 'hash'>): string;
export declare function parseReceiptMailbox(raw: unknown): ReceiptMailboxCommit | undefined;
