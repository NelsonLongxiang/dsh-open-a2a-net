/**
 * #1164 slice 1: where the team host's main-thread time goes in the store and in `pass()`.
 *
 * Counts and timings only, for this process's life; nothing in the host decides anything from them. Names of functions,
 * tables and numbers only — never a path, a ticket id or a row's content — so the reading can be pasted into an issue.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/store-meter
 */
/** A pass at least this long is logged. */
export const SLOW_PASS_MS = 200;
/** At most one slow-pass line in this long; the ones in between are counted on the next line. */
export const SLOW_PASS_LOG_GAP_MS = 60_000;
/** Distinct write sources kept apart; later ones are added up under `(other)`. */
export const WRITE_SOURCES_MAX = 64;
/** The store's maps, in the order `markMutated` numbers them. */
export const STORE_TABLES = ['triggers', 'dispositions', 'threads', 'tickets', 'decisions', 'outbox'];
export class StoreMeter {
    clock;
    since = new Date().toISOString();
    clones = { count: 0, ms: 0 };
    fullClones = { count: 0, ms: 0, rows: 0 };
    writes = { count: 0, failed: 0, serializeMs: 0, writeMs: 0, maxMs: 0, bytes: 0, lastBytes: 0 };
    saves = { count: 0, unchanged: 0, compareMs: 0 };
    unchangedByTable = new Array(STORE_TABLES.length).fill(0);
    passes = { count: 0, nested: 0, ms: 0, maxMs: 0, slow: 0 };
    sources = new Map();
    passDepth = 0;
    lastSlowLogAt = Number.NEGATIVE_INFINITY;
    slowUnlogged = 0;
    /** @param clock - milliseconds, monotonic. */
    constructor(clock = () => performance.now()) {
        this.clock = clock;
    }
    now() { return this.clock(); }
    clone(value) {
        if (value === undefined)
            return value;
        const startedAt = this.clock();
        const out = structuredClone(value);
        this.clones.count += 1;
        this.clones.ms += this.clock() - startedAt;
        return out;
    }
    /** A whole-table read: `work` does the cloning through {@link clone}. */
    fullClone(work) {
        const startedAt = this.clock();
        const out = work();
        this.fullClones.count += 1;
        this.fullClones.rows += out.length;
        this.fullClones.ms += this.clock() - startedAt;
        return out;
    }
    /** Compare a row about to be saved with the stored one. Reads both, changes neither. */
    saved(table, stored, next) {
        this.saves.count += 1;
        if (stored === undefined)
            return;
        const startedAt = this.clock();
        let same = false;
        try {
            same = JSON.stringify(stored) === JSON.stringify(next);
        }
        catch { /* A row that cannot be serialised fails at the write, as before. */ }
        this.saves.compareMs += this.clock() - startedAt;
        if (!same)
            return;
        this.saves.unchanged += 1;
        this.unchangedByTable[table] += 1;
    }
    /**
     * @param source - who asked for the unit of work that wrote.
     * @param dirty - bit `i` set when `STORE_TABLES[i]` changed.
     */
    wrote(source, dirty, timing) {
        const ms = timing.serializeMs + timing.writeMs;
        this.writes.count += 1;
        this.writes.serializeMs += timing.serializeMs;
        this.writes.writeMs += timing.writeMs;
        this.writes.maxMs = Math.max(this.writes.maxMs, ms);
        this.writes.bytes += timing.bytes;
        this.writes.lastBytes = timing.bytes;
        const tables = STORE_TABLES.filter((_, index) => (dirty & (1 << index)) !== 0).join('+');
        let key = `${source}|${tables}`;
        if (!this.sources.has(key) && this.sources.size >= WRITE_SOURCES_MAX)
            key = '(other)';
        const row = this.sources.get(key) ?? (key === '(other)' ? { source: key, tables: '', count: 0, ms: 0, bytes: 0 } : { source, tables, count: 0, ms: 0, bytes: 0 });
        row.count += 1;
        row.ms += ms;
        row.bytes += timing.bytes;
        this.sources.set(key, row);
    }
    writeFailed() { this.writes.failed += 1; }
    /** Run one pass and time it; `log` gets the line a slow one earns, when one is due. A throw from `work` passes through. */
    timePass(work, log) {
        if (this.passDepth > 0) {
            this.passes.nested += 1;
            work();
            return;
        }
        const mark = { startedAt: this.clock(), clones: this.clones.count, cloneMs: this.clones.ms,
            writes: this.writes.count, writeMs: this.writes.serializeMs + this.writes.writeMs, bytes: this.writes.bytes };
        this.passDepth += 1;
        try {
            work();
        }
        finally {
            this.passDepth -= 1;
            this.passed(mark, log);
        }
    }
    passed(mark, log) {
        const endedAt = this.clock();
        const ms = endedAt - mark.startedAt;
        this.passes.count += 1;
        this.passes.ms += ms;
        this.passes.maxMs = Math.max(this.passes.maxMs, ms);
        if (ms < SLOW_PASS_MS)
            return;
        this.passes.slow += 1;
        if (endedAt - this.lastSlowLogAt < SLOW_PASS_LOG_GAP_MS) {
            this.slowUnlogged += 1;
            return;
        }
        const line = `slow pass ${ms.toFixed(0)} ms: ${String(this.clones.count - mark.clones)} clones ${(this.clones.ms - mark.cloneMs).toFixed(0)} ms, `
            + `${String(this.writes.count - mark.writes)} store writes ${(this.writes.serializeMs + this.writes.writeMs - mark.writeMs).toFixed(0)} ms ${String(this.writes.bytes - mark.bytes)} bytes`
            + (this.slowUnlogged > 0 ? `; ${String(this.slowUnlogged)} other slow passes since the last line` : '');
        this.lastSlowLogAt = endedAt;
        this.slowUnlogged = 0;
        log(line);
    }
    reading() {
        const round = (row) => Object.fromEntries(Object.entries(row)
            .map(([key, value]) => [key, typeof value === 'number' ? Math.round(value * 10) / 10 : value]));
        return {
            since: this.since,
            clones: round(this.clones),
            fullClones: round(this.fullClones),
            writes: round(this.writes),
            saves: { ...round(this.saves), unchangedByTable: Object.fromEntries(STORE_TABLES.map((name, index) => [name, this.unchangedByTable[index]])) },
            passes: round(this.passes),
            writeSources: [...this.sources.values()].sort((a, b) => b.ms - a.ms).map(round),
        };
    }
}
/**
 * The named functions that called `boundary`, nearest first, as `A.b < C.d`: names only, no file or line. A frame without a
 * name is skipped; `(unnamed)` when none has one.
 */
export function callerNames(boundary, keep = 2) {
    const holder = {};
    Error.captureStackTrace(holder, boundary);
    const names = [];
    for (const line of (holder.stack ?? '').split('\n').slice(1)) {
        const name = /^\s*at (?:async )?(?:new )?([A-Za-z_$#<][\w$.#<>]*)(?: \[as [\w$]+\])? \(/.exec(line)?.[1];
        if (name === undefined || name.includes('<anonymous>'))
            continue;
        names.push(name);
        if (names.length >= keep)
            break;
    }
    return names.length > 0 ? names.join(' < ') : '(unnamed)';
}
