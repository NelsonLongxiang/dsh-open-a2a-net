/** One file's ceiling, in bytes (64 MiB; design §8). */
export declare const BLOB_FILE_MAX: number;
/** The store's ceiling, in bytes (1 GiB). */
export declare const BLOB_TOTAL_MAX: number;
/** The store's ceiling, in blobs. */
export declare const BLOB_COUNT_MAX = 256;
/** How long a grant lets its target pull (24h). */
export declare const BLOB_GRANT_TTL_MS: number;
/** A sanitized file name's length cap. */
export declare const BLOB_NAME_MAX = 120;
/** A task id a grant may carry. */
export declare const BLOB_TASK_RE: RegExp;
/** One grant: `to` may pull `sha256` until `expiresAt`. */
export interface BlobGrant {
    readonly sha256: string;
    readonly size: number;
    readonly name: string;
    /** The target team or handle, exactly as the sender routed to it. */
    readonly to: string;
    /** The staging session (or CLI handle). */
    readonly by: string;
    readonly grantedAt: number;
    readonly expiresAt: number;
    /** The task the send went out in, when known. */
    readonly taskId?: string;
    /** How many times the target pulled it, and when first (absent: never). */
    readonly fetches?: number;
    readonly firstFetchedAt?: number;
}
/** The store's occupancy and ceilings (live grants only). */
export interface BlobUsage {
    readonly files: number;
    readonly bytes: number;
    readonly maxFiles: number;
    readonly maxBytes: number;
    readonly fileMax: number;
    readonly ttlMs: number;
}
export type RevokeResult = {
    readonly ok: true;
    readonly sha256: string;
    readonly to: string;
    readonly reclaimed: boolean;
    readonly bytes: number;
} | {
    readonly ok: false;
    readonly code: 'bad-request' | 'not-found';
    readonly error: string;
};
export type StageResult = {
    readonly ok: true;
    readonly sha256: string;
    readonly size: number;
    readonly name: string;
    readonly expiresAt: number;
} | {
    readonly ok: false;
    readonly code: 'bad-request' | 'too-large' | 'full';
    readonly error: string;
};
/** A conditional lease: rollback can remove only the exact fresh grant this call wrote. */
export type BlobStageLease = Extract<StageResult, {
    ok: true;
}> & {
    readonly fresh: boolean;
    readonly rollback: () => boolean;
};
/** Not an A2A address. Only the owning host's local ticket receiver may admit this audience. */
export declare const LOCAL_TICKET_BLOB_PREFIX = "local-ticket:";
/** A file name that can only land inside the inbox: no path, no `..`, no control characters, bounded. */
export declare function sanitizeBlobName(name: string): string;
/** The one-line reference a session message carries (design §3.1). */
export declare function formatFileRef(ref: {
    sha256: string;
    size: number;
    name: string;
    from: string;
}): string;
/** Parse a reference line (anywhere in a message); undefined when it is not a well-formed v1 reference. */
export declare function parseFileRef(text: string): {
    sha256: string;
    size: number;
    name: string;
    from: string;
} | undefined;
/** A same-host local file reference (#922): points directly at a local path with its sha256 (no byte copy, no grant). */
export interface LocalFileRef {
    readonly local: true;
    readonly sha256: string;
    readonly size: number;
    readonly name: string;
    readonly path: string;
}
/** Max encoded length of a BLOB_NAME_MAX (120 UTF-16 unit) name: 3-byte UTF-8 chars expand 9x under encodeURIComponent. */
export declare const LOCAL_NAME_ENCODED_MAX: number;
/** Max UTF-8 byte length of a local filesystem path carried in a same-host reference (matches POSIX PATH_MAX). */
export declare const LOCAL_PATH_BYTES_MAX = 4096;
/** Max encoded length of a LOCAL_PATH_BYTES_MAX path (every byte percent-encoded is 3 ASCII chars). */
export declare const LOCAL_PATH_ENCODED_MAX: number;
/** Format a same-host local reference line (#922). */
export declare function formatLocalFileRef(ref: {
    sha256: string;
    size: number;
    name: string;
    path: string;
}): string;
/** Parse a same-host local reference line (#922); undefined when malformed, non-absolute, or beyond local path limits. */
export declare function parseLocalFileRef(text: string): LocalFileRef | undefined;
export declare class BlobStore {
    private readonly root;
    private readonly now;
    private grants;
    /**
     * @param root - the store's directory (`<home>/a2a`); '' = in-memory grants and no blob files (tests of the grant logic only).
     * @param now - clock (tests).
     */
    constructor(root: string, now?: () => number);
    private get grantsFile();
    private blobPath;
    /** Stage bytes for `to`; a repeat of the same (sha256, to) only extends the grant. */
    stage(bytes: Uint8Array, meta: {
        name: string;
        to: string;
        by: string;
        taskId?: string;
    }): StageResult;
    /** Stage without renewing a prior live grant; a concurrent stage/fetch never gets rolled back by this lease. */
    lease(bytes: Uint8Array, meta: {
        name: string;
        to: string;
        by: string;
        taskId?: string;
    }): BlobStageLease | Extract<StageResult, {
        ok: false;
    }>;
    /**
     * The live grant that lets one of `callerTeams` pull `sha256`, if any. `callerTeams` are the
     * teams the WIRE FACE proved for the caller (OriginClaim + membership) — never self-described.
     */
    grantFor(sha256: string, callerTeams: readonly string[]): BlobGrant | undefined;
    /** The bytes of a granted blob (undefined when the file is gone or does not hash back). */
    read(grant: BlobGrant): Uint8Array | undefined;
    /** Live grants (for the state face). */
    list(): readonly BlobGrant[];
    /** The live grants `by` made, newest first. */
    grantsBy(by: string): readonly BlobGrant[];
    /** The store's occupancy (blobs live grants name) and its ceilings. */
    usage(): BlobUsage;
    /** Record the task a send went out in on the grants it staged (only `by`'s, only where none is recorded). */
    tagTask(sha256: string, to: string, by: string, taskId: string): void;
    /** The target pulled this grant's blob: count it, and keep when it first did (that sender's grant only). */
    noteFetch(grant: BlobGrant): void;
    /**
     * Revoke `by`'s grant of `sha256` to `to`. Only the sender that made the grant revokes it; for anyone
     * else the answer is the one a missing grant gets (no existence oracle). A blob no grant names any
     * more is deleted, and its bytes are free at once.
     */
    revoke(sha256: string, to: string, by: string): RevokeResult;
    private hasBlob;
    /** Blobs some live grant still names, with their sizes. */
    private liveBlobs;
    /** Drop expired grants and every blob file no live grant names. */
    private sweep;
    /** Write `next` and only then make it the store's state: a failed write throws with the state unchanged. */
    private commit;
    private persist;
    private write;
    private restore;
}
