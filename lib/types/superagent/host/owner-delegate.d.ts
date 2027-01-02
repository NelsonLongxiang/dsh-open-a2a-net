import { type AuditLimits } from './audit-rotation.ts';
import type { IncomingMessage } from 'node:http';
import { type OwnerAction } from './owner-delegate-scope.ts';
/** The request header that carries a delegate token. */
export declare const OWNER_DELEGATE_HEADER = "x-dsh-owner-delegate";
/** Optional caller attribution header (#951 S3, e.g. `user-serve:<instance>` or CLI label); never grants authority. */
export declare const OWNER_DELEGATE_CALLER_HEADER = "x-dsh-owner-caller";
/** Maximum audit rows returned by {@link readOwnerDelegateAudit}. */
export declare const OWNER_DELEGATE_AUDIT_LIMIT_MAX = 200;
/** Default audit rows returned by {@link readOwnerDelegateAudit}. */
export declare const OWNER_DELEGATE_AUDIT_LIMIT_DEFAULT = 50;
/** Sanitize an optional caller header (#951 S3). Invalid or empty values are omitted without affecting authorization. */
export declare function readOwnerDelegateCaller(raw: string | string[] | undefined): string | undefined;
/** One parsed row from `owner-delegates-audit.jsonl` (#951 S3). */
export interface OwnerDelegateAuditEntry {
    readonly at: string;
    readonly id: string | null;
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly action?: string;
    readonly target?: string;
    readonly caller?: string;
    readonly request_id?: string;
    readonly outcome?: string;
    readonly [key: string]: unknown;
}
/**
 * Read recent owner-delegate audit lines, optionally filtered to one delegate (#951 S3, #990 bounded tail).
 * Walks backwards from EOF in bounded chunks instead of loading the entire audit file into V8 heap,
 * segment by segment: the live file first, then its archive segments newest first (#1092 follow-up),
 * so a rotated history stays readable without ever loading a whole segment into heap.
 * Returns newest entries first; absent files or malformed lines fail safe as skipped/empty.
 */
export declare function readOwnerDelegateAudit(auditPath: string, options?: {
    readonly delegateId?: string;
    readonly limit?: number;
    readonly maxScanBytes?: number;
    readonly maxSegments?: number; /** Keeps only the rows this accepts; the limit counts the rows kept (#931 R2c: one team's rows among all the node's). */
    readonly match?: (row: OwnerDelegateAuditEntry) => boolean;
}): OwnerDelegateAuditEntry[];
/** One issued delegate, as stored (never the token itself). */
export interface OwnerDelegateRecord {
    readonly id: string;
    readonly name: string;
    readonly sha256: string;
    readonly createdAt: string;
    readonly expiresAt: string | null;
    readonly revokedAt: string | null;
    readonly scope?: readonly OwnerAction[];
}
/** What a check of a presented token found. */
export type OwnerDelegateCheck = {
    readonly ok: true;
    readonly id: string;
    readonly name: string;
    readonly scope?: readonly OwnerAction[];
} | {
    readonly ok: false;
    readonly reason: 'absent' | 'unknown' | 'revoked' | 'expired' | 'store';
};
/**
 * Parse the store file's text; anything malformed reads as no delegates (fail closed).
 * @param text - the file's contents.
 * @returns the records.
 */
export declare function parseOwnerDelegates(text: string): OwnerDelegateRecord[];
/** The host's delegate book: reads the store on every check, appends the audit line on every accepted use. */
export declare class OwnerDelegates {
    private readonly storePath;
    private readonly auditPath;
    private readonly now;
    private readonly limits;
    /**
     * @param storePath - `<dsh-home>/a2a/owner-delegates.json`.
     * @param auditPath - `<dsh-home>/a2a/owner-delegates-audit.jsonl`.
     * @param now - the clock.
     * @param limits - audit retention thresholds (default: 50 MiB or 30 days, whichever comes first).
     */
    constructor(storePath: string, auditPath: string, now?: () => Date, limits?: AuditLimits);
    /**
     * Check a presented token.
     * @param token - the header's value.
     * @returns which delegate it is, or why not.
     */
    check(token: string): OwnerDelegateCheck;
    /** Re-read the book before a scheduled action so revocation or expiry stops it. */
    scheduledDelegateActive(id: string): boolean;
    /** Whether a delegate is the owner's no more: revoked, expired, or gone from the book. As long as the book cannot be read nobody knows. */
    ended(id: string): boolean;
    /** Write a release timer audit without presenting a new owner proof. */
    auditReleaseTimer(extra: Readonly<Record<string, unknown>>): boolean;
    /**
     * Record one accepted use. An audit that cannot be written refuses the use (the owner must be able to see it).
     * @param who - the delegate.
     * @param request - the request it authorized.
     * @param extra - what the route did (#951): action, target, sizes; never the text itself.
     * @returns whether the line was written.
     */
    audit(who: {
        readonly id: string | null;
        readonly name: string;
    }, request: Pick<IncomingMessage, 'method' | 'url'>, extra?: Readonly<Record<string, unknown>>): boolean;
}
/**
 * Issue a delegate into the store file (the browser owner's face and `a2a-net user issue` write the same shape).
 * @param storePath - the store file.
 * @param name - who it is for.
 * @param days - lifetime in days; 0 or less = no end.
 * @param io - file access and randomness.
 * @param io.read - read the store, or undefined when absent.
 * @param io.write - replace the store atomically.
 * @param io.random - a fresh random token and id.
 * @param io.now - the clock.
 * @returns the new record and its token (shown once, never stored).
 */
export declare function issueOwnerDelegate(storePath: string, name: string, days: number, io: {
    readonly read: (path: string) => string | undefined;
    readonly write: (path: string, text: string) => void;
    readonly random: () => {
        readonly token: string;
        readonly id: string;
    };
    readonly now: () => Date;
}, scope?: readonly OwnerAction[]): {
    readonly record: OwnerDelegateRecord;
    readonly token: string;
};
/**
 * Revoke a delegate by id.
 * @param storePath - the store file.
 * @param id - the delegate.
 * @param io - file access and the clock.
 * @param io.read - read the store.
 * @param io.write - replace the store atomically.
 * @param io.now - the clock.
 * @returns whether a live delegate with that id was revoked.
 */
export declare function revokeOwnerDelegate(storePath: string, id: string, io: {
    readonly read: (path: string) => string | undefined;
    readonly write: (path: string, text: string) => void;
    readonly now: () => Date;
}): boolean;
