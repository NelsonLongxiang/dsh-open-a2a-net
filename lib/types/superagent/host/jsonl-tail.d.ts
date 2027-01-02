/** Default chunk size walked backwards from EOF (64 KiB). */
export declare const JSONL_TAIL_CHUNK_BYTES: number;
/** Hard ceiling on total bytes scanned backwards from EOF (8 MiB). */
export declare const JSONL_TAIL_MAX_SCAN_BYTES: number;
/** Hard ceiling on any single line buffered across chunk boundaries (1 MiB). */
export declare const JSONL_TAIL_MAX_LINE_BYTES: number;
export interface JsonlTailOptions {
    readonly chunkBytes?: number;
    readonly maxScanBytes?: number;
    readonly maxLineBytes?: number;
}
export interface JsonlTailResult {
    readonly bytesRead: number;
    readonly truncated: boolean;
}
/**
 * Iterate non-empty lines of a UTF-8 `.jsonl` file from newest to oldest without loading the full file.
 * Return `false` from `onLine` to stop scanning immediately. Missing or unreadable files throw nothing
 * and return `{ bytesRead: 0, truncated: false }`.
 */
export declare function forEachJsonlTailLine(filePath: string, onLine: (line: string) => boolean, options?: JsonlTailOptions): JsonlTailResult;
