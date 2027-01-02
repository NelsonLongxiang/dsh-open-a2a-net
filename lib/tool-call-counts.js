/** Daily counts of the tool names dispatched to this plugin. @module tool-call-counts */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { A2A_ROOT_TOOL_NAME, A2A_TOOL_MANIFEST } from "./superagent/host/tool-manifest.js";
const DAY_MS = 86_400_000;
const KEEP_DAYS = 14;
const dayOf = (at) => new Date(at).toISOString().slice(0, 10);
const names = new Set([
    A2A_ROOT_TOOL_NAME,
    ...A2A_TOOL_MANIFEST.map(entry => entry.legacyName),
    'a2a_host_quiet', 'a2a_goal_rest', 'a2a_user', 'a2a_assistant_decision_propose', 'node_update_self',
]);
export class ToolCallCounts {
    path;
    now;
    warn;
    days = new Map();
    observedThrough;
    startedAt;
    dirty = false;
    constructor(path, now = Date.now, warn = () => { }) {
        this.path = path;
        this.now = now;
        this.warn = warn;
        this.observedThrough = this.startedAt = now();
        const today = dayOf(this.startedAt);
        const oldest = dayOf(this.startedAt - (KEEP_DAYS - 1) * DAY_MS);
        try {
            const saved = JSON.parse(readFileSync(path, 'utf8'));
            if (!Array.isArray(saved?.days))
                throw new TypeError('invalid day list');
            for (const row of saved.days) {
                if (typeof row?.day !== 'string' || row.day < oldest || row.day > today)
                    continue;
                const midnight = Date.parse(row.day);
                if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || !Number.isFinite(midnight) || dayOf(midnight) !== row.day)
                    continue;
                if (typeof row.counts !== 'object' || row.counts === null || Array.isArray(row.counts))
                    continue;
                const counts = new Map();
                let complete = row.complete === true && row.day < today;
                for (const [name, count] of Object.entries(row.counts)) {
                    if (names.has(name) && Number.isSafeInteger(count) && count > 0)
                        counts.set(name, count);
                    else
                        complete = false;
                }
                this.days.set(row.day, { counts, complete });
            }
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                this.warn('a2a: tool call counts could not be read');
        }
        if (!this.days.has(today))
            this.days.set(today, { counts: new Map(), complete: false });
        // Prune saved rows at startup and persist today's coverage even if no tools run.
        this.dirty = true;
        this.save();
    }
    /** Count the actual invocation name once, including a root call whose handler refuses it. */
    note(name) {
        if (!names.has(name))
            return;
        const at = this.now();
        this.advance(at);
        const bucket = this.days.get(dayOf(at));
        bucket.counts.set(name, Math.min(Number.MAX_SAFE_INTEGER, (bucket.counts.get(name) ?? 0) + 1));
        this.dirty = true;
        this.save();
    }
    /** Keep zero-call days and age out rows while the host is idle. */
    touch() {
        this.advance(this.now());
        this.save();
    }
    view() {
        return { retainedDays: KEEP_DAYS, persisted: !this.dirty, days: this.rows(this.now()) };
    }
    advance(at) {
        const today = dayOf(at);
        const oldest = dayOf(at - (KEEP_DAYS - 1) * DAY_MS);
        for (const day of this.days.keys()) {
            if (day >= oldest && day <= today)
                continue;
            this.days.delete(day);
            this.dirty = true;
        }
        const start = Math.max(Date.parse(dayOf(this.observedThrough)), Date.parse(oldest));
        for (let midnight = start; midnight < Date.parse(today); midnight += DAY_MS) {
            const day = dayOf(midnight);
            const bucket = this.days.get(day) ?? { counts: new Map(), complete: false };
            // A mid-day start or restart leaves that day partial, even if it records zero calls.
            bucket.complete = midnight >= this.startedAt;
            this.days.set(day, bucket);
            this.dirty = true;
        }
        if (!this.days.has(today)) {
            this.days.set(today, { counts: new Map(), complete: false });
            this.dirty = true;
        }
        this.observedThrough = at;
    }
    rows(at) {
        const today = dayOf(at);
        const oldest = dayOf(at - (KEEP_DAYS - 1) * DAY_MS);
        return [...this.days.keys()].filter(day => day >= oldest && day <= today).sort().reverse().map(day => {
            const bucket = this.days.get(day);
            return { day, counts: Object.fromEntries(bucket.counts), complete: bucket.complete && day < today };
        });
    }
    save() {
        if (!this.dirty)
            return;
        const tmp = `${this.path}.${String(process.pid)}.tmp`;
        try {
            mkdirSync(dirname(this.path), { recursive: true });
            writeFileSync(tmp, JSON.stringify({ days: this.rows(this.observedThrough) }), { mode: 0o600 });
            renameSync(tmp, this.path);
            this.dirty = false;
        }
        catch {
            this.warn('a2a: tool call counts could not be written');
        }
        finally {
            try {
                rmSync(tmp, { force: true });
            }
            catch { /* Retry an unwritten snapshot on the next touch. */ }
        }
    }
}
