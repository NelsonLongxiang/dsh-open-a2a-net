/** Fixed I/O buffer size per chunk read (64 KiB). */
export declare const STREAM_CHUNK_BYTES: number;
export type StoreSection = 'triggers' | 'dispositions' | 'threads' | 'tickets' | 'decisions' | 'outbox';
export interface StoreStreamHandlers {
    /** Called when a section array begins (called again on duplicate keys so last-writer-wins matches JSON.parse). */
    readonly onSection: (section: StoreSection) => void;
    /** Called once per parsed element of a section array. */
    readonly onElement: (section: StoreSection, value: unknown) => void;
}
/**
 * Stream-parse a v1 superagent `state.json` file directly into section callbacks.
 * Validates JSON syntax, schema version (`v === 1`), and presence of all six section arrays.
 */
export declare function streamParseStoreFile(path: string, handlers: StoreStreamHandlers, chunkBytes?: number): void;
