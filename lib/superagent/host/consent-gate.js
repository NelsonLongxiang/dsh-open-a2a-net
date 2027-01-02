/**
 * #967 G2/G3: content-hash-bound structured owner consent gate for the four apply/file entrypoints
 * (`superagent_blueprint_apply`, `superagent_issue_file`, `superagent_rules_apply`, `a2a_member_rules_apply`).
 *
 * When `superagentStructuredConsent` is enabled (the default since #967 S1; only an explicit `false` turns it off):
 * - Proposing registers a pending consent record bound to `{ kind, proposalId, contentHash }`.
 * - Confirming or rejecting requires an explicit browser owner UI action (`actor.kind === 'owner-ui'`).
 *   Model calls, RPC prompts, owner delegates, `a2a-owner-proxy`, and plain chat text (e.g. "不要做" / "先等等")
 *   can never confirm.
 * - Any content mutation after confirmation invalidates the confirmation (`content-changed`) and requires re-confirmation.
 * - A record whose proposal can no longer be carried out is closed (`closeDead` with consent-liveness.ts: at a withdrawal and before the owner's consent face answers).
 * - When `superagentStructuredConsent` is explicitly `false`, callers keep the old D9/D10 timestamp gate (kept for one more
 *   version, then the owner decides whether to remove it).
 * - #967 S1 review: with a `path`, records survive a restart (one JSON document, written atomically after every change). A
 *   record that was `executing` when the host stopped comes back `uncertain` (the outcome is unknown, never replayed). A file
 *   that cannot be read is left alone: the gate then runs in memory and does not overwrite it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/consent-gate
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_RECORDS = 500;
function canonicalize(value) {
    if (value === null || value === undefined || typeof value !== 'object')
        return value;
    if (Array.isArray(value))
        return value.map(canonicalize);
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
        const v = value[key];
        if (v !== undefined)
            sorted[key] = canonicalize(v);
    }
    return sorted;
}
/** Deterministic SHA-256 over `{ kind, proposalId, payload }` with recursively sorted object keys. */
export function consentPayloadHash(kind, proposalId, payload) {
    return createHash('sha256')
        .update(JSON.stringify(canonicalize({ kind, proposalId, payload })))
        .digest('hex');
}
export function isConsentKind(raw) {
    return raw === 'blueprint' || raw === 'issue' || raw === 'router-rules' || raw === 'member-rules';
}
export class StructuredConsentGate {
    now;
    path;
    records = new Map();
    /** Why the persisted records could not be read; the gate then never writes the file. */
    loadError;
    constructor(now = () => new Date(), path) {
        this.now = now;
        this.path = path;
        this.loadError = this.load();
    }
    load() {
        if (this.path === undefined || !existsSync(this.path))
            return undefined;
        try {
            const doc = JSON.parse(readFileSync(this.path, 'utf8'));
            if (doc?.v !== 1 || !Array.isArray(doc.records))
                throw new Error('not a v1 consent document');
            for (const raw of doc.records) {
                if (!isConsentKind(raw?.kind) || typeof raw.proposalId !== 'string' || typeof raw.contentHash !== 'string')
                    continue;
                const record = raw.status === 'executing'
                    ? { ...raw, status: 'uncertain', settledAt: this.now().toISOString(), outcomeNote: 'the host restarted during execution' }
                    : raw;
                this.records.set(this.key(record.kind, record.proposalId), record);
            }
            return undefined;
        }
        catch (error) {
            this.records.clear();
            return `structured consent records unreadable (${String(error)}); running in memory and leaving the file as it is`;
        }
    }
    persist() {
        if (this.path === undefined || this.loadError !== undefined)
            return;
        mkdirSync(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.tmp`;
        writeFileSync(tmp, JSON.stringify({ v: 1, records: [...this.records.values()] }));
        renameSync(tmp, this.path);
    }
    /**
     * #967 S1 review: a pending proposal that has no record (it was proposed while the gate was off, or its record was lost)
     * gets a pending record for its current content, so the owner can confirm it in the UI. An existing record is never
     * replaced: a decision, or an execution state, stays as it is.
     */
    ensurePending(input) {
        return this.records.get(this.key(input.kind, input.proposalId)) ?? this.register(input);
    }
    key(kind, proposalId) {
        return `${kind}:${proposalId}`;
    }
    /** Register (or reset on re-proposal) a pending consent record bound to a canonical content hash and owner preview. */
    register(input) {
        const k = this.key(input.kind, input.proposalId);
        const record = {
            kind: input.kind,
            proposalId: input.proposalId,
            contentHash: input.contentHash,
            session: input.session,
            ...(input.summary !== undefined && input.summary !== '' ? { summary: input.summary.slice(0, 300) } : {}),
            ...(input.preview !== undefined && input.preview !== '' ? { preview: input.preview.slice(0, 4000) } : {}),
            status: 'pending',
            registeredAt: this.now().toISOString(),
        };
        this.records.delete(k);
        this.records.set(k, record);
        while (this.records.size > MAX_RECORDS) {
            const oldest = this.records.keys().next().value;
            if (oldest === undefined)
                break;
            this.records.delete(oldest);
        }
        this.persist();
        return record;
    }
    /**
     * Record an explicit approve/reject decision. Only a browser owner UI action (`actor.kind === 'owner-ui'`)
     * is accepted; any model, RPC, delegate, proxy, or text actor is refused (`forbidden-actor`).
     */
    decide(input) {
        if (input.actor.kind !== 'owner-ui') {
            return {
                ok: false,
                code: 'forbidden-actor',
                error: `structured consent requires an owner-ui action (received ${input.actor.kind})`,
            };
        }
        const k = this.key(input.kind, input.proposalId);
        const existing = this.records.get(k);
        if (existing === undefined) {
            return { ok: false, code: 'unknown', error: `no pending structured consent for ${k}` };
        }
        if (!SHA256_HEX.test(input.contentHash) || existing.contentHash !== input.contentHash) {
            return {
                ok: false,
                code: 'content-changed',
                error: `contentHash mismatch for ${k}; reload the latest proposal before deciding`,
            };
        }
        if (existing.status !== 'pending') {
            return { ok: false, code: 'already-decided', error: `consent for ${k} is already ${existing.status}` };
        }
        const updated = {
            ...existing,
            status: input.decision === 'approve' ? 'approved' : 'rejected',
            decidedAt: this.now().toISOString(),
            decidedBy: input.actor.by || 'browser-owner',
        };
        this.records.set(k, updated);
        this.persist();
        return { ok: true, record: updated };
    }
    /** Verify that the owner explicitly approved the exact current content hash via UI (read-only check). */
    verify(kind, proposalId, currentContentHash) {
        const existing = this.records.get(this.key(kind, proposalId));
        if (existing === undefined || existing.status === 'pending') {
            return {
                ok: false,
                code: 'not-confirmed',
                error: 'the owner has not confirmed this proposal via structured consent UI (plain chat text does not confirm)',
            };
        }
        if (existing.status === 'rejected') {
            return {
                ok: false,
                code: 'rejected',
                error: 'the owner rejected this proposal via structured consent UI',
            };
        }
        if (existing.status === 'executing') {
            return {
                ok: false,
                code: 'in-flight',
                error: 'this confirmed proposal is already being executed',
            };
        }
        if (existing.status === 'executed') {
            return {
                ok: false,
                code: 'already-executed',
                error: 'this confirmed proposal has already been executed',
            };
        }
        if (existing.status === 'uncertain') {
            return {
                ok: false,
                code: 'uncertain-outcome',
                error: 'previous execution outcome was indeterminate; check external state and re-propose for fresh owner confirmation',
            };
        }
        if (existing.status === 'cancelled') {
            return {
                ok: false,
                code: 'cancelled',
                error: 'previous execution was cancelled; re-propose for fresh owner confirmation',
            };
        }
        if (existing.contentHash !== currentContentHash) {
            return {
                ok: false,
                code: 'content-changed',
                error: 'proposal content changed after owner confirmation; re-confirmation is required',
            };
        }
        return { ok: true, record: existing };
    }
    /**
     * Atomically verify and claim exclusive execution ownership BEFORE any side effect runs (`approved -> executing`).
     * Concurrent callers for the same proposal are synchronously refused with `in-flight`.
     */
    claim(kind, proposalId, currentContentHash) {
        const verified = this.verify(kind, proposalId, currentContentHash);
        if (!verified.ok)
            return verified;
        const k = this.key(kind, proposalId);
        const claimed = {
            ...verified.record,
            status: 'executing',
            claimedAt: this.now().toISOString(),
        };
        this.records.set(k, claimed);
        this.persist();
        return { ok: true, record: claimed };
    }
    /** Mark a claimed execution as completed (`executing -> executed`, terminal; cannot be replayed). */
    complete(kind, proposalId) {
        const k = this.key(kind, proposalId);
        const existing = this.records.get(k);
        if (existing === undefined)
            return undefined;
        const settled = {
            ...existing,
            status: 'executed',
            settledAt: this.now().toISOString(),
        };
        this.records.set(k, settled);
        this.persist();
        return settled;
    }
    /**
     * Mark a claimed execution as indeterminate (`executing -> uncertain`, terminal).
     * Never reverts to `approved`, preventing silent double-execution after transport failure or partial side effects.
     */
    markUncertain(kind, proposalId, note) {
        const k = this.key(kind, proposalId);
        const existing = this.records.get(k);
        if (existing === undefined)
            return undefined;
        const settled = {
            ...existing,
            status: 'uncertain',
            settledAt: this.now().toISOString(),
            outcomeNote: note.slice(0, 300),
        };
        this.records.set(k, settled);
        this.persist();
        return settled;
    }
    /**
     * Mark a claimed execution as cancelled (`executing -> cancelled`, terminal).
     * Never reverts to `approved`; fresh owner confirmation is required to retry.
     */
    markCancelled(kind, proposalId, note) {
        const k = this.key(kind, proposalId);
        const existing = this.records.get(k);
        if (existing === undefined)
            return undefined;
        const settled = {
            ...existing,
            status: 'cancelled',
            settledAt: this.now().toISOString(),
            outcomeNote: note.slice(0, 300),
        };
        this.records.set(k, settled);
        this.persist();
        return settled;
    }
    /**
     * #967: close the records nothing is left to decide on (`why` names the reason): `pending` or `approved` -> `cancelled`.
     * An execution under way or over, and an owner's rejection, are left as they are.
     */
    closeDead(why) {
        let closed = 0;
        for (const [k, record] of this.records) {
            if (record.status !== 'pending' && record.status !== 'approved')
                continue;
            const note = why(record);
            if (note === undefined)
                continue;
            this.records.set(k, { ...record, status: 'cancelled', settledAt: this.now().toISOString(), outcomeNote: note.slice(0, 300) });
            closed++;
        }
        if (closed > 0)
            this.persist();
        return closed;
    }
    /** Consume a verified consent record after execution so it cannot be replayed. */
    consume(kind, proposalId) {
        this.records.delete(this.key(kind, proposalId));
        this.persist();
    }
    /** Read-only snapshot of stored consent records, optionally filtered by session. */
    list(session) {
        const all = [...this.records.values()];
        return session === undefined ? all : all.filter(r => r.session === session);
    }
    get(kind, proposalId) {
        return this.records.get(this.key(kind, proposalId));
    }
}
