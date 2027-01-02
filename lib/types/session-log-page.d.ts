import { type TranscriptEntry, type TranscriptLines, type TranscriptPage, type ZstdFileTailResult, type ZstdFileWindowResult } from './session-transcript.ts';
/** A session id as the user routes take it: no path characters, hex with hyphens allowed (real ids are session-<uuid>). */
export declare const SESSION_ID_SHAPE: RegExp;
/**
 * The newest-generation log file of a session.
 * @param roots - the session roots (the host's sessions trees).
 * @param id - a session id that already passed SESSION_ID_SHAPE.
 * @returns the path, or undefined when the session has no log.
 */
export declare function findSessionLogPath(roots: readonly string[], id: string): string | undefined;
/** Parsed transcripts of the files read lately, so paging back through one session does not decode it again each page. */
export declare class TranscriptCache {
    private readonly rows;
    /** UTF-8 size of text retained in the parsed cache, excluding object overhead. */
    parsedBytesEstimate(): number;
    /**
     * @param path - the log file.
     * @param size - its size now.
     * @param mtimeMs - its mtime now.
     * @param parse - parses the file when no row matches (a changed size or mtime is a different key, so a grown log is parsed again).
     * @param form - tells two forms of one transcript apart.
     * @returns the whole transcript.
     */
    entries(path: string, size: number, mtimeMs: number, parse: () => {
        entries: readonly TranscriptEntry[];
        decodedBytes: number;
    }, form?: string): readonly TranscriptEntry[];
    /**
     * Cache a bounded trailing-window parse under the same CACHE_MAX and cumulative CACHE_DECODED_MAX caps (#1369),
     * so repeated `--before` paging inside an oversized log reuses the decoded window without re-reading disk.
     */
    window(path: string, size: number, mtimeMs: number, variant: string, parse: () => {
        entries: readonly TranscriptEntry[];
        decodedBytes: number;
        truncated: boolean;
    }): {
        entries: readonly TranscriptEntry[];
        truncated: boolean;
    };
}
/** Actionable next step returned when `--before` asks for history outside the bounded trailing window (#1369). */
export declare const WINDOW_EXCEEDED_NEXT = "omit before to read the newest trailing window page (then page back with its from cursor), or use GET /__dsh_a2a/user/session/state?id=<id>";
export type SessionPageResult = ({
    ok: true;
    id: string;
} & TranscriptPage) | {
    ok: false;
    code: 'no-log' | 'too-large' | 'window-exceeded' | 'unreadable';
    error: string;
    next?: string;
};
/** File-size threshold above which latest-page reads skip full-history decode and read only the bounded tail (#990). */
export declare const TRANSCRIPT_TAIL_DIRECT_BYTES: number;
/** Initial trailing byte window read from disk for large plain `.jsonl` logs without loading the whole file (#990). */
export declare const TRANSCRIPT_PLAIN_TAIL_WINDOW_BYTES: number;
/** Hard bounded ceiling for expanding a plain `.jsonl` tail window when the latest line or tool burst spans past the initial window (#990). */
export declare const TRANSCRIPT_PLAIN_TAIL_MAX_WINDOW_BYTES: number;
/** Notification emitted when a session log crosses the large-log threshold (#990). */
export interface LargeSessionLogNotice {
    readonly id: string;
    readonly sizeBytes: number;
    readonly thresholdBytes: number;
    readonly mode: 'plain-window' | 'zstd-tail' | 'rejected';
}
/** One trailing byte slice read from a plain `.jsonl` file, tracking whether any leading bytes were skipped (#990). */
export interface PlainJsonlTailSlice {
    readonly buffer: Buffer;
    readonly offset: number;
    readonly droppedLeadingLine: boolean;
}
/**
 * Read at most `maxWindowBytes` from the trailing end of a plain `.jsonl` file via fd offset,
 * avoiding full-file allocation on multi-tens-of-MB session logs (#990).
 * When `offset > 0`, any partial leading line before the first newline is dropped; if the window
 * contains no newline at all (a single line larger than the window), `buffer` is empty and
 * `droppedLeadingLine` is `true` so callers never silently mistake a torn fragment for an empty log.
 */
export declare function readPlainJsonlTailSlice(path: string, size: number, maxWindowBytes?: number): PlainJsonlTailSlice;
export interface ReadSessionPageOptions {
    readonly roots: () => readonly string[];
    readonly cache: TranscriptCache;
    /** Test seam: bounded full-file decoder (defaults to decodeSessionLog). */
    readonly decodeFull?: (buffer: Buffer) => string;
    /** Test seam: bounded reverse-tail reader used when full decode hits the decompressed-size cap (#1014) or buffer-based tests. */
    readonly readTail?: (buffer: Buffer, options?: {
        limit?: number;
        entryCap?: number;
        lines?: TranscriptLines;
    }) => TranscriptEntry[];
    /** Test seam: bounded fd-based streaming zstd tail reader used for large `.jsonl.zstd` latest-page reads without full-file `readFileSync` (#990). */
    readonly readZstdFileTail?: (path: string, fileSize: number, options?: {
        limit?: number;
        entryCap?: number;
        lines?: TranscriptLines;
    }) => ZstdFileTailResult;
    /** Test seam: bounded fd-based trailing-window reader for paginated reads of >64 MiB `.jsonl.zstd` logs (#1369). */
    readonly readZstdFileWindow?: (path: string, fileSize: number, options?: {
        windowBytes?: number;
        maxWindowBytes?: number;
        lines?: TranscriptLines;
    }) => ZstdFileWindowResult;
    /** Optional file-size threshold above which latest-page reads bypass full-file decode (#990; defaults to 4 MiB). */
    readonly tailDirectBytes?: number;
    /** Optional initial trailing byte window read for large plain `.jsonl` logs (#990; defaults to 4 MiB). */
    readonly plainTailWindowBytes?: number;
    /** Optional hard bounded ceiling for plain `.jsonl` tail-window expansion (#990; defaults to 16 MiB). */
    readonly plainTailMaxWindowBytes?: number;
    /** Optional initial decompressed trailing window budget for >64 MiB `.jsonl.zstd` pagination (#1369; defaults to 4 MiB). */
    readonly zstdTailWindowBytes?: number;
    /** Optional hard decompressed trailing window ceiling for >64 MiB `.jsonl.zstd` pagination (#1369; defaults to 16 MiB). */
    readonly zstdTailMaxWindowBytes?: number;
    /** Optional hook notified when a session log triggers large-log protection (#990). */
    readonly onLargeLog?: (notice: LargeSessionLogNotice) => void;
}
/**
 * Read one page of a session's transcript.
 * @param on - the session roots and the cache.
 * @param id - the session (SESSION_ID_SHAPE already checked).
 * @param page - cursor, page size, per-entry text cap, and `lines: 'keep'` for texts with their line breaks.
 * @returns the page, or why there is none.
 */
export declare function readSessionPage(on: ReadSessionPageOptions, id: string, page: {
    before?: number;
    limit?: number;
    entryCap?: number;
    lines?: TranscriptLines;
}): SessionPageResult;
/**
 * Bounded tail reader for `/__dsh_a2a/session-log` and `/a2a/log` (#990):
 * avoids full-file `readFileSync` on large `.jsonl` and `.jsonl.zstd` logs (including 50–256 MiB
 * `session.v4.jsonl.zstd` files) by delegating to the same fd-based tail paths as `readSessionPage`.
 */
export declare function readSessionLogTailBounded(roots: readonly string[], id: string, limit: number, options?: {
    readonly tailDirectBytes?: number;
    readonly plainTailWindowBytes?: number;
    readonly plainTailMaxWindowBytes?: number;
    readonly readZstdFileTail?: (path: string, fileSize: number, opts?: {
        limit?: number;
        entryCap?: number;
    }) => ZstdFileTailResult;
    readonly onLargeLog?: (notice: LargeSessionLogNotice) => void;
}): {
    ok: true;
    id: string;
    messages: Array<{
        role: string;
        text: string;
        time?: number;
    }>;
} | {
    ok: false;
    error: string;
};
