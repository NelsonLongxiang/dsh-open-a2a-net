import type { TaskLedger, TaskRecord } from './task-ledger.ts';
export type ReceiptLane = {
    kind: 'unresolved';
} | {
    kind: 'local-session';
    sessionId: string;
} | {
    kind: 'local-cli';
    key: string;
} | {
    kind: 'peer';
    url: string;
    key: string;
    cliKey?: string;
};
export interface ReceiptOutboxRecord {
    version: 1;
    taskId: string;
    authorId: string;
    authorTeam: string;
    target: string;
    text: string;
    transportId: string;
    payloadHash: string;
    caller: string;
    payer: string;
    localKey: string;
    birth: string;
    sourceKey?: string;
    lane: ReceiptLane;
    contextId?: string;
    createdAt: number;
    deadline: number;
    attempts: number;
    nextAt: number;
    phase: 'ready' | 'sending' | 'blocked';
    code?: string;
    notifiedAt?: number;
}
export declare function receiptTransportId(taskId: string, target: string, text: string): string;
/** Full private payload digest; transport-id compatibility does not replace complete byte binding. */
export declare function receiptPayloadHash(record: Pick<ReceiptOutboxRecord, 'taskId' | 'authorId' | 'authorTeam' | 'target' | 'text' | 'caller' | 'payer' | 'localKey' | 'birth' | 'contextId' | 'lane' | 'sourceKey'>): string;
/** Explicit stable birth fields; restoring a changed/missing authorization never grants replay authority. */
export declare function receiptBirth(row: TaskRecord, sourceKey?: string): string;
export declare function parseReceiptOutbox(raw: unknown): ReceiptOutboxRecord | undefined;
/** Integrity is not just a checksum: a retained peer lane must still belong to its authenticated birth, and nothing
 * was ever sent on an unresolved lane (ready, or stopped before its first send). */
export declare function receiptLaneMatchesBirth(record: ReceiptOutboxRecord, row: TaskRecord): boolean;
export type ReceiptAttemptResult = {
    confirmed: true;
} | {
    confirmed: false;
    code: string;
    retry: boolean;
    unknown?: true;
};
export interface ReceiptOutboxDeps {
    ledger: TaskLedger;
    validate: (record: ReceiptOutboxRecord, row: TaskRecord) => Promise<{
        ok: true;
    } | {
        ok: false;
        code: string;
        retry: boolean;
    }>;
    deliver: (record: ReceiptOutboxRecord, reconcile: boolean) => Promise<ReceiptAttemptResult>;
    settle: (record: ReceiptOutboxRecord) => boolean;
    notify: (record: ReceiptOutboxRecord) => void;
    schedule: (ms: number) => void;
    warn: (code: string) => void;
    now?: () => number;
}
export declare const RECEIPT_OUTBOX_FAST_DELAYS: readonly [1000, 2000, 4000, 8000, 16000, 30000];
/** A receipt that waits for a session of this host to be loaded goes out as soon as it is; when nobody loads it, it is tried again after this. */
export declare const RECEIPT_UNLOADED_RETRY_MS: number;
/** One host owns a ledger. Flights precede the first await; the shared atomic ledger owns crash safety. */
export declare class ReceiptOutbox {
    private readonly d;
    private readonly delays;
    private stopped;
    private flights;
    constructor(d: ReceiptOutboxDeps, delays?: readonly number[]);
    stop(): void;
    private now;
    scan(): Promise<void>;
    /** A session of this host was loaded: what waited for it goes out. */
    loaded(id: string): void;
    send(taskId: string): Promise<ReceiptAttemptResult>;
    private run;
    private delay;
    private failure;
}
