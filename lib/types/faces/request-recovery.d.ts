/** Owner-only consent to one exact legacy request; never writes roster, canvas or link configuration. */
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestRecoveryRuntime } from '../request-recovery-runtime.ts';
interface RecoveryFaceDeps {
    ctx: Context;
    controlRoute: (fn: (req: IncomingMessage, res: ServerResponse) => void) => (req: IncomingMessage, res: ServerResponse) => void;
    readJsonBody: (req: IncomingMessage, res: ServerResponse, use: (body: {
        id?: unknown;
        name?: unknown;
        action?: unknown;
    }) => void, maxBytes?: number) => void;
    recovery: RequestRecoveryRuntime;
}
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/request-recovery`, keyed by the refusal's `code`.
 * Names no token, path or host.
 * @param code - the refusal's code.
 * @returns the step to take.
 */
export declare function requestRecoveryRefusalNext(code: string): string;
/** Only a request id the journal never held is "not here"; a lock, read or write failure leaves the grant as it was. */
export declare function revokeRefusalCode(error: unknown): 'revoke-unknown' | 'revoke-unavailable';
/** Which grant refusals a resend cannot change (request-recovery.ts / request-recovery-runtime.ts messages); everything else may pass on retry. */
export declare function grantRefusalCode(error: unknown): 'grant-final' | 'grant-admitted' | 'grant-capacity' | 'grant-unavailable';
export declare function registerRequestRecoveryFace(server: WebServer, d: RecoveryFaceDeps): void;
export {};
