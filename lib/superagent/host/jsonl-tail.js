/**
 * Bounded reverse-chunked reader for append-only UTF-8 `.jsonl` logs (#990).
 *
 * Reads backwards from EOF via fd offsets in fixed chunks and splits strictly on raw `0x0a` (`\n`)
 * bytes so multi-byte UTF-8 sequences crossing chunk boundaries stay lossless. Stops immediately
 * once the caller has collected enough records, and enforces hard caps on scanned bytes and single
 * line length so multi-tens-of-MB append-only logs never trigger full-file `readFileSync` spikes.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/jsonl-tail
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
/** Default chunk size walked backwards from EOF (64 KiB). */
export const JSONL_TAIL_CHUNK_BYTES = 64 * 1024;
/** Hard ceiling on total bytes scanned backwards from EOF (8 MiB). */
export const JSONL_TAIL_MAX_SCAN_BYTES = 8 * 1024 * 1024;
/** Hard ceiling on any single line buffered across chunk boundaries (1 MiB). */
export const JSONL_TAIL_MAX_LINE_BYTES = 1 * 1024 * 1024;
const NEWLINE = 0x0a;
/**
 * Iterate non-empty lines of a UTF-8 `.jsonl` file from newest to oldest without loading the full file.
 * Return `false` from `onLine` to stop scanning immediately. Missing or unreadable files throw nothing
 * and return `{ bytesRead: 0, truncated: false }`.
 */
export function forEachJsonlTailLine(filePath, onLine, options = {}) {
    const chunkBytes = Math.max(1, Math.floor(options.chunkBytes ?? JSONL_TAIL_CHUNK_BYTES));
    const maxScanBytes = Math.max(1, Math.floor(options.maxScanBytes ?? JSONL_TAIL_MAX_SCAN_BYTES));
    const maxLineBytes = Math.max(1, Math.floor(options.maxLineBytes ?? JSONL_TAIL_MAX_LINE_BYTES));
    let fd;
    try {
        fd = openSync(filePath, 'r');
    }
    catch {
        return { bytesRead: 0, truncated: false };
    }
    let bytesRead = 0;
    let truncated = false;
    try {
        const size = fstatSync(fd).size;
        if (size <= 0)
            return { bytesRead: 0, truncated: false };
        let pos = size;
        let carry = Buffer.alloc(0);
        let carryOversized = false;
        const emitSegment = (segment) => {
            if (carryOversized) {
                carry = Buffer.alloc(0);
                carryOversized = false;
                return true;
            }
            if (carry.length > 0) {
                if (segment.length + carry.length > maxLineBytes) {
                    carry = Buffer.alloc(0);
                    return true;
                }
                const combined = Buffer.concat([segment, carry]);
                carry = Buffer.alloc(0);
                const text = combined.toString('utf8').trim();
                return text === '' ? true : onLine(text);
            }
            if (segment.length > maxLineBytes)
                return true;
            const text = segment.toString('utf8').trim();
            return text === '' ? true : onLine(text);
        };
        while (pos > 0 && bytesRead < maxScanBytes) {
            const toRead = Math.min(chunkBytes, pos, maxScanBytes - bytesRead);
            pos -= toRead;
            const buf = Buffer.allocUnsafe(toRead);
            let filled = 0;
            while (filled < toRead) {
                const n = readSync(fd, buf, filled, toRead - filled, pos + filled);
                if (n <= 0)
                    break;
                filled += n;
            }
            if (filled <= 0)
                break;
            bytesRead += filled;
            const view = buf.subarray(0, filled);
            let end = view.length;
            let nl = view.lastIndexOf(NEWLINE, end - 1);
            if (nl < 0) {
                if (!carryOversized) {
                    if (view.length + carry.length > maxLineBytes) {
                        carry = Buffer.alloc(0);
                        carryOversized = true;
                    }
                    else {
                        carry = carry.length > 0 ? Buffer.concat([view, carry]) : Buffer.from(view);
                    }
                }
                continue;
            }
            // Trailing segment after the last newline joins with any carry from the newer chunk.
            if (!emitSegment(view.subarray(nl + 1, end))) {
                return { bytesRead, truncated: pos > 0 };
            }
            end = nl;
            // Middle complete lines within this chunk (newest to oldest).
            while (end > 0) {
                nl = view.lastIndexOf(NEWLINE, end - 1);
                if (nl < 0)
                    break;
                if (!emitSegment(view.subarray(nl + 1, end))) {
                    return { bytesRead, truncated: pos > 0 };
                }
                end = nl;
            }
            // Leading bytes before the first newline in this chunk belong to the line spanning `pos`.
            if (end > 0) {
                if (end > maxLineBytes) {
                    carry = Buffer.alloc(0);
                    carryOversized = true;
                }
                else {
                    carry = Buffer.from(view.subarray(0, end));
                    carryOversized = false;
                }
            }
        }
        if (pos === 0) {
            if (carry.length > 0 && !carryOversized) {
                const text = carry.toString('utf8').trim();
                if (text !== '')
                    onLine(text);
            }
        }
        else {
            truncated = true;
        }
        return { bytesRead, truncated };
    }
    catch {
        return { bytesRead, truncated };
    }
    finally {
        closeSync(fd);
    }
}
