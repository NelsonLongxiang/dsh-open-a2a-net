/**
 * Browser-owner proof for superagent page operations (decision cards C5/C8, rules D10).
 *
 * A browser login is bound to its original authority. Replaying just its Cookie header to a loopback URL rejects valid
 * domain/forwarded-port logins. Let Host Connection admit the unchanged incoming request instead: it owns Host/Origin,
 * cookie lifetime and credential checks. Only its browser-owner Peer may perform these operations, never an API Peer:
 * the one Peer DSH 0.2.2 gives every browser login, or, since DSH 0.3.0 (#1450), one of the owner's in the host's device directory.
 * Missing/older Connection services fail closed; no HTTP probe, API-key or unauthenticated-host fallback is used.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/owner-proof
 */
import type { IncomingMessage } from 'node:http';
import { type OwnerDelegates } from './owner-delegate.ts';
import type { OwnerRefusalAudit } from './owner-refusal-audit.ts';
import { type OnBehalfOf, type OwnerAction } from './owner-delegate-scope.ts';
/**
 * Install the host's owner-delegate book (the control API's "user" scope).
 * @param book - the book, or undefined to accept no delegate.
 */
export declare function configureOwnerDelegates(book: Pick<OwnerDelegates, 'check' | 'audit'> | undefined): void;
/**
 * Install the host's refusal trace.
 * @param trace - the trace, or undefined to keep none.
 */
export declare function configureOwnerRefusalAudit(trace: Pick<OwnerRefusalAudit, 'record'> | undefined): void;
/** The host's sign-in since DSH 0.3.0 (#1450). */
export interface OwnerHost {
    /** The host's Connection, as a caller has it who asked for its sign-in service: `admit` throws for any other. */
    readonly connection: unknown;
    /** Whether this Peer is the owner's, as the host tells, and in its device directory: each browser login has one of its own there, an API client's is not. */
    readonly signedIn: (peer: {
        readonly id: string;
        readonly principal?: {
            readonly kind?: unknown;
        };
    }) => boolean;
}
/**
 * Install the host's sign-in.
 * @param host - what the host offers, or undefined where it has one Peer for every browser login (DSH 0.2.2).
 */
export declare function configureOwnerHost(host: OwnerHost | undefined): void;
/**
 * #1213: whether a request is on the owner-delegate surface: it presents an owner-delegate token, or its route is one the
 * delegate scopes name. A control route outside that surface is not this trace's business, nor are the reads the control's
 * trust opens by itself (`state.read`).
 */
export declare function onOwnerSurface(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>): boolean;
/**
 * #1213: keep a control-route refusal (a missing control key 401, an untrusted origin or an out-of-scope delegate 403) when it
 * is the owner surface that was refused.
 */
export declare function keepControlRefusal(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, status: 401 | 403, code: string): void;
/**
 * Settings only the owner's own browser may write: what lets a session decide in the owner's place or act through the owner's
 * routes. A shell on this machine, and an owner delegate, are not enough.
 */
export declare function needsBrowserOwnerAlone(settings: unknown): boolean;
/** Whether a settings write changes a rule, a role, the dispatch rules, or the command that runs on this host (reliability R4). */
export declare function touchesRules(settings: unknown): boolean;
/** The public Host Connection contract needed here, structurally typed for older optional host dependencies. */
export interface BrowserOwnerConnection {
    readonly browserPeer: {
        readonly id: string;
    };
    admit(request: Pick<IncomingMessage, 'headers'>): {
        readonly peer: {
            readonly id: string;
        };
    } | {
        readonly rejection: 401 | 403 | 503;
    };
}
/** Request-bound, single-use delivery score/skip capabilities. Never accept an agent-supplied {ok:true}. */
export type DeliverableDisposition = 'skip';
export type ScoreTarget = {
    team: string;
    id: string;
    score: number;
    disposition?: undefined;
    reason: string;
    feedback: string;
} | {
    team: string;
    id: string;
    score?: undefined;
    disposition: DeliverableDisposition;
    reason: string;
    feedback: string;
};
export declare function deliverableScoreProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, target: ScoreTarget): {
    ok: true;
    capability: object;
} | Exclude<BrowserOwnerProof, {
    ok: true;
}>;
/** Consume before writing: an audit intent can survive a failed ledger save, never a false score/skip-success receipt. */
export declare function consumeScoreProof(value: unknown, target: ScoreTarget): string | undefined;
/** Verified principal and deferred audit commit; false means the audit could not be written. */
export interface DeferredOwnerProof {
    readonly ok: true;
    /** The verified delegate; undefined when the owner is logged in at the browser (the line then reads id null, name browser-owner). */
    readonly delegate: {
        readonly id: string;
        readonly name: string;
    } | undefined;
    readonly onBehalfOf?: OnBehalfOf;
    /** #903: the explicit action scope of the delegate's token, absent for an unscoped legacy token and the browser owner. A route that serves several actions checks the exact one here. Kept out of `delegate`, which is what audit rows and callers read. */
    readonly scope?: readonly OwnerAction[];
    readonly commit: (extra: Readonly<Record<string, unknown>>) => boolean;
}
export type BrowserOwnerProof = {
    readonly ok: true;
} | {
    readonly ok: false;
    readonly status: 400 | 401 | 403 | 503;
    readonly code: 'owner-proof' | 'owner-auth-unavailable' | 'owner-delegate' | 'owner-delegate-scope' | 'on-behalf-of';
    readonly error: string;
};
/** Return a scoped token's decision for an explicitly mapped control route, with no audit side effect. */
export declare function scopedOwnerControl(request: Pick<IncomingMessage, 'headers' | 'url' | 'method'>): boolean | undefined;
/** Whether a request presents an owner delegate, a good one or not. */
export declare const bringsDelegate: (request: Pick<IncomingMessage, "headers">) => boolean;
/**
 * The delegate as the one ground of a control request: at the own port for other hosts (src/peer-door.ts), where neither the
 * place a request comes from nor a browser's login counts. One without a scope acts as the owner; one with a scope opens the
 * routes its scope names and no other.
 * @returns the proof, its audit still to be written, or what the delegate lacks; undefined when the request brings none.
 */
export declare function delegateAlone(request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>): DeferredOwnerProof | Extract<BrowserOwnerProof, {
    ok: false;
}> | undefined;
/** A face that keeps no line of a request says so: one of many of a kind whose first was kept, or a part of one that is. */
export declare function keepNoLine(request: object): void;
/** Keep what a delegate did by way of a face that asks for no proof itself. One that does wrote its line, with what was done. */
export declare function keepDelegateUse(request: object, proof: DeferredOwnerProof): void;
/** Scoped reads and reads with delegated attribution require and audit owner proof. */
export declare function needsTeamDelegateProof(request: IncomingMessage): boolean;
/**
 * `probe` (#1213) is for a caller that only asks who is calling and refuses nothing on the answer: it keeps no refusal.
 * Verify the original request as the Host's authenticated browser owner. Never rebuild its authority, trust proxy headers
 * independently, copy credentials to another request, or accept an API operator merely because it is authenticated.
 */
export declare function browserOwnerProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, options: {
    readonly delegate?: boolean;
    readonly deferAudit: true;
}): DeferredOwnerProof | Extract<BrowserOwnerProof, {
    ok: false;
}>;
export declare function browserOwnerProof(connection: unknown, request: Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>, options?: {
    readonly delegate?: boolean;
    readonly probe?: boolean;
}): BrowserOwnerProof;
