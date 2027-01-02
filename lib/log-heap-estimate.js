/**
 * What a session takes in V8's heap once it is loaded, counted over its log. The log is packed: talk, tables and browser pages
 * of one size on the disk take from 5 to 20 times that, so its size alone says little.
 * @module @nelsonlongxiang/dsh-open-a2a-net/log-heap-estimate
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createZstdDecompress } from 'node:zlib';
/** Measured on loaded sessions: a byte of the log's text takes 1.05 bytes, 1.65 where it has characters beyond Latin-1, and each event 1,100 on top. */
const PER_BYTE = 1.05;
const PER_WIDE_BYTE = 1.65;
const PER_EVENT = 1_100;
/** While it is being loaded it takes more than it does afterwards. */
const MARGIN = 1.3;
/** Read at a time. Characters beyond Latin-1 count for the whole piece they stand in. */
const PIECE_BYTES = 256 * 1024;
/** The file is open only while a piece is read: Windows moves no folder with an open file in it, and a reset moves the session's. */
async function* piecesOf(path) {
    for (let at = 0;; await nextTurn()) {
        const room = Buffer.allocUnsafe(PIECE_BYTES), file = openSync(path, 'r');
        let length = 0;
        try {
            length = readSync(file, room, 0, PIECE_BYTES, at);
        }
        finally {
            closeSync(file);
        }
        if (length === 0)
            return;
        at += length;
        yield room.subarray(0, length);
    }
}
/** `most`: where the counting ends. `undefined`: the log could not be read, or not to its end. */
export async function countLogHeapBytes(path, most) {
    let takes = 0;
    const count = async (text) => {
        for await (const piece of text) {
            let events = 0;
            for (let at = piece.indexOf(10); at >= 0; at = piece.indexOf(10, at + 1))
                events += 1;
            takes += MARGIN * (piece.length * (/[\xc4-\xff]/.test(piece.toString('latin1')) ? PER_WIDE_BYTE : PER_BYTE) + events * PER_EVENT);
            if (takes >= most) {
                takes = most;
                return;
            }
        }
    };
    try {
        await (path.endsWith('.zstd') ? pipeline(piecesOf(path), createZstdDecompress({ chunkSize: PIECE_BYTES }), count) : count(piecesOf(path)));
    }
    catch (error) {
        // Where a log is cut off or damaged the host ends it too: what comes before is what it loads. One that could not be read any further may go on for long.
        if (error.syscall !== undefined)
            return undefined;
    }
    return takes > 0 ? Math.round(takes) : undefined;
}
