/** #918: durable per-message cooldown. Waiting never changes the message, task or transport identity. */
export interface ReplyRetry {
    readonly failures: number;
    readonly firstFailedAt: string;
    readonly lastFailedAt: string;
    readonly nextAt: string;
}
export declare const REPLY_RETRY_BASE_MS = 30000;
export declare const REPLY_RETRY_CAP_MS: number;
export declare const REPLY_RETRY_MAX_AGE_MS: number;
/** Invalid persisted cooldowns hold the reply for reconciliation instead of authorizing another send. */
export declare function validReplyRetry(value: unknown): value is ReplyRetry;
/** Conservative monotonic floor so a backward wall-clock jump never breaks persisted time ordering (#940 review P2). */
export declare function monotonicRetryTime(previous: ReplyRetry, now: number): number;
/** Reserve eligibility before an attempt; cap both the count and the interval without retaining error text. */
export declare function failedReplyRetry(previous: ReplyRetry | undefined, now: number): ReplyRetry;
/** Extend cooldown from failure completion while clamping in-flight backward clock jumps to the persisted floor. */
export declare function extendReplyRetry(current: ReplyRetry, now: number): ReplyRetry;
