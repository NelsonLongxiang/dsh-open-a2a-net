/**
 * The `a2aOwnerDelegate` service (#951 S6): lets a plugin that serves its own read-only route (dsh-prompt-templates'
 * `/lessons/summary`, #95) accept an owner delegate without reading the delegate store or inventing its own audit.
 *
 * The plugin passes the incoming request plus the one action and seat it is about to serve. This service checks the
 * token against the same book the control API uses (a revoked or expired token stops at once), enforces the token's
 * scope for that action, and writes the audit line before the plugin answers. A line that cannot be written refuses
 * the read. A scope that omits `lesson.read` refuses; an unscoped (legacy) delegate keeps its existing authority.
 *
 * Every attempt leaves one line, refusals included (`outcome: 'refused'` with an internal `reason`), so a replayed,
 * revoked or probing token is visible to the owner. The requester only ever sees a stable code and one fixed message
 * per code: the reason a token failed (absent, unknown, revoked, expired) goes to the audit and never to the caller.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-delegate-verifier
 */
import type { IncomingMessage } from 'node:http';
import { type OwnerDelegates } from './owner-delegate.ts';
import { type OwnerAction } from './owner-delegate-scope.ts';
/** What the plugin asks to have verified: a single action on a single seat, both fixed by the plugin, not by the caller. */
export interface OwnerDelegateCheckContext {
    readonly action: OwnerAction;
    readonly sessionId: string;
}
/** The answer. Shapes and codes match what the plugin accepts; anything else it reads as unavailable. */
export type OwnerDelegateVerdict = {
    readonly ok: true;
    readonly delegate: {
        readonly id: string;
        readonly name: string;
    };
} | {
    readonly ok: false;
    readonly status: 400 | 401 | 403 | 503;
    readonly code: 'owner-delegate' | 'owner-delegate-scope' | 'owner-delegate-unavailable' | 'on-behalf-of';
    readonly error: string;
};
/** The service the host registers as `a2aOwnerDelegate`. */
export interface OwnerDelegateVerifier {
    verify(request: Pick<IncomingMessage, 'method' | 'url' | 'headers'>, context: OwnerDelegateCheckContext): OwnerDelegateVerdict;
}
/**
 * Build the verifier over the host's delegate book.
 * @param book - the book `index.ts` configured for the control API.
 * @returns the service to register as `a2aOwnerDelegate`.
 */
export declare function createOwnerDelegateVerifier(book: Pick<OwnerDelegates, 'check' | 'audit'>): OwnerDelegateVerifier;
