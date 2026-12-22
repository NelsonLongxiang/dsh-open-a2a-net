export const RECEIPT_RETRYABLE:unique symbol=Symbol('a2a.receipt-retryable')
export const RECEIPT_NOT_INSERTED:unique symbol=Symbol('a2a.receipt-not-inserted')
export const RECEIPT_CONFIRMED:unique symbol=Symbol('a2a.receipt-confirmed')
/** #708 R1: the connection was refused before it opened (no request bytes left this host), so nothing was inserted. */
export const RECEIPT_PRECONNECT_REFUSED:unique symbol=Symbol('a2a.receipt-preconnect-refused')
export class ReceiptDeliveryError extends Error {constructor(message:string,readonly transient:boolean){super(message)}}
/**
 * A bare -32003 is not retryable: resending the same transport identity only earns the same replay verdict.
 * A receipt's replay is read through {@link readReceiptReplay} first; an in-flight prior attempt comes back
 * marked {@link RECEIPT_RETRYABLE}, a confirmed one comes back delivered.
 */
export function receiptFailure(result:{error:string;code?:number;[RECEIPT_RETRYABLE]?:true}):ReceiptDeliveryError{return new ReceiptDeliveryError(result.error,result.code===-32011||result[RECEIPT_RETRYABLE]===true)}
/** What a receipt resend's idempotency replay (-32003: same task id, same fingerprint) means. */
export type ReceiptReplayReading='delivered'|'retry'|'failed'|'unknown'
/** A replay proves a prior claim, not successful receipt delivery. Missing/expired evidence stays unknown. */
export function readReceiptReplay(answer:{readonly found:boolean;readonly status?:string;readonly reason?:string;readonly receiptDelivery?:string}|undefined):ReceiptReplayReading{
 if(!answer?.found)return 'unknown'
 if(answer.status==='failed'||answer.receiptDelivery==='refused')return 'failed'
 if(answer.status==='completed'&&answer.receiptDelivery==='delivered')return 'delivered'
 return answer.status==='pending'?'retry':'unknown'
}
