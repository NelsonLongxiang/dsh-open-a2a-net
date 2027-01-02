/**
 * #1164 slice 1: where the team host's main-thread time goes in the store and in `pass()`.
 *
 * Counts and timings only, for this process's life; nothing in the host decides anything from them. Names of functions,
 * tables and numbers only — never a path, a ticket id or a row's content — so the reading can be pasted into an issue.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/store-meter
 */
/** A pass at least this long is logged. */
export declare const SLOW_PASS_MS = 200;
/** At most one slow-pass line in this long; the ones in between are counted on the next line. */
export declare const SLOW_PASS_LOG_GAP_MS = 60000;
/** Distinct write sources kept apart; later ones are added up under `(other)`. */
export declare const WRITE_SOURCES_MAX = 64;
/** The store's maps, in the order `markMutated` numbers them. */
export declare const STORE_TABLES: readonly ["triggers", "dispositions", "threads", "tickets", "decisions", "outbox"];
export interface Timed {
    count: number;
    ms: number;
}
export interface WriteTiming {
    /** `JSON.stringify` of the whole document. */
    serializeMs: number;
    /** The write with its fsync, and the rename. */
    writeMs: number;
    /** The written file's size. */
    bytes: number;
}
export interface WriteSource {
    source: string;
    tables: string;
    count: number;
    ms: number;
    bytes: number;
}
export interface StoreReading {
    /** When this process started counting. */
    since: string;
    /** Every `structuredClone` the store made. */
    clones: Timed;
    /** The part of `clones` made by a whole-table `list()`. */
    fullClones: Timed & {
        rows: number;
    };
    writes: {
        count: number;
        failed: number;
        serializeMs: number;
        writeMs: number;
        maxMs: number;
        bytes: number;
        lastBytes: number;
    };
    /** `save()` calls, and those whose row was already stored with the same JSON. */
    saves: {
        count: number;
        unchanged: number;
        compareMs: number;
        unchangedByTable: Record<string, number>;
    };
    /** Outermost `pass()` runs; `nested` counts a pass entered while one was running. */
    passes: {
        count: number;
        nested: number;
        ms: number;
        maxMs: number;
        slow: number;
    };
    /** The writes by who asked for them and which tables changed, most time first. */
    writeSources: WriteSource[];
}
export declare class StoreMeter {
    private readonly clock;
    private readonly since;
    private readonly clones;
    private readonly fullClones;
    private readonly writes;
    private readonly saves;
    private readonly unchangedByTable;
    private readonly passes;
    private readonly sources;
    private passDepth;
    private lastSlowLogAt;
    private slowUnlogged;
    /** @param clock - milliseconds, monotonic. */
    constructor(clock?: () => number);
    now(): number;
    clone<T>(value: T): T;
    /** A whole-table read: `work` does the cloning through {@link clone}. */
    fullClone<T>(work: () => T[]): T[];
    /** Compare a row about to be saved with the stored one. Reads both, changes neither. */
    saved(table: number, stored: unknown, next: unknown): void;
    /**
     * @param source - who asked for the unit of work that wrote.
     * @param dirty - bit `i` set when `STORE_TABLES[i]` changed.
     */
    wrote(source: string, dirty: number, timing: WriteTiming): void;
    writeFailed(): void;
    /** Run one pass and time it; `log` gets the line a slow one earns, when one is due. A throw from `work` passes through. */
    timePass(work: () => void, log: (line: string) => void): void;
    private passed;
    reading(): StoreReading;
}
/**
 * The named functions that called `boundary`, nearest first, as `A.b < C.d`: names only, no file or line. A frame without a
 * name is skipped; `(unnamed)` when none has one.
 */
export declare function callerNames(boundary: (...args: never[]) => unknown, keep?: number): string;
