/**
 * #282 S1 R5: the refusals of the shared control gate (`controlRoute` and `readJsonBody` in src/index.ts), each with one
 * next step. Names no key value, file or host.
 * @module @nelsonlongxiang/dsh-open-a2a-net/control-refusal
 */
/** How many levels the body of a control request may have. Ours have fewer than ten. */
export declare const BODY_LEVELS_MAX = 64;
export type ControlRefusalCode = 'unauthorized' | 'untrusted-origin' | 'owner-delegate-scope' | 'owner-delegate' | 'on-behalf-of' | 'too-large' | 'malformed-body' | 'text-corrupted' | 'internal-error';
/**
 * The one next step of a control-gate refusal.
 * @param code - which refusal.
 * @param maxBytes - the route's body cap, said by `too-large`.
 * @returns the step to take.
 */
export declare function controlRefusalNext(code: ControlRefusalCode, maxBytes?: number): string;
/**
 * #282 S1: refusal codes for the inline host control routes registered in src/index.ts
 * (`/__dsh_a2a/dispatch`, `/__dsh_a2a/tasks/cancel`, `/__dsh_a2a/followups/resume`) and agent-less host routing
 * (`gateAgentLessCalls=refuse`).
 */
export type HostControlRouteRefusalCode = 'dispatch-input' | 'dispatch-message-too-long' | 'dispatch-rate-limited' | 'dispatch-failed' | 'agent-less-refused' | 'cancel-failed' | 'followups-resume-input' | 'followups-resume-archived' | 'followups-resume-not-loaded' | 'followups-resume-running' | 'followups-resume-failed';
/**
 * The one next step of an inline host control-route refusal.
 * Names no key value, file path, or host address.
 * @param code - which refusal.
 * @returns the step to take.
 */
export declare function hostControlRouteRefusalNext(code: HostControlRouteRefusalCode): string;
