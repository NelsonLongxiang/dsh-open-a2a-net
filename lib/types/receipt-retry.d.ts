export declare const RECEIPT_RETRYABLE: unique symbol;
export declare const RECEIPT_NOT_INSERTED: unique symbol;
export declare const RECEIPT_CONFIRMED: unique symbol;
/** #708 R1: the connection was refused before it opened (no request bytes left this host), so nothing was inserted. */
export declare const RECEIPT_PRECONNECT_REFUSED: unique symbol;
export declare class ReceiptDeliveryError extends Error {
    readonly transient: boolean;
    constructor(message: string, transient: boolean);
}
/**
 * A bare -32003 is not retryable: resending the same transport identity only earns the same replay verdict.
 * A receipt's replay is read through {@link readReceiptReplay} first; an in-flight prior attempt comes back
 * marked {@link RECEIPT_RETRYABLE}, a confirmed one comes back delivered.
 */
export declare function receiptFailure(result: {
    error: string;
    code?: number;
    [RECEIPT_RETRYABLE]?: true;
}): ReceiptDeliveryError;
/** What a receipt resend's idempotency replay (-32003: same task id, same fingerprint) means. */
export type ReceiptReplayReading = 'delivered' | 'retry' | 'failed' | 'unknown';
/** A replay proves a prior claim, not successful receipt delivery. Missing/expired evidence stays unknown. */
export declare function readReceiptReplay(answer: {
    readonly found: boolean;
    readonly status?: string;
    readonly reason?: string;
    readonly receiptDelivery?: string;
} | undefined): ReceiptReplayReading;
