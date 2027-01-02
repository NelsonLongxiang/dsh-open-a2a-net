/**
 * Whether a Claude Code session asks nobody before its steps any more, as its log has it: a line of its own says which way it
 * asks, each time that was chosen in its window and, between much else, again and again after that.
 * @module @nelsonlongxiang/dsh-open-a2a-net/permission-mode
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
/** So much of a log is read at its end when it is looked at for the first time. Two of these lines are seldom a megabyte apart. */
export const MODE_READ_MAX = 4 * 1024 * 1024;
/** So many logs are known at once; then it begins anew. */
const KNOWN_MAX = 1000;
const LINE = Buffer.from('"permission-mode"');
/** What was found in each log, and up to where it was read: only what was written after that is read the next time. */
const known = new Map();
/** @returns whether the last of these lines says so; false as well for a log that says nothing of it, or cannot be read. */
export function asksNobody(path) {
    try {
        const { size } = statSync(path), before = known.get(path), past = before !== undefined && before.size <= size ? before : undefined;
        if (past?.size === size)
            return past.mode === 'bypassPermissions';
        const from = Math.max(past?.size ?? 0, size - MODE_READ_MAX), bytes = Buffer.alloc(size - from), file = openSync(path, 'r');
        try {
            readSync(file, bytes, 0, bytes.length, from);
        }
        finally {
            closeSync(file);
        }
        // A line that is being written is read when it is whole.
        const whole = bytes.lastIndexOf(10) + 1;
        let mode = past?.mode;
        for (let at = bytes.lastIndexOf(LINE, whole); at >= 0; at = at === 0 ? -1 : bytes.lastIndexOf(LINE, at - 1)) {
            const row = rowAt(bytes, at, whole);
            if (row?.type === 'permission-mode') {
                mode = row.permissionMode;
                break;
            }
        }
        if (known.size >= KNOWN_MAX)
            known.clear();
        known.set(path, { size: from + whole, mode });
        return mode === 'bypassPermissions';
    }
    catch {
        return false;
    }
}
function rowAt(bytes, at, whole) {
    const end = bytes.indexOf(10, at);
    try {
        return JSON.parse(bytes.toString('utf8', bytes.lastIndexOf(10, at) + 1, end < 0 ? whole : end));
    }
    catch {
        return undefined;
    }
}
