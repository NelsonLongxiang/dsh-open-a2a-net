/** Brief AV/indexer contention must not turn into an unbounded synchronous stall. */
export declare const LEDGER_RENAME_RETRY_MS: readonly [2, 4];
export declare function writeTaskLedger(path: string, bytes: string): void;
