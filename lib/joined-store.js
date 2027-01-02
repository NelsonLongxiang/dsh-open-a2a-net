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
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
export const JOIN_CAP = 512;
/**
 * Bounded set of session ids whose user joined them to the A2A network,
 * with whole-file persistence. Pure of any registry knowledge: callers ask
 * {@link has} when an Agent appears and record {@link add} / {@link remove}
 * on the join and leave operations.
 */
export class JoinedSessions {
    path;
    /** Session ids, most recently joined first. */
    ids = [];
    listeners = new Set();
    /** #1408: whether the last read found a file it could not take as a join document. */
    corrupt = false;
    /** #1408: entries the cap evicts only after every unprotected one; undefined keeps the plain most-recent cut. */
    protectedEntry;
    /**
     * @param path - persistence file (`<dsh-home>/a2a/joined.json`); empty = no persistence.
     */
    constructor(path) {
        this.path = path;
        this.clearInterruptedWrites();
        this.restore();
    }
    /**
     * Whether the session's join intent is remembered.
     * @param id - the session id to check.
     * @returns whether the intent is present.
     */
    has(id) {
        return this.ids.includes(id);
    }
    /**
     * Every remembered join intent, most recently joined first.
     * @returns the remembered session ids.
     */
    list() {
        return [...this.ids];
    }
    /**
     * #1408: whether the persisted file existed at the last read but was not a
     * join document (unparsable, truncated by a crash mid-write, or another
     * shape). The intents then read as empty — the store's long-standing
     * contract — and callers that delete things for want of an intent must
     * hold off: an empty reading is not the user leaving. The unreadable bytes
     * are kept beside the file (`joined.json.corrupt-<hash>`) for recovery.
     * @returns whether the last read found the file corrupt.
     */
    isCorrupt() {
        return this.corrupt;
    }
    /**
     * #1408: tell the cap which intents to keep longest. When an add pushes the
     * set past {@link JOIN_CAP}, the oldest unprotected intents go first; a
     * protected one goes only when nothing else is left to evict, so the bound
     * always holds. The intent just added is never the one evicted. A throwing
     * predicate counts as unprotected.
     * @param predicate - whether an intent must be kept (live, on a canvas, a team seat); undefined restores the plain cut.
     */
    setProtected(predicate) {
        this.protectedEntry = predicate;
    }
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
    add(id) {
        const before = this.ids.join('\n');
        let base = this.ids;
        if (this.path !== '') {
            const disk = this.readDiskSnapshot();
            if (disk.kind === 'valid')
                base = disk.sessions;
        }
        const nextIds = this.bounded([id, ...base.filter(entry => entry !== id)]);
        this.writeSnapshot(nextIds);
        this.ids = nextIds;
        if (this.ids.join('\n') !== before)
            this.notify();
    }
    /**
     * Stage a fail-closed removal of one join intent without mutating memory or
     * replacing `joined.json` yet, so callers coordinating a second store (e.g.
     * canvas revocation) can abort cleanly before committing either side.
     * @param id - the session id whose intent is to be removed.
     */
    prepareRemove(id) {
        if (id === '')
            return { commit: () => { }, abort: () => { } };
        if (this.path === '') {
            let settled = false;
            return {
                commit: () => {
                    if (settled)
                        return;
                    settled = true;
                    if (!this.has(id))
                        return;
                    this.ids = this.ids.filter(entry => entry !== id);
                    this.notify();
                },
                abort: () => { settled = true; },
            };
        }
        const disk = this.readDiskSnapshot();
        if (disk.kind === 'corrupt') {
            throw new Error(`cannot persist leave: ${disk.error}`);
        }
        const inMemory = this.has(id);
        const onDisk = disk.kind === 'valid' && disk.sessions.includes(id);
        if (!inMemory && !onDisk)
            return { commit: () => { }, abort: () => { } };
        const base = disk.kind === 'valid' ? disk.sessions : this.ids;
        const nextIds = base.filter(entry => entry !== id);
        const body = JSON.stringify({ sessions: [...nextIds] });
        const temp = `${this.path}.tmp-${randomUUID()}`;
        mkdirSync(dirname(this.path), { recursive: true });
        try {
            writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
            const fd = openSync(temp, 'r+');
            try {
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
        }
        catch (error) {
            try {
                unlinkSync(temp);
            }
            catch { /* nothing was left behind */ }
            throw error;
        }
        let settled = false;
        return {
            commit: () => {
                if (settled)
                    return;
                settled = true;
                try {
                    renameSync(temp, this.path);
                    if (process.platform !== 'win32') {
                        try {
                            const dir = openSync(dirname(this.path), 'r');
                            try {
                                fsyncSync(dir);
                            }
                            finally {
                                closeSync(dir);
                            }
                        }
                        catch { /* best effort */ }
                    }
                }
                catch (error) {
                    // Never fall back to in-place writeFileSync(this.path): that can truncate the prior valid snapshot before failing.
                    try {
                        unlinkSync(temp);
                    }
                    catch { /* nothing was left behind */ }
                    throw error;
                }
                this.corrupt = false;
                this.ids = nextIds;
                this.notify();
            },
            abort: () => {
                if (settled)
                    return;
                settled = true;
                try {
                    unlinkSync(temp);
                }
                catch { /* already gone */ }
            },
        };
    }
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
    remove(id) {
        this.prepareRemove(id).commit();
    }
    /**
     * #114 S6: observe changes — the listener runs after every write that
     * changed the store (never on restore or reload). A throwing listener
     * cannot break the write.
     * @returns the unsubscribe function.
     */
    onChange(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
    notify() {
        for (const listener of this.listeners) {
            try {
                listener();
            }
            catch { /* a listener's failure is its own */ }
        }
    }
    /**
     * F7 / #1408: re-read the persisted snapshot into memory.
     * - Valid file: replaces memory with the file's intents and returns `'valid'`.
     * - Absent file: clears `isCorrupt()`, preserves memory, and returns `'absent'`.
     * - Corrupt/unreadable file: sets `isCorrupt()`, preserves memory, and returns `'corrupt'`.
     * - Unbacked store (`path === ''`): returns `'memory-only'`.
     */
    reload() {
        return this.restore();
    }
    /** Cut a most-recent-first list to the cap: unprotected intents leave from the oldest end first. */
    bounded(ids) {
        if (ids.length <= JOIN_CAP)
            return ids;
        const keep = this.protectedEntry;
        if (keep === undefined)
            return ids.slice(0, JOIN_CAP);
        const out = [...ids];
        let excess = out.length - JOIN_CAP;
        // Index 0 is the intent being added: it stays.
        for (let index = out.length - 1; index > 0 && excess > 0; index -= 1) {
            let guarded = false;
            try {
                guarded = keep(out[index]);
            }
            catch {
                guarded = false;
            }
            if (guarded)
                continue;
            out.splice(index, 1);
            excess -= 1;
        }
        return excess > 0 ? out.slice(0, JOIN_CAP) : out;
    }
    /** Inspect the persisted file without mutating `this.ids`. */
    readDiskSnapshot() {
        // An absent file is a store nobody wrote yet (or one an operator removed): no intents to read, nothing corrupt.
        if (!existsSync(this.path))
            return { kind: 'absent' };
        let raw;
        try {
            raw = readFileSync(this.path, 'utf8');
        }
        catch (error) {
            // Present but unreadable: the intents are unknown, which callers must not read as "none".
            this.corrupt = true;
            return { kind: 'corrupt', error: error instanceof Error ? error.message : String(error) };
        }
        let sessions;
        try {
            sessions = JSON.parse(raw)?.sessions;
        }
        catch {
            sessions = undefined;
        }
        if (!Array.isArray(sessions)) {
            // A corrupt store is not fatal: the user re-joins; nothing else is lost. It is said, though (#1408), and kept.
            this.markCorrupt(raw);
            return { kind: 'corrupt', error: 'joined.json is not a valid join document' };
        }
        return {
            kind: 'valid',
            sessions: sessions.filter((entry) => typeof entry === 'string' && entry !== '').slice(0, JOIN_CAP),
        };
    }
    /** Load a persisted snapshot on construction or reload, if present and valid. */
    restore() {
        if (this.path === '')
            return 'memory-only';
        const disk = this.readDiskSnapshot();
        if (disk.kind === 'absent') {
            this.corrupt = false;
            return 'absent';
        }
        if (disk.kind === 'corrupt')
            return 'corrupt';
        this.corrupt = false;
        this.ids = disk.sessions;
        return 'valid';
    }
    /** #1408: flag the corrupt reading and keep its bytes once per distinct content (a reload re-reads the same file). */
    markCorrupt(raw) {
        this.corrupt = true;
        try {
            const copy = `${this.path}.corrupt-${createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)}`;
            if (!existsSync(copy))
                writeFileSync(copy, raw, { mode: 0o600 });
        }
        catch {
            // Keeping the bytes is a courtesy for recovery; the flag is what callers act on.
        }
    }
    /** #1408: the sibling temporaries a write leaves when the host dies between writing and renaming them (boot only). */
    clearInterruptedWrites() {
        if (this.path === '')
            return;
        const prefix = `${basename(this.path)}.tmp-`;
        try {
            for (const name of readdirSync(dirname(this.path))) {
                if (name.startsWith(prefix)) {
                    try {
                        unlinkSync(join(dirname(this.path), name));
                    }
                    catch { /* a leftover is harmless */ }
                }
            }
        }
        catch {
            // No directory yet: nothing was ever written.
        }
    }
    /**
     * Persist the intent set (no-op when no path was configured). #1408: the
     * write goes to a sibling temporary file, flushed to disk and renamed over
     * the store (canvas-store's order), so a host killed mid-write (an
     * out-of-memory abort, a power cut) leaves the old document or the new one,
     * never a truncated one. Always fails closed (throws on write failure) so
     * memory never silently diverges from a valid on-disk snapshot.
     */
    writeSnapshot(ids) {
        if (this.path === '')
            return;
        const body = JSON.stringify({ sessions: [...ids] });
        const temp = `${this.path}.tmp-${randomUUID()}`;
        mkdirSync(dirname(this.path), { recursive: true });
        try {
            writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
            const fd = openSync(temp, 'r+');
            try {
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            renameSync(temp, this.path);
            if (process.platform !== 'win32') {
                // The rename itself reaches the disk with the directory; a failure here leaves the new document in place.
                try {
                    const dir = openSync(dirname(this.path), 'r');
                    try {
                        fsyncSync(dir);
                    }
                    finally {
                        closeSync(dir);
                    }
                }
                catch { /* best effort */ }
            }
        }
        catch (error) {
            // Never fall back to in-place writeFileSync(this.path): preserve the prior valid snapshot byte-for-byte on failure.
            try {
                unlinkSync(temp);
            }
            catch { /* nothing was left behind */ }
            throw error;
        }
    }
}
