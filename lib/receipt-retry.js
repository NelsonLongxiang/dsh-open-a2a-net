export const RECEIPT_RETRYABLE = Symbol('a2a.receipt-retryable');
export const RECEIPT_NOT_INSERTED = Symbol('a2a.receipt-not-inserted');
export const RECEIPT_CONFIRMED = Symbol('a2a.receipt-confirmed');
/** #708 R1: the connection was refused before it opened (no request bytes left this host), so nothing was inserted. */
export const RECEIPT_PRECONNECT_REFUSED = Symbol('a2a.receipt-preconnect-refused');
export class ReceiptDeliveryError extends Error {
    transient;
    constructor(message, transient) {
        super(message);
        this.transient = transient;
    }
}
/**
 * A bare -32003 is not retryable: resending the same transport identity only earns the same replay verdict.
 * A receipt's replay is read through {@link readReceiptReplay} first; an in-flight prior attempt comes back
 * marked {@link RECEIPT_RETRYABLE}, a confirmed one comes back delivered.
 */
export function receiptFailure(result) { return new ReceiptDeliveryError(result.error, result.code === -32011 || result[RECEIPT_RETRYABLE] === true); }
/** A replay proves a prior claim, not successful receipt delivery. Missing/expired evidence stays unknown. */
export function readReceiptReplay(answer) {
    if (!answer?.found)
        return 'unknown';
    if (answer.status === 'failed' || answer.receiptDelivery === 'refused')
        return 'failed';
    if (answer.status === 'completed' && answer.receiptDelivery === 'delivered')
        return 'delivered';
    return answer.status === 'pending' ? 'retry' : 'unknown';
}
