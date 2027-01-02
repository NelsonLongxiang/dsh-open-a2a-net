const ARCHIVE_ENDS = ['receipt', 'echo', 'abandoned', 'cancelled', 'evicted'];
const intAtLeast0 = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
/**
 * Restore-classify one snapshot's conservation block:
 * - absent block → legacy bootstrap from what the rows prove;
 * - present, fully valid (every field a non-negative integer, archiveTrimmed
 *   bounded by the lifetime archived total, optional damaged marker a
 *   non-empty string) → valid, counters load as persisted;
 * - anything else (partial, negative, fractional, null body, unbounded trim)
 *   → damaged: counters stay zero and the verdict refuses conserved.
 */
export function classifyConservationBlock(raw) {
    if (raw === undefined)
        return { kind: 'legacy' };
    if (raw === null || typeof raw !== 'object')
        return { kind: 'damaged', reason: 'conservation-block-invalid' };
    const saved = raw;
    const trackedOk = intAtLeast0(saved.trackedTotal);
    const trimmedOk = intAtLeast0(saved.archiveTrimmed);
    const restoreOk = intAtLeast0(saved.restoreTrimmed);
    const byEndRaw = saved.archivedByEnd;
    const byEnd = byEndRaw !== null && typeof byEndRaw === 'object' ? byEndRaw : undefined;
    const byEndOk = byEnd !== undefined && ARCHIVE_ENDS.every(key => intAtLeast0(byEnd[key]));
    if (!(trackedOk && trimmedOk && restoreOk && byEndOk))
        return { kind: 'damaged', reason: 'conservation-block-invalid' };
    const archivedByEnd = {};
    let archivedTotal = 0;
    for (const key of ARCHIVE_ENDS) {
        archivedByEnd[key] = byEnd[key];
        archivedTotal += byEnd[key];
    }
    if (saved.archiveTrimmed > archivedTotal)
        return { kind: 'damaged', reason: 'conservation-block-invalid' };
    const damaged = saved.damaged;
    if (damaged !== undefined && (typeof damaged !== 'string' || damaged === ''))
        return { kind: 'damaged', reason: 'conservation-block-invalid' };
    return { kind: 'valid', snapshot: { trackedTotal: saved.trackedTotal, archivedByEnd, archiveTrimmed: saved.archiveTrimmed, restoreTrimmed: saved.restoreTrimmed, ...(typeof damaged === 'string' ? { damaged } : {}) } };
}
/** The counters themselves — one mutable holder the ledger owns. */
export class ConservationCounters {
    trackedTotal = 0;
    archivedByEnd = { receipt: 0, echo: 0, abandoned: 0, cancelled: 0, evicted: 0 };
    archiveTrimmed = 0;
    restoreTrimmed = 0;
    damaged;
    /** Legacy bootstrap: the kept rows plus this load's cuts are all the snapshot proves. */
    legacyBootstrap(owedCount, archive, restoreTrimmed, classify) {
        this.trackedTotal = owedCount + archive.length + restoreTrimmed;
        this.archiveTrimmed = 0;
        this.restoreTrimmed = restoreTrimmed;
        for (const row of archive)
            this.archivedByEnd[classify(row)] += 1;
    }
    /** Valid-block load: counters EXACTLY as persisted (review P2: an undercount stays red — never repaired upward); restoreTrimmed ADDS this load's cuts to the persisted lifetime (review P2: neither overwrite nor max). */
    loadFrom(snapshot, owedCount, archiveCount) {
        this.trackedTotal = snapshot.trackedTotal;
        this.archiveTrimmed = snapshot.archiveTrimmed;
        this.restoreTrimmed += snapshot.restoreTrimmed;
        for (const key of ARCHIVE_ENDS)
            this.archivedByEnd[key] = snapshot.archivedByEnd[key];
        if (snapshot.damaged !== undefined)
            this.damaged = snapshot.damaged;
        void owedCount;
        void archiveCount;
    }
    /** The persisted shape (damaged rides along once stamped). */
    toSnapshot() {
        return {
            trackedTotal: this.trackedTotal,
            archivedByEnd: { ...this.archivedByEnd },
            archiveTrimmed: this.archiveTrimmed,
            restoreTrimmed: this.restoreTrimmed,
            ...(this.damaged !== undefined ? { damaged: this.damaged } : {}),
        };
    }
    /** The verdict's count half (the ledger supplies rows, owed count, duplicates). */
    verdict(owedCount, archiveCount, duplicateTaskIds) {
        const archivedTotal = ARCHIVE_ENDS.reduce((n, key) => n + this.archivedByEnd[key], 0);
        const delta = this.trackedTotal - (owedCount + archivedTotal + this.restoreTrimmed);
        // review P2: the archive lost rows only to its live cap or to the load cut.
        const archiveLoss = archivedTotal - archiveCount - this.archiveTrimmed;
        const trimConsistent = archiveLoss >= 0 && archiveLoss <= this.restoreTrimmed;
        const damaged = this.damaged !== undefined ? this.damaged : trimConsistent ? undefined : 'archive-trim-inconsistent';
        return {
            conserved: duplicateTaskIds.length === 0 && delta === 0 && damaged === undefined,
            delta,
            trackedTotal: this.trackedTotal,
            owed: owedCount,
            archivedByEnd: { ...this.archivedByEnd },
            archivedTotal,
            archiveTrimmed: this.archiveTrimmed,
            restoreTrimmed: this.restoreTrimmed,
            duplicateTaskIds,
            ...(damaged !== undefined ? { damaged } : {}),
        };
    }
}
