/**
 * Persisted session-node join intent (`<dsh-home>/a2a/joined.json`). A join
 * is a user gesture over a durable session, but the node it mounts lives and
 * dies with the session's Agent instance — page reloads and host restarts
 * dispose Agents, which silently dropped every join. The store keeps the
 * intent across those lifecycles: the plugin remounts the node whenever the
 * session's Agent comes back, until the user leaves (the only intent
 * remover; disposal alone never unpersists).
 * @module @nelsonlongxiang/dsh-open-a2a-net/joined-store
 */
/**
 * Hard cap on remembered join intents. Ids of deleted sessions linger
 * harmlessly (no Agent ever comes back for them); the cap bounds the file,
 * keeping the most recent intents (peer-store's bound rationale).
 *
 * #1408: 64 was below what a long-lived team host joins (archived and deleted
 * ids are kept on purpose, see the archive prune), so the oldest intents —
 * the long-standing seats — fell off the end, silently, and the host only
 * showed it after a restart. 512 keeps the file small (a few tens of KB) and
 * the {@link JoinedSessions.setProtected} order evicts dead ids first.
 */
export declare const JOIN_CAP = 512;
/** The persisted intent document (whole-file read/write, small by design). */
export interface JoinedSnapshot {
    readonly sessions: readonly string[];
}
/**
 * Outcome of reading `joined.json` during {@link JoinedSessions.reload}:
 * - `'valid'`: a valid snapshot was read and replaced the in-memory set.
 * - `'absent'`: no file existed on disk; `isCorrupt()` cleared and memory was preserved.
 * - `'corrupt'`: file existed but was unreadable or malformed; `isCorrupt()` set and memory was preserved.
 * - `'memory-only'`: store was constructed with an empty path (no backing file).
 */
export type JoinedReloadResult = 'valid' | 'absent' | 'corrupt' | 'memory-only';
/** Two-phase handle returned by {@link JoinedSessions.prepareRemove} for atomic multi-store leave. */
export interface StagedJoinedRemove {
    readonly commit: () => void;
    readonly abort: () => void;
}
/**
 * Bounded set of session ids whose user joined them to the A2A network,
 * with whole-file persistence. Pure of any registry knowledge: callers ask
 * {@link has} when an Agent appears and record {@link add} / {@link remove}
 * on the join and leave operations.
 */
export declare class JoinedSessions {
    private readonly path;
    /** Session ids, most recently joined first. */
    private ids;
    private readonly listeners;
    /** #1408: whether the last read found a file it could not take as a join document. */
    private corrupt;
    /** #1408: entries the cap evicts only after every unprotected one; undefined keeps the plain most-recent cut. */
    private protectedEntry;
    /**
     * @param path - persistence file (`<dsh-home>/a2a/joined.json`); empty = no persistence.
     */
    constructor(path: string);
    /**
     * Whether the session's join intent is remembered.
     * @param id - the session id to check.
     * @returns whether the intent is present.
     */
    has(id: string): boolean;
    /**
     * Every remembered join intent, most recently joined first.
     * @returns the remembered session ids.
     */
    list(): readonly string[];
    /**
     * #1408: whether the persisted file existed at the last read but was not a
     * join document (unparsable, truncated by a crash mid-write, or another
     * shape). The intents then read as empty — the store's long-standing
     * contract — and callers that delete things for want of an intent must
     * hold off: an empty reading is not the user leaving. The unreadable bytes
     * are kept beside the file (`joined.json.corrupt-<hash>`) for recovery.
     * @returns whether the last read found the file corrupt.
     */
    isCorrupt(): boolean;
    /**
     * #1408: tell the cap which intents to keep longest. When an add pushes the
     * set past {@link JOIN_CAP}, the oldest unprotected intents go first; a
     * protected one goes only when nothing else is left to evict, so the bound
     * always holds. The intent just added is never the one evicted. A throwing
     * predicate counts as unprotected.
     * @param predicate - whether an intent must be kept (live, on a canvas, a team seat); undefined restores the plain cut.
     */
    setProtected(predicate: ((id: string) => boolean) | undefined): void;
    /**
     * Remember one join intent, most-recent first, bounded by {@link JOIN_CAP}
     * (the oldest intent beyond the cap is forgotten, unprotected ones first).
     *
     * #1408 fail-closed join: when backed by a file, reads any valid disk
     * snapshot first so sibling disk intents are preserved, writes the updated
     * snapshot to disk BEFORE mutating memory, and throws if persistence fails —
     * keeping memory, mounted nodes, and `joined.json` consistent so a subsequent
     * {@link reload} cannot silently evict a seat whose join returned success.
     * @param id - the joined session id.
     */
    add(id: string): void;
    /**
     * Stage a fail-closed removal of one join intent without mutating memory or
     * replacing `joined.json` yet, so callers coordinating a second store (e.g.
     * canvas revocation) can abort cleanly before committing either side.
     * @param id - the session id whose intent is to be removed.
     */
    prepareRemove(id: string): StagedJoinedRemove;
    /**
     * Forget one join intent (the leave operation; a no-op when absent in both
     * memory and the persisted file).
     *
     * #1408 fail-closed leave: when backed by a file, inspects disk too so a
     * disk-only intent is removed, persists the updated snapshot BEFORE mutating
     * memory, and throws if the file is unreadable/corrupt or the write fails —
     * leaving memory untouched so the caller never reports success while an old
     * disk intent remains able to resurrect the seat.
     * @param id - the session id whose intent is removed.
     */
    remove(id: string): void;
    /**
     * #114 S6: observe changes — the listener runs after every write that
     * changed the store (never on restore or reload). A throwing listener
     * cannot break the write.
     * @returns the unsubscribe function.
     */
    onChange(listener: () => void): () => void;
    private notify;
    /**
     * F7 / #1408: re-read the persisted snapshot into memory.
     * - Valid file: replaces memory with the file's intents and returns `'valid'`.
     * - Absent file: clears `isCorrupt()`, preserves memory, and returns `'absent'`.
     * - Corrupt/unreadable file: sets `isCorrupt()`, preserves memory, and returns `'corrupt'`.
     * - Unbacked store (`path === ''`): returns `'memory-only'`.
     */
    reload(): JoinedReloadResult;
    /** Cut a most-recent-first list to the cap: unprotected intents leave from the oldest end first. */
    private bounded;
    /** Inspect the persisted file without mutating `this.ids`. */
    private readDiskSnapshot;
    /** Load a persisted snapshot on construction or reload, if present and valid. */
    private restore;
    /** #1408: flag the corrupt reading and keep its bytes once per distinct content (a reload re-reads the same file). */
    private markCorrupt;
    /** #1408: the sibling temporaries a write leaves when the host dies between writing and renaming them (boot only). */
    private clearInterruptedWrites;
    /**
     * Persist the intent set (no-op when no path was configured). #1408: the
     * write goes to a sibling temporary file, flushed to disk and renamed over
     * the store (canvas-store's order), so a host killed mid-write (an
     * out-of-memory abort, a power cut) leaves the old document or the new one,
     * never a truncated one. Always fails closed (throws on write failure) so
     * memory never silently diverges from a valid on-disk snapshot.
     */
    private writeSnapshot;
}
