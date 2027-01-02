/**
 * The ledger's conservation machinery (gh#154): four lifetime counters plus
 * the durable damage marker, moved verbatim out of TaskLedger so each module
 * stays under the R-mod cap. Counting semantics live here; the ledger's
 * track / archiveSettled / restore / persist seams delegate.
 *
 * Identity: trackedTotal = |owed| + Σ archivedByEnd + restoreTrimmed.
 * Duplicates are checked by the ledger (it owns the rows); counters only
 * answer the count half. A persisted damage marker never clears on its own —
 * only an explicit reseed policy may clear it (none exists by design).
 * @module src/ledger-conservation
 */
import type { ArchiveEnd } from './task-ledger.ts';
/** The persisted conservation block (rides the ledger snapshot; absent = pre-#154 legacy). */
export interface ConservationSnapshot {
    readonly trackedTotal: number;
    readonly archivedByEnd: Record<ArchiveEnd, number>;
    readonly archiveTrimmed: number;
    readonly restoreTrimmed: number;
    /** review r2: a damage marker PERSISTS — restarts keep refusing conserved until an explicit reseed clears it. */
    readonly damaged?: string;
}
/** One full conservation verdict (the /state projection). */
export interface ConservationVerdict {
    conserved: boolean;
    delta: number;
    trackedTotal: number;
    owed: number;
    archivedByEnd: Record<ArchiveEnd, number>;
    archivedTotal: number;
    archiveTrimmed: number;
    restoreTrimmed: number;
    duplicateTaskIds: string[];
    damaged?: string;
}
/** The parsed outcome of restoring counters from one snapshot. */
export type ConservationRestore = {
    readonly kind: 'legacy';
} | {
    readonly kind: 'valid';
    readonly snapshot: ConservationSnapshot;
} | {
    readonly kind: 'damaged';
    readonly reason: string;
};
/**
 * Restore-classify one snapshot's conservation block:
 * - absent block → legacy bootstrap from what the rows prove;
 * - present, fully valid (every field a non-negative integer, archiveTrimmed
 *   bounded by the lifetime archived total, optional damaged marker a
 *   non-empty string) → valid, counters load as persisted;
 * - anything else (partial, negative, fractional, null body, unbounded trim)
 *   → damaged: counters stay zero and the verdict refuses conserved.
 */
export declare function classifyConservationBlock(raw: unknown): ConservationRestore;
/** The counters themselves — one mutable holder the ledger owns. */
export declare class ConservationCounters {
    trackedTotal: number;
    readonly archivedByEnd: Record<ArchiveEnd, number>;
    archiveTrimmed: number;
    restoreTrimmed: number;
    damaged: string | undefined;
    /** Legacy bootstrap: the kept rows plus this load's cuts are all the snapshot proves. */
    legacyBootstrap<T extends {
        readonly endedBy?: ArchiveEnd;
    }>(owedCount: number, archive: readonly T[], restoreTrimmed: number, classify: (row: T) => ArchiveEnd): void;
    /** Valid-block load: counters EXACTLY as persisted (review P2: an undercount stays red — never repaired upward); restoreTrimmed ADDS this load's cuts to the persisted lifetime (review P2: neither overwrite nor max). */
    loadFrom(snapshot: ConservationSnapshot, owedCount: number, archiveCount: number): void;
    /** The persisted shape (damaged rides along once stamped). */
    toSnapshot(): ConservationSnapshot;
    /** The verdict's count half (the ledger supplies rows, owed count, duplicates). */
    verdict(owedCount: number, archiveCount: number, duplicateTaskIds: string[]): ConservationVerdict;
}
