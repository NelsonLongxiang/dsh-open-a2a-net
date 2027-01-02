/** gh#91 ingress brakes: a per-sender rate and an outright refusal of
 * JPFILE-PART file chunks (files go through the file channel). One guard per
 * apply(), never process-global.
 * Run AFTER admission, OriginClaim and the fresh idempotency claim, BEFORE
 * settlement/mailbox/steer. Replays keep 409 and spend no delivery quota.
 * All refusals carry a stable reason, task id, failed query outcome and an
 * activity event.
 */
import type { ServerResponse } from 'node:http';
import type { IdempotencyStore } from './idempotency-store.ts';
export declare const FILE_CHANNEL_ADVICE: {
    readonly reason: "use-file-channel";
    readonly message: "Files must use the file channel, not session messages: a2a_file_send { paths, team }; CLI: a2a-net file send <path…> <team>.";
};
export declare const fileChannelAdvice: (message: string) => typeof FILE_CHANNEL_ADVICE | undefined;
export declare const WIRE_ERROR_RATE_LIMITED = -32008;
export declare const DEFAULT_RATE_PER_MINUTE = 16;
/** gh#91 final step: every JPFILE-PART message is refused (the 16-part
 * transitional allowance ended once the fleet carried the file channel, F4).
 * A refused part spends no sender quota. */
type Reason = 'sender-rate-limited' | 'file-channel-required' | 'flood-state-full';
export declare class FloodGuard {
    private readonly now;
    private readonly senders;
    constructor(now?: () => number);
    /** Check/admit one fresh task. No timer; the sender map is bounded and
     * refuses visibly when full instead of evicting an active budget.
     * Counts are boot-local: restart resets them, disclosed in the guide.
     */
    check(caller: string, message: string): Reason | undefined;
}
/** Host-scoped adapter; rejected fresh keys are FAILED, not stranded pending.
 * HTTP 200 retains the existing client's structured peer-error path.
 */
export declare function createFloodGuard(outcomes: Pick<IdempotencyStore, 'recordOutcome'>, recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void): (caller: string, message: string, team: string, taskId: string, res: ServerResponse) => boolean;
export {};
