import type { IndexedEvents } from './session-events.ts';
/** One human-readable transcript entry. */
export interface TranscriptEntry {
    role: 'user' | 'assistant';
    text: string;
    /** The text goes on where this one ends in an ellipsis. */
    cut?: true;
    /** The number of its line in the log: the place a page of events has for it (src/session-events-page.ts). */
    seq?: number;
    time?: number;
}
/** What becomes of a text on its way to a page. */
type Shape = (text: string) => Pick<TranscriptEntry, 'text' | 'cut'>;
/**
 * Where a transcript line came from, as far as the host log itself proves (#931 R1a).
 * The host records a producer `kind` on user messages and does not distinguish owner
 * from member at this layer, so the projection keeps the raw kind and never translates
 * it; `unknown` means the log did not say, and a caller must not guess.
 */
export type TranscriptOrigin = {
    readonly kind: 'unknown';
} | {
    readonly kind: string;
};
/** One tool invocation as the log records it, paired with its result when the same call id appears. */
export interface TranscriptToolCall {
    readonly callId: string;
    readonly name: string;
    /** Present only when the matching tool/result says the call failed. */
    readonly error?: {
        readonly code: string;
    };
}
/**
 * One turn of a transcript with the provenance the host log can actually support:
 * the turn number the events carry, each line's origin, and the tool calls with
 * their failures attributed by call id. Anything the log does not state is null or
 * `unknown` — never inferred.
 */
export interface TranscriptTurn {
    readonly turn: number | null;
    readonly lines: ReadonlyArray<{
        readonly role: 'user' | 'assistant';
        readonly text: string;
        readonly origin: TranscriptOrigin;
        readonly time?: number;
    }>;
    readonly toolCalls: readonly TranscriptToolCall[];
}
/** Hard caps so a pathological log cannot balloon memory or the response. */
export declare const TRANSCRIPT_MAX_FILE_BYTES: number;
/** Hard ceiling for fd-based streaming zstd tail reads, which never allocate a full-file Buffer (#990). */
export declare const TRANSCRIPT_MAX_STREAMING_TAIL_BYTES: number;
/** Maximum newest zstd frame ranges retained in memory during fd-based tail scanning (#990). */
export declare const TRANSCRIPT_ZSTD_TAIL_MAX_FRAMES = 4096;
/** Initial decompressed trailing window budget for paginated reads of >64 MiB `.jsonl.zstd` logs (#1369). */
export declare const TRANSCRIPT_ZSTD_TAIL_WINDOW_BYTES: number;
/** Hard decompressed trailing window ceiling when the initial zstd window holds no visible entries (#1369). */
export declare const TRANSCRIPT_ZSTD_TAIL_MAX_WINDOW_BYTES: number;
export declare const TRANSCRIPT_MAX_DECOMPRESSED_BYTES: number;
export declare const TRANSCRIPT_ENTRY_TEXT_CAP = 500;
export declare const TRANSCRIPT_DEFAULT_LIMIT = 20;
export declare const TRANSCRIPT_MAX_LIMIT = 100;
/** Byte range of one structurally complete zstd frame. */
export interface FrameRange {
    start: number;
    end: number;
}
/** Structural result of walking concatenated zstd frames directly on an open fd (#990). */
export interface ZstdFdScanResult {
    readonly frames: readonly FrameRange[];
    readonly framesScanned: number;
    readonly droppedFrames: number;
    readonly hitScanLimit: boolean;
    readonly headerBytesRead: number;
}
/** Bounded result of reading the newest transcript entries from a `.jsonl.zstd` file via fd (#990). */
export interface ZstdFileTailResult {
    readonly isZstd: boolean;
    readonly entries: readonly TranscriptEntry[];
    readonly framesScanned: number;
    readonly framesDecoded: number;
    readonly droppedFrames: number;
    readonly headerBytesRead: number;
    readonly payloadBytesRead: number;
    readonly truncated: boolean;
}
/** Bounded trailing-window result for paginated reads of large `.jsonl.zstd` logs (#1369). */
export interface ZstdFileWindowResult extends ZstdFileTailResult {
    readonly decompressedBytes: number;
}
/**
 * Walk concatenated zstd frame headers directly over an open fd without loading block payloads into RAM (#990).
 * Retains at most the newest `maxRetained` complete frame ranges in a bounded ring buffer. `from`: where a frame begins.
 */
export declare function scanZstdFramesFromFd(fd: number, fileSize: number, maxRetained?: number, maxScan?: number, from?: number): ZstdFdScanResult;
/**
 * Walk concatenated zstd frames structurally (no block decoding) and return
 * their byte ranges. Malformed structure rejects; EOF inside a final frame is
 * dropped from the result (a torn tail frame decodes to nothing usable).
 */
export declare function scanZstdFrames(buffer: Buffer): FrameRange[];
/**
 * Decode a session log artifact to text. Plain .jsonl passes through; .zstd
 * artifacts are split into frames and decoded frame by frame (node's public
 * decoder is single-frame).
 */
type BoundedZstdDecoder = (input: Uint8Array, options: {
    maxOutputLength: number;
}) => Buffer;
/** Codec seam for tests; budgets may only tighten the shipped hard caps. */
export declare function createSessionLogDecoder(decoder?: BoundedZstdDecoder | undefined, outputCap?: number): (buffer: Buffer) => string;
export declare const decodeSessionLog: (buffer: Buffer) => string;
/** True when a decode error came from hitting the decompressed-size or Buffer-allocation cap (#1014). */
export declare function isTranscriptBufferCapError(error: unknown): boolean;
/**
 * Project a decoded session log into turns carrying only what the host log proves (#931 R1a):
 * the turn number each event carries, the raw source.kind of a user message (never translated
 * into owner/member — the host does not record that distinction here), and tool calls paired
 * with their failures by call id. A line or a call the log does not account for stays unknown
 * or unpaired; nothing is inferred from wording, team names or neighbouring lines.
 */
export declare function projectTranscriptProvenance(logText: string, shape?: (text: string) => string): TranscriptTurn[];
/** {@link projectTranscriptProvenance} over events already parsed, such as a loaded session's own (#931 R1d). */
export declare function projectTranscriptEvents(events: IndexedEvents, shape?: (text: string) => string): TranscriptTurn[];
/** Bounded tail result of {@link projectRecentTranscriptEvents} (#990). */
export interface RecentTranscriptProjection {
    readonly turns: TranscriptTurn[];
    readonly totalTurns: number;
    readonly lastActivityAt?: number;
}
/**
 * #990: bounded tail variant of {@link projectTranscriptEvents}.
 * Pass 1 walks events without allocating or concatenating message text to count non-empty turns, find the newest
 * turn's latest line timestamp, and locate the exact event-index slice of the newest `maxTurns` non-empty turns.
 * Pass 2 materializes only that tail slice (and skips text concatenation entirely when `includeText` is false).
 */
export declare function projectRecentTranscriptEvents(events: IndexedEvents, options: {
    readonly maxTurns: number;
    readonly includeText?: boolean;
    readonly shape?: (text: string) => string;
}): RecentTranscriptProjection;
/**
 * Bounded tail reader (#1014): decodes zstd frames (or plain JSONL lines) from the NEWEST end backwards,
 * truncating each entry to `entryCap` immediately during parsing and stopping once `limit` entries are found.
 * Earlier frames cannot starve the trailing frame's decompression budget (`ERR_BUFFER_TOO_LARGE`).
 */
export declare function createSessionLogTailReader(decoder?: BoundedZstdDecoder | undefined, outputCap?: number): (buffer: Buffer, options?: TailOptions) => TranscriptEntry[];
export declare const readTranscriptTail: (buffer: Buffer, options?: TailOptions) => TranscriptEntry[];
/**
 * Bounded fd-based tail reader for concatenated `.jsonl.zstd` logs (#990):
 * scans frame headers directly on disk without calling `readFileSync`, then reads and decompresses
 * only the newest trailing frames backwards until `limit` visible entries are collected.
 */
export declare function createSessionLogZstdFileTailReader(decoder?: BoundedZstdDecoder | undefined, outputCap?: number, limits?: {
    readonly maxFileBytes?: number;
    readonly maxRetainedFrames?: number;
    readonly maxScanFrames?: number;
    readonly maxSingleFrameBytes?: number;
}): (path: string, fileSize: number, options?: TailOptions) => ZstdFileTailResult;
export declare const readTranscriptZstdTailFromFile: (path: string, fileSize: number, options?: TailOptions) => ZstdFileTailResult;
/**
 * Bounded fd-based trailing-window reader for paginated reads of large `.jsonl.zstd` logs (#1369):
 * walks frame headers on disk without `readFileSync`, then decompresses newest frames backwards
 * up to `windowBytes` (expanding to `maxWindowBytes` only if the initial window has zero visible
 * entries) so both latest-page and `--before` paging operate on a deterministic memory-bounded tail.
 */
export declare function createSessionLogZstdFileWindowReader(decoder?: BoundedZstdDecoder | undefined, outputCap?: number, limits?: {
    readonly maxFileBytes?: number;
    readonly maxRetainedFrames?: number;
    readonly maxScanFrames?: number;
    readonly maxSingleFrameBytes?: number;
}): (path: string, fileSize: number, options?: {
    windowBytes?: number;
    maxWindowBytes?: number;
    lines?: TranscriptLines;
}) => ZstdFileWindowResult;
export declare const readTranscriptZstdWindowFromFile: (path: string, fileSize: number, options?: {
    windowBytes?: number;
    maxWindowBytes?: number;
    lines?: TranscriptLines;
}) => ZstdFileWindowResult;
/** What a page does with line breaks: without it each text is one line, with `keep` it stands as it was written. */
export type TranscriptLines = 'keep';
interface TailOptions {
    readonly limit?: number;
    readonly entryCap?: number;
    readonly lines?: TranscriptLines;
}
export declare const within: (text: string, cap: number) => ReturnType<Shape>;
/**
 * Extract the last `limit` human-visible turns from a decoded session log.
 */
export declare function extractTranscript(logText: string, limit?: number): TranscriptEntry[];
/** All turns with whitespace flattened (kept with `lines`) and bounded to TRANSCRIPT_PAGE_CHARS_MAX (#990), so cached transcripts never retain multi-MB entries beyond what pageTranscript can emit. */
export declare function parseTranscriptEntries(logText: string, lines?: TranscriptLines): TranscriptEntry[];
/** The largest per-entry text a page may ask for (#951); the default stays the historical cap. */
export declare const TRANSCRIPT_PAGE_CHARS_MAX = 4000;
/** One page of a transcript: entries carry their index in the whole transcript. */
export interface TranscriptPage {
    readonly total: number;
    readonly from: number;
    readonly to: number;
    /** The cursor pointed past the end (the log changed under the reader): the page is the newest one, re-read from here. */
    readonly stale: boolean;
    /** True when the full log exceeded the decompressed-size cap and only the bounded newest tail was decoded (#1014). */
    readonly tailOnly?: boolean;
    readonly entries: ReadonlyArray<TranscriptEntry & {
        readonly i: number;
    }>;
}
/**
 * The `limit` entries just before index `before` (the newest when `before` is absent).
 * Entries are only appended to a session log, so an index keeps meaning the same entry while the log grows.
 * @param entries - the whole transcript, oldest first (see parseTranscriptEntries).
 * @param page - the cursor, the page size and the per-entry text cap.
 * @returns the page.
 */
export declare function pageTranscript(entries: readonly TranscriptEntry[], page?: {
    before?: number;
    limit?: number;
    entryCap?: number;
}): TranscriptPage;
export {};
