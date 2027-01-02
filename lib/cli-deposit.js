/**
 * CLI 户口登记处 (gh#45, owner rulings 2026-10-24):
 *   ① handle = <agent-name>/<uuid·8B (16 hex)> — the name is custom, the
 *      suffix is forced 16-hex by shape gate;
 *   ② one key, multiple registrations — v1: the local home host;
 *   ③ deposit TTL: default AND max 4h — expiry auto-deregisters (the CLI
 *      vanishes from the card face and the directory; re-publish returns).
 *
 * The deposit is the CLI's "household registration": the home host serves
 * the CLI's SIGNED card at /a2a/cli/<handle>/.well-known/agent-card.json
 * (an OriginClaim fetch of the CLI envelope lands exactly there), lists
 * the handle in its own card's sessionTeams (so the whole fleet sees the
 * CLI as a member card — draggable into canvas teams = the operator link),
 * and holds a mailbox for inbound deliveries (receipts land here; the CLI
 * polls while alive).
 */
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { splitQualifiedMember } from "./canvas-member.js";
import { verifyCard } from "./card.js";
import { harnessOf } from "./harness.js";
import { answerIn, answerOf, timeIn } from "./kept-answer.js";
import { writeTaskLedger } from "./task-ledger-persistence.js";
import { parseReceiptMailbox, receiptMailboxHash, RECEIPT_MAILBOX_CAP, RECEIPT_MAILBOX_RETENTION_MS } from "./receipt-mailbox.js";
/** Owner ruling ③: the default AND maximum online window. */
export const CLI_DEPOSIT_TTL_MS = 4 * 60 * 60 * 1000;
/**
 * gh#47 tombstone bound: expired deposits stay visible as OFFLINE rows
 * (newest TOMBSTONE_CAP keep their handle/name so team refs never dangle
 * silently) — the owner manages CLI nodes like session nodes.
 */
export const CLI_TOMBSTONE_CAP = 16;
/** Owner ruling ①: <agent-name>/<uuid·8B>. The name is [a-z0-9-]{1,32}. */
export const CLI_HANDLE_RE = /^([a-z0-9-]{1,32})\/([0-9a-f]{16})$/;
/**
 * superagent-root-team S5: whether `to` is a CLI identity deposited on another host. A team identity's receipt or follow-up
 * to one goes out from the team identity (its CLI), not in-process: the in-process send speaks for this host, and the
 * identity's home host has an operator link for the team identity only (a root team's requester link), not for this host.
 */
export const remoteCliTarget = (to, depositedHere) => CLI_HANDLE_RE.test(to) && !depositedHere(to);
/** One mailbox entry for a deposited handle. */
/**
 * #881 v2 B2: the network ledger's verdict on a receipt row. `settled`: this receipt resolved an owed row. `held`: an
 * interim receipt (acknowledgement, progress, attention with a question) marked one. `refused`: the ledger refused its
 * settler. `none`: it settled nothing it may (not owed here, another identity's row, a task another receipt settled).
 * `pending`: stored, not decided yet. Only `settled` and `held` are positive.
 */
export const MAIL_SETTLEMENTS = ['settled', 'held', 'refused', 'none', 'pending'];
const SETTLEMENT_REASON_MAX = 64;
const withSettlement = (m, s) => {
    const { settlement: _s, settlement_reason: _r, ...rest } = m;
    void _s;
    void _r;
    return { ...rest, settlement: s.settlement, ...(s.reason !== undefined && s.reason !== '' ? { settlement_reason: s.reason.slice(0, SETTLEMENT_REASON_MAX) } : {}) };
};
/**
 * #881 v2 B2: after an original receipt returned into a local CLI mailbox settles, its row gets the verdict (it was stored
 * pending, before the settlement could run). Other lanes have no row here; a failed settlement leaves the row pending for
 * the retry. A storage failure is reported, never thrown: the settlement itself stands. Returns whether it settled.
 */
export function markReturnedReceipt(store, record, settled, warn) {
    if (settled.ok && record.lane.kind === 'local-cli') {
        try {
            store.settleRow(record.target, record.transportId, settled.settlement);
        }
        catch {
            warn('a2a: receipt row verdict not stored; the row stays pending');
        }
    }
    return settled.ok;
}
/** A row as its reader is given it. */
const plainRow = ({ host: _host, read_at: _read, answer: _answer, ...row }) => row;
/** p1-mail-proof: the AuthProof values a restored row may carry (task-auth.ts); anything else is dropped. */
const MAIL_PROOFS = ['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity', 'in-process', 'none'];
/**
 * p1-mail-admission: the AdmissionRule names a restored row may carry (task-auth.ts); anything else is dropped. Kept
 * literal like MAIL_PROOFS (no runtime import back into task-auth); a unit test pins it to task-auth's full set.
 */
export const MAIL_ADMISSIONS = ['scope-off', 'host-face', 'local-exempt', 'roster-shared', 'canvas-shared', 'remote-ref-samezone', 'remote-ref-foreign', 'remote-ref-cli', 'peer-org', 'node-fact', 'cli-deposit', 'superagent-intake', 'request-recovery'];
const MAIL_PROOFS_COMPLETE = true;
const MAIL_ADMISSIONS_COMPLETE = true;
void MAIL_PROOFS_COMPLETE;
void MAIL_ADMISSIONS_COMPLETE;
/** A fresh mailbox epoch: any reader's seq cursor from another epoch is void. */
const newEpoch = () => randomUUID().replace(/-/g, '').slice(0, 12);
const isSeq = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 1;
/** p1-mail-proof: a damaged snapshot never promotes a row's proof — an unknown value (or a non-string receipt_for) is dropped. */
function sanitizeMail(m) {
    const { proof, receipt_for: receiptFor, admission, settlement, settlement_reason: settlementReason, host, read_at: readAt, answer, ...rest } = m;
    return {
        ...rest,
        ...(host === true ? { host } : {}), ...timeIn('read_at', readAt), ...answerIn(answer),
        ...(typeof proof === 'string' && MAIL_PROOFS.includes(proof) ? { proof: proof } : {}),
        ...(typeof receiptFor === 'string' && receiptFor !== '' ? { receipt_for: receiptFor } : {}),
        // p1-mail-admission: likewise an admission value outside the rule set is dropped, never kept as a link.
        ...(typeof admission === 'string' && MAIL_ADMISSIONS.includes(admission) ? { admission: admission } : {}),
        // #881 v2 B2: a verdict outside the set is dropped (the row then has none, which no reader takes as positive).
        ...(typeof settlement === 'string' && MAIL_SETTLEMENTS.includes(settlement) ? { settlement: settlement } : {}),
        ...(typeof settlementReason === 'string' && settlementReason !== '' ? { settlement_reason: settlementReason.slice(0, SETTLEMENT_REASON_MAX) } : {}),
    };
}
/** The harness a deposited card names; undefined when it names none. */
const harnessIn = (cardJson) => { try {
    return harnessOf(JSON.parse(cardJson));
}
catch {
    return undefined;
} };
/** The public key a stored card was published with ('' when it does not parse: never equal to a verified key, so fail-closed). */
const publicKeyOf = (cardJson) => {
    try {
        const key = JSON.parse(cardJson)?.publicKey;
        return typeof key === 'string' ? key : '';
    }
    catch {
        return '';
    }
};
/**
 * superagent p1-mail-admission (M-2): the bytes a CLI identity signs to ask its home host how a caller would be admitted
 * to it. The CLI builds the same array (cli/a2a.mjs); a unit test pins the two together.
 */
export const admissionQueryPayload = (handle, caller, ingress, ts, task) => 
// #697 review R1: a query about one task signs that task too (a domain-separated form), so a link judged for a task's
// birth is never borrowed by another task of the same caller.
task === undefined ? JSON.stringify(['a2a-admission', handle, caller, ingress, ts]) : JSON.stringify(['a2a-admission/2', handle, caller, ingress, ts, task]);
/** How far an admission query's timestamp may stray from this host's clock (the OriginClaim window). */
export const ADMISSION_QUERY_WINDOW_MS = 300_000;
/**
 * Whether an admission query really comes from `handle` itself: signed with the key its LIVE deposit was published
 * with, fresh, over exactly these fields. Anything else is refused — so a holder of the control key cannot ask about
 * another identity's links (global review of the p1-mail-admission design).
 */
export function verifyAdmissionQuery(cardJson, q, now) {
    if (cardJson === undefined || !Number.isFinite(q.ts) || Math.abs(now - q.ts) > ADMISSION_QUERY_WINDOW_MS || q.sig === '')
        return false;
    const key = publicKeyOf(cardJson);
    if (key === '')
        return false;
    try {
        const publicKey = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
        return verify(null, Buffer.from(admissionQueryPayload(q.handle, q.caller, q.ingress, q.ts, q.task)), publicKey, Buffer.from(q.sig, 'base64'));
    }
    catch {
        return false;
    }
}
/**
 * The bytes a CLI identity signs for `cli-deposit` `inbox`, `revoke` and `publish` actions.
 * The CLI builds the same JSON array (`cli/a2a.mjs`); a unit test pins the two together.
 */
export const cliDepositActionPayload = (action, handle, ts, afterSeq) => action === 'inbox' && afterSeq !== undefined
    ? JSON.stringify(['a2a-cli-inbox/2', handle, ts, afterSeq])
    : JSON.stringify([`a2a-cli-${action}`, handle, ts]);
/** What an identity signs beside its publish to say which session it speaks for: a card is public, and whoever has one could say it otherwise. */
export const cliSessionPayload = (handle, ts, session) => JSON.stringify(['a2a-cli-session', handle, ts, session]);
/**
 * Extract the SPKI public key (base64) for a deposited handle (live or offline tombstone),
 * also supporting partial test doubles that expose only `get()`.
 */
export function cliDepositPublicKey(store, handle) {
    if (typeof store.heldKey === 'function')
        return store.heldKey(handle);
    const cardJson = store.get(handle)?.cardJson;
    if (cardJson === undefined)
        return undefined;
    const key = publicKeyOf(cardJson);
    return key === '' ? undefined : key;
}
/**
 * Whether a `cli-deposit` `inbox`, `revoke` or `publish` request is signed by `handle`'s deposited key,
 * within `ADMISSION_QUERY_WINDOW_MS`, over the exact action fields.
 */
export function verifyCliDepositAction(publicKeySpkiBase64, q, now) {
    return signedJustNow(publicKeySpkiBase64, q, cliDepositActionPayload(q.action, q.handle, q.ts, q.afterSeq), now);
}
const signedJustNow = (publicKeySpkiBase64, q, payload, now) => {
    if (publicKeySpkiBase64 === undefined || publicKeySpkiBase64 === '' || q.handle === '' || !Number.isFinite(q.ts) || Math.abs(now - q.ts) > ADMISSION_QUERY_WINDOW_MS || q.sig === '')
        return false;
    try {
        const publicKey = createPublicKey({ key: Buffer.from(publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' });
        return verify(null, Buffer.from(payload), publicKey, Buffer.from(q.sig, 'base64'));
    }
    catch {
        return false;
    }
};
/**
 * #57 S1: the bytes a CLI identity signs to run a read-only forward preflight on its home host.
 * Domain-separated from admission/inbox/revoke; the CLI builds the identical array (`cli/a2a.mjs`).
 */
export const forwardCheckQueryPayload = (handle, team, ts, audience) => audience === undefined
    ? JSON.stringify(['a2a-forward-check', handle, team, ts])
    : JSON.stringify(['a2a-forward-check/2', handle, team, ts, audience]);
/**
 * Whether a `cli-deposit` `forward-check` query is signed by `handle`'s deposited key (live or offline tombstone),
 * fresh within `ADMISSION_QUERY_WINDOW_MS`, over the exact query fields.
 */
export function verifyForwardCheckQuery(publicKeySpkiBase64, q, now) {
    if (publicKeySpkiBase64 === undefined || publicKeySpkiBase64 === '' || q.handle === '' || q.team === '' || !Number.isFinite(q.ts) || Math.abs(now - q.ts) > ADMISSION_QUERY_WINDOW_MS || q.sig === '')
        return false;
    if (q.audience !== undefined && q.audience === '')
        return false;
    try {
        const publicKey = createPublicKey({ key: Buffer.from(publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' });
        return verify(null, Buffer.from(forwardCheckQueryPayload(q.handle, q.team, q.ts, q.audience)), publicKey, Buffer.from(q.sig, 'base64'));
    }
    catch {
        return false;
    }
}
/**
 * #1492: the bytes a CLI identity signs to read the receipt for one task it sent — one row, read-only, the inbox
 * cursor untouched. Domain-separated from the other CLI forms; the CLI builds the identical array (`cli/a2a.mjs`).
 */
export const receiptReadPayload = (handle, from, taskId, contextId, ts) => JSON.stringify(['a2a-receipt-read-v1', handle, from, taskId, contextId, ts]);
/**
 * #1492: whether a receipt read is signed by `handle`'s deposited key (live or offline tombstone), fresh within
 * `ADMISSION_QUERY_WINDOW_MS`, over exactly the sender, task and conversation it names.
 */
export function verifyReceiptRead(publicKeySpkiBase64, q, now) {
    if (publicKeySpkiBase64 === undefined || publicKeySpkiBase64 === '' || q.handle === '' || q.from === '' || q.taskId === '' || q.contextId === '' || !Number.isFinite(q.ts) || Math.abs(now - q.ts) > ADMISSION_QUERY_WINDOW_MS || q.sig === '')
        return false;
    try {
        const publicKey = createPublicKey({ key: Buffer.from(publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' });
        return verify(null, Buffer.from(receiptReadPayload(q.handle, q.from, q.taskId, q.contextId, q.ts)), publicKey, Buffer.from(q.sig, 'base64'));
    }
    catch {
        return false;
    }
}
export const MAILBOX_CAP = 64;
export const MAILBOX_TEXT_CAP = 4000;
/** A receipt is kept whole: its outbox and its journal take 16,000 characters, and it arrives under a header. */
export const MAILBOX_RECEIPT_CAP = 17_000;
/** #990: cap on orphaned `nextSeq` cursors kept after their deposit and mailbox are gone. */
export const CLI_NEXT_SEQ_CAP = 256;
export class CliDepositStore {
    path;
    deposits = new Map();
    mailbox = new Map();
    nextSeq = new Map();
    dropped = new Map();
    truncated = new Map();
    epoch = newEpoch();
    /** gh#113 review: true while the last write failed — the epoch on disk no longer matches memory. */
    unpersisted = false;
    receiptCommits = [];
    receiptCommitsCorrupt = false;
    now;
    /** >0 while inside batch(): mutations coalesce into one synchronous commit at batch exit. */
    batchDepth = 0;
    batchDirty = false;
    constructor(path, options) {
        this.path = path;
        this.now = options?.now ?? (() => Date.now());
        this.restore();
    }
    /**
     * Run a synchronous sequence of deposit/mail/revoke/sweep mutations with one atomic commit on exit.
     * Single calls outside batch() keep their immediate synchronous commit contract; receipt-journal writes stay immediate.
     */
    batch(fn) {
        this.batchDepth += 1;
        try {
            return fn();
        }
        finally {
            this.batchDepth -= 1;
            if (this.batchDepth === 0 && this.batchDirty) {
                this.batchDirty = false;
                this.persist();
            }
        }
    }
    requestPersist() {
        if (this.batchDepth > 0)
            this.batchDirty = true;
        else
            this.persist();
    }
    /**
     * Deposit (or refresh) one CLI card. TTL is clamped to the 4h ruling.
     * @param its - the session the identity speaks for now, and its signature of that; without a good one the deposit names none.
     */
    deposit(cardJson, signedAt = 0, its = {}) {
        let parsed;
        try {
            parsed = JSON.parse(cardJson);
        }
        catch {
            return { ok: false, error: 'card is not JSON' };
        }
        const verdict = verifyCard(parsed, this.now());
        if (!verdict.ok)
            return { ok: false, error: `card verification failed (${verdict.reason})` };
        if (typeof verdict.card.team !== 'string' || !CLI_HANDLE_RE.test(verdict.card.team)) {
            return { ok: false, error: `card.team must be the CLI handle <agent-name>/<uuid16hex>, got "${String(verdict.card.team)}"` };
        }
        const handle = verdict.card.team;
        const name = CLI_HANDLE_RE.exec(handle)[1];
        if (verdict.card.team !== `${name}/${CLI_HANDLE_RE.exec(handle)[2]}`)
            return { ok: false, error: 'handle mismatch' };
        const ttl = Math.min(CLI_DEPOSIT_TTL_MS, CLI_DEPOSIT_TTL_MS);
        const at = this.now();
        const prior = this.deposits.get(handle);
        // gh#137: same handle, same key. A live deposit or a tombstone pins the
        // handle to the key it was published with; a different key is refused
        // until the old deposit is revoked explicitly (a2a revoke), so a swap is
        // a visible act, never a silent overwrite (an `init --force` collision).
        if (prior !== undefined && publicKeyOf(prior.cardJson) !== verdict.card.publicKey) {
            return { ok: false, error: `handle ${handle} is held by another key (${prior.expiredAt !== undefined ? 'offline' : 'live'} deposit) — revoke it first (a2a revoke), then publish` };
        }
        // gh#47: a re-publish un-tombstones (expiredAt clears) and refreshes
        // the card — same handle, same key, back online.
        // A clock far from ours says nothing: kept, it would hold up what this identity signs once its clock is right.
        const signed = Math.max(prior?.signedAt ?? 0, Math.abs(at - signedAt) <= ADMISSION_QUERY_WINDOW_MS ? signedAt : 0);
        const { session, sig } = its;
        const speaks = typeof session === 'string' && session.length <= 200 && typeof sig === 'string' && !this.publishedSince(handle, signedAt) && signedJustNow(verdict.card.publicKey, { handle, ts: signedAt, sig }, cliSessionPayload(handle, signedAt, session), at);
        const row = { handle, name, cardJson, depositedAt: at, expiresAt: at + ttl, ...(signed > 0 ? { signedAt: signed } : {}), ...(speaks ? { session } : {}) };
        this.deposits.set(handle, row);
        this.pruneTombstones();
        this.requestPersist();
        return { ok: true, handle, expiresAt: row.expiresAt };
    }
    /** Whether the identity published after it signed something at `ts`: then that is an old request sent again, and counts no more. */
    publishedSince(handle, ts) { return ts < (this.deposits.get(handle)?.signedAt ?? 0); }
    revoke(handle) {
        const had = this.deposits.delete(handle);
        if (had) {
            this.dropOrphanedHandle(handle);
            this.pruneOrphanedNextSeq();
            this.requestPersist();
        }
        return had;
    }
    /** Active deposits (sweeping expired ones — ruling ③ auto-deregister). */
    /** LIVE deposits only (tombstones excluded — the control list is the
     *  online roster; offline rows ride directoryRows for the board). */
    list() {
        this.sweep();
        return [...this.deposits.values()].filter(row => row.expiredAt === undefined && row.expiresAt > this.now());
    }
    get(handle) {
        const row = this.deposits.get(handle);
        if (row === undefined)
            return undefined;
        if (row.expiresAt <= this.now()) {
            if (row.expiredAt === undefined) {
                // gh#47: expire into a TOMBSTONE (offline) instead of deleting —
                // the handle stays visible; only the LIVE row is gone.
                this.markExpired(row);
            }
            return undefined;
        }
        return row;
    }
    /** Operator-established local household identity, including its offline tombstone; never a remote directory claim. */
    heldKey(handle) { const row = this.deposits.get(handle); return row ? publicKeyOf(row.cardJson) || undefined : undefined; }
    /** Card-serve rows: LIVE deposits only (an expired card 404s). */
    cardRows() {
        return this.list().filter(row => row.expiredAt === undefined && row.expiresAt > this.now())
            .map(row => ({ team: row.handle, name: row.name, description: `cli — deposited identity (no wake; mailbox)${row.expiredAt !== undefined ? ' [offline]' : ''}` }));
    }
    /**
     * gh#47 directory rows: LIVE + TOMBSTONE (offline) — the board renders
     * offline member cards grayed but PRESENT, so a canvas ref to an expired
     * CLI never dangles silently. Re-publish un-tombstones (same handle).
     */
    directoryRows() {
        this.sweep();
        return this.seats().map(({ handle, name, harness, offline }) => ({
            team: handle,
            name,
            description: offline
                ? 'cli — offline (deposit expired; re-publish to return)'
                : 'cli — deposited identity (no wake; mailbox)',
            offline,
            harness,
        }));
    }
    /** Who is deposited here, also those that are offline, each with the session it speaks for. Only a look: nothing is marked and nothing written. */
    seats() {
        const now = this.now();
        return [...this.deposits.values()].map(({ handle, name, cardJson, session, expiredAt, expiresAt }) => {
            const harness = harnessIn(cardJson);
            return { handle, name, ...(harness !== undefined ? { harness } : {}), ...(session !== undefined ? { session } : {}), offline: expiredAt !== undefined || expiresAt <= now };
        });
    }
    /**
     * superagent p1-mailbox-owes (S33): the live deposit's signed card declares it owes a receipt for what its mailbox
     * takes (`capabilities.owes === true`). Read from the verified card kept verbatim, so it survives a restart and a
     * re-publish without the flag withdraws it.
     */
    owes(handle) {
        const row = this.get(handle);
        if (row === undefined)
            return false;
        try {
            const capabilities = JSON.parse(row.cardJson)?.capabilities;
            return typeof capabilities === 'object' && capabilities !== null && capabilities.owes === true;
        }
        catch {
            return false;
        }
    }
    /** Add one row to `handle`'s mailbox; returns the rows the cap pushed out by this delivery (oldest last), for their owed books. */
    mail(handle, from, text, dup, thread) {
        const list = this.mailbox.get(handle) ?? [];
        const seq = this.nextSeq.get(handle) ?? 1;
        this.nextSeq.set(handle, seq + 1);
        const cap = thread?.receiptFor === undefined ? MAILBOX_TEXT_CAP : MAILBOX_RECEIPT_CAP;
        const cut = text.length > cap;
        if (cut)
            this.truncated.set(handle, (this.truncated.get(handle) ?? 0) + 1);
        list.unshift({ at: this.now(), from, text: cut ? text.slice(0, cap) : text, seq, ...(cut ? { truncated: true, chars: text.length } : {}), ...(dup !== undefined ? { dup } : {}),
            ...(thread?.taskId ? { task_id: thread.taskId } : {}), ...(thread?.contextId ? { context_id: thread.contextId } : {}),
            ...(thread?.disposition !== undefined ? { disposition: thread.disposition } : {}),
            ...(thread?.proof !== undefined ? { proof: thread.proof } : {}), ...(thread?.receiptFor ? { receipt_for: thread.receiptFor } : {}),
            ...(thread?.admission !== undefined ? { admission: thread.admission } : {}),
            ...(thread?.settlement !== undefined ? { settlement: thread.settlement } : {}),
            ...(thread?.settlementReason !== undefined && thread.settlementReason !== '' ? { settlement_reason: thread.settlementReason.slice(0, SETTLEMENT_REASON_MAX) } : {}), ...(thread?.host === true ? { host: true } : {}) });
        // gh#113: the cap still holds, but what it pushes out is counted, not lost silently.
        if (list.length > MAILBOX_CAP)
            this.dropped.set(handle, (this.dropped.get(handle) ?? 0) + list.length - MAILBOX_CAP);
        this.mailbox.set(handle, list.slice(0, MAILBOX_CAP));
        this.requestPersist();
        return list.slice(MAILBOX_CAP);
    }
    /** Receipt-only mailbox commit: fixed transport id deduplicates and persistence must precede success. */
    mailReceipt(handle, from, text, thread, dup, commit) {
        if (this.receiptCommitsCorrupt)
            throw Error('receipt mailbox journal is corrupt');
        if (!this.get(handle) || !thread.taskId || !thread.receiptFor || text.length > MAILBOX_RECEIPT_CAP)
            throw Error('receipt mailbox is unavailable or invalid');
        const prior = this.mailbox.get(handle) ?? [], same = prior.find(row => row.task_id === thread.taskId);
        if (same && (same.text !== text || same.from !== from || same.receipt_for !== thread.receiptFor))
            throw Error('receipt mailbox transport identity conflict');
        const retained = this.receiptCommits.filter(r => r.phase === 'pending' || this.now() - r.at <= RECEIPT_MAILBOX_RETENTION_MS);
        if (commit) {
            const parsed = parseReceiptMailbox(commit), old = retained.find(r => r.transportId === thread.taskId);
            if (!parsed || parsed.transportId !== thread.taskId || parsed.handle !== handle || parsed.from !== from || parsed.targetKey !== this.heldKey(handle))
                throw Error('receipt mailbox commit binding mismatch');
            if (old && (old.fingerprint !== parsed.fingerprint || old.handle !== parsed.handle || old.from !== parsed.from || old.message !== parsed.message || old.targetKey !== parsed.targetKey || old.originalBirth !== parsed.originalBirth || JSON.stringify(old.settler) !== JSON.stringify(parsed.settler)))
                throw Error('receipt mailbox commit identity conflict');
            // #708 R2: slots held for session receipts in flight are not this mailbox write's to take.
            if (!old && retained.filter(r => r.phase === 'pending').length + this.sessionReceiptSlots >= RECEIPT_MAILBOX_CAP)
                throw Error('receipt mailbox journal capacity full');
            if (!old) {
                while (retained.length >= RECEIPT_MAILBOX_CAP) {
                    const i = retained.findLastIndex(r => r.phase !== 'pending');
                    if (i < 0)
                        throw Error('receipt mailbox journal capacity full');
                    retained.splice(i, 1);
                }
                retained.unshift(parsed);
            }
        }
        const seq = this.nextSeq.get(handle) ?? 1;
        const list = same ? prior : [{ at: this.now(), from, text, seq, ...(dup ? { dup } : {}), task_id: thread.taskId, receipt_for: thread.receiptFor, ...(thread.contextId ? { context_id: thread.contextId } : {}), ...(thread.proof ? { proof: thread.proof } : {}), ...(thread.admission ? { admission: thread.admission } : {}), ...(thread.disposition ? { disposition: thread.disposition } : {}), settlement: thread.settlement ?? 'pending', ...(thread.settlementReason ? { settlement_reason: thread.settlementReason.slice(0, SETTLEMENT_REASON_MAX) } : {}) }, ...prior].slice(0, MAILBOX_CAP);
        const dropped = (this.dropped.get(handle) ?? 0) + (same ? 0 : Math.max(0, prior.length + 1 - MAILBOX_CAP));
        const snapshot = { receiptCommits: retained, deposits: [...this.deposits.values()], mailbox: { ...Object.fromEntries(this.mailbox), [handle]: list }, epoch: this.epoch, nextSeq: { ...Object.fromEntries(this.nextSeq), [handle]: same ? seq : seq + 1 }, dropped: { ...Object.fromEntries(this.dropped), [handle]: dropped }, truncated: Object.fromEntries(this.truncated) };
        writeTaskLedger(this.path, JSON.stringify(snapshot));
        this.receiptCommits = retained;
        this.mailbox.set(handle, list);
        if (!same)
            this.nextSeq.set(handle, seq + 1);
        this.dropped.set(handle, dropped);
        this.unpersisted = false;
        return same ? [] : prior.slice(Math.max(0, MAILBOX_CAP - 1));
    }
    /**
     * #708 R2: journal a receipt already inserted into a SESSION whose local settlement commit failed, so the same
     * recovery scan finishes only that settlement later (never a second insertion). `targetKey` is `session:<id>`.
     */
    /** #708 R2: pending-journal slots held for session receipts being inserted right now (in memory; nothing is inserted across a restart). */
    sessionReceiptSlots = 0;
    /**
     * #708 R2 (capacity): hold one pending-journal slot for a session receipt BEFORE it is inserted, so a later settlement
     * failure can always be journaled. Undefined when the journal is full of pending records (or corrupt): the caller then
     * refuses before insertion. The returned release is idempotent.
     */
    reserveSessionReceiptSlot() {
        if (this.receiptCommitsCorrupt)
            return undefined;
        if (this.receiptCommits.filter(r => r.phase === 'pending').length + this.sessionReceiptSlots >= RECEIPT_MAILBOX_CAP)
            return undefined;
        this.sessionReceiptSlots++;
        let held = true;
        return () => { if (held) {
            held = false;
            this.sessionReceiptSlots--;
        } };
    }
    /** `slot` is the reservation this receipt holds; it is released before the slot is counted, then the record takes it. */
    journalSessionReceipt(commit, slot) {
        slot?.();
        if (this.receiptCommitsCorrupt)
            throw Error('receipt mailbox journal is corrupt');
        const parsed = parseReceiptMailbox(commit);
        if (!parsed || parsed.phase !== 'pending' || !parsed.targetKey.startsWith('session:'))
            throw Error('session receipt commit is invalid');
        const retained = this.receiptCommits.filter(r => r.phase === 'pending' || this.now() - r.at <= RECEIPT_MAILBOX_RETENTION_MS), old = retained.find(r => r.transportId === parsed.transportId);
        if (old) {
            if (old.fingerprint !== parsed.fingerprint || old.handle !== parsed.handle || old.from !== parsed.from || old.message !== parsed.message || old.targetKey !== parsed.targetKey || old.originalBirth !== parsed.originalBirth || JSON.stringify(old.settler) !== JSON.stringify(parsed.settler))
                throw Error('receipt mailbox commit identity conflict');
            return;
        }
        // Other receipts' held slots stay theirs; this one's slot was released above and is taken by this record.
        if (retained.filter(r => r.phase === 'pending').length + this.sessionReceiptSlots >= RECEIPT_MAILBOX_CAP)
            throw Error('receipt mailbox journal capacity full');
        while (retained.length >= RECEIPT_MAILBOX_CAP) {
            const i = retained.findLastIndex(r => r.phase !== 'pending');
            if (i < 0)
                throw Error('receipt mailbox journal capacity full');
            retained.splice(i, 1);
        }
        retained.unshift(parsed);
        const snapshot = { receiptCommits: retained, deposits: [...this.deposits.values()], mailbox: Object.fromEntries(this.mailbox), epoch: this.epoch, nextSeq: Object.fromEntries(this.nextSeq), dropped: Object.fromEntries(this.dropped), truncated: Object.fromEntries(this.truncated) };
        writeTaskLedger(this.path, JSON.stringify(snapshot));
        this.receiptCommits = retained;
    }
    pendingReceiptCommits() {
        if (this.receiptCommitsCorrupt)
            throw Error('receipt mailbox journal is corrupt');
        return this.receiptCommits.filter(r => r.phase === 'pending').map(r => structuredClone(r));
    }
    receiptCommitFor(transportId) {
        if (this.receiptCommitsCorrupt)
            throw Error('receipt mailbox journal is corrupt');
        const row = this.receiptCommits.find(r => r.transportId === transportId);
        return row ? structuredClone(row) : undefined;
    }
    /**
     * Finish a journaled receipt; with `settlement`, its mailbox row gets the ledger's verdict in the same write, so a reader
     * never sees a finished phase on a row still marked pending (#881 v2 B2). A session receipt has no row: nothing to mark.
     */
    completeReceiptCommit(transportId, phase, settlement) {
        const before = this.receiptCommits, record = before.find(r => r.transportId === transportId);
        if (!record)
            throw Error('receipt mailbox commit not found');
        const next = before.map(r => { if (r.transportId !== transportId)
            return r; const updated = { ...r, phase }; return { ...updated, hash: receiptMailboxHash(updated) }; });
        const rows = settlement === undefined ? undefined : this.mailbox.get(record.handle), patched = rows?.some(m => m.task_id === transportId) === true ? rows.map(m => m.task_id === transportId ? withSettlement(m, settlement) : m) : undefined;
        const snapshot = { receiptCommits: next, deposits: [...this.deposits.values()], mailbox: { ...Object.fromEntries(this.mailbox), ...(patched !== undefined ? { [record.handle]: patched } : {}) }, epoch: this.epoch, nextSeq: Object.fromEntries(this.nextSeq), dropped: Object.fromEntries(this.dropped), truncated: Object.fromEntries(this.truncated) };
        writeTaskLedger(this.path, JSON.stringify(snapshot));
        this.receiptCommits = next;
        if (patched !== undefined)
            this.mailbox.set(record.handle, patched);
    }
    /**
     * #881 v2 B2: mark one receipt row with the ledger's verdict when its settlement runs after the row was stored (the
     * original-receipt return to a local CLI settles only once delivery is confirmed). False when the row is gone.
     */
    settleRow(handle, transportId, settlement) {
        const rows = this.mailbox.get(handle);
        if (rows === undefined || !rows.some(m => m.task_id === transportId))
            return false;
        const patched = rows.map(m => m.task_id === transportId ? withSettlement(m, settlement) : m);
        const snapshot = { receiptCommits: this.receiptCommits, deposits: [...this.deposits.values()], mailbox: { ...Object.fromEntries(this.mailbox), [handle]: patched }, epoch: this.epoch, nextSeq: Object.fromEntries(this.nextSeq), dropped: Object.fromEntries(this.dropped), truncated: Object.fromEntries(this.truncated) };
        writeTaskLedger(this.path, JSON.stringify(snapshot));
        this.mailbox.set(handle, patched);
        return true;
    }
    /** `handle` has been given these rows of its mailbox. Only the first time counts. */
    markRead(handle, read) {
        const seqs = new Set(read.map(({ seq }) => seq));
        this.mark(handle, row => row.read_at === undefined && seqs.has(row.seq) ? { read_at: this.now() } : undefined);
    }
    /** Takes a message back out of its mailbox, unless it was read there. */
    takeBack(handle, taskId) {
        const rows = this.mailbox.get(handle) ?? [], row = rows.find(one => one.task_id === taskId && one.receipt_for === undefined);
        if (row === undefined || row.read_at !== undefined)
            return row === undefined ? 'gone' : 'read';
        this.mailbox.set(handle, rows.filter(one => one !== row));
        this.requestPersist();
        return 'recalled';
    }
    /** What `handle` answered `to` about a task it holds from there, without a receipt the ledger waited for. The last one counts. */
    answered(handle, taskId, to, text) {
        const plain = (label) => splitQualifiedMember(label)?.handle ?? label;
        this.mark(handle, row => row.task_id === taskId && row.receipt_for === undefined && plain(row.from) === plain(to) ? { answer: answerOf(text, this.now()) } : undefined);
    }
    mark(handle, what) {
        let changed = false;
        const rows = (this.mailbox.get(handle) ?? []).map(row => { const more = what(row); if (more === undefined)
            return row; changed = true; return { ...row, ...more }; });
        if (!changed)
            return;
        this.mailbox.set(handle, rows);
        this.requestPersist();
    }
    readMail(handle) {
        return [...(this.mailbox.get(handle) ?? [])];
    }
    /**
     * #1492: the row in `handle`'s own mailbox that answers task `taskId` (its `receipt_for`) from `from` in conversation
     * `contextId` — the newest result among them, else the newest interim one (an acknowledgement, a progress step or a
     * question, as the ledger's holdsRow counts them), so a late interim row never hides the result. Null when none
     * matches; 'scope' when none matches but the ledger accepted (settled or held) a receipt for the task from another
     * sender or conversation — a row the ledger turned away (anyone may mail one) never makes a refusal, and with
     * `trustVerdicts` false (settlementAuth off, which stores most rows settled without judging them) no row does.
     * A question is told by its canonical transport id `attention-<task>-<qid>`; one sent on another id reads as a
     * result. Reads only: no cursor moves.
     */
    receiptRow(handle, taskId, from, contextId, trustVerdicts = true) {
        const rows = (this.mailbox.get(handle) ?? []).filter(m => m.receipt_for === taskId);
        const exact = rows.filter(m => m.from === from && m.context_id === contextId);
        const interim = (m) => m.disposition === 'acknowledged' || m.disposition === 'progress'
            || (m.disposition === 'attention' && m.task_id?.startsWith(`attention-${taskId}-`) === true);
        const row = exact.find(m => !interim(m)) ?? exact[0];
        if (row !== undefined)
            return plainRow(row);
        return trustVerdicts && rows.some(m => m.settlement === 'settled' || m.settlement === 'held') ? 'scope' : null;
    }
    /** gh#113: the mailbox with its seq bounds and loss counter; `afterSeq` keeps only newer rows. */
    readMailbox(handle, afterSeq) {
        const all = this.mailbox.get(handle) ?? [];
        const next = this.nextSeq.get(handle) ?? 1;
        return {
            mail: (afterSeq === undefined ? all : all.filter(m => m.seq > afterSeq)).map(plainRow),
            epoch: this.epoch,
            next_seq: next,
            oldest_seq: all.length === 0 ? next : Math.min(...all.map(m => m.seq)),
            dropped: this.dropped.get(handle) ?? 0,
        };
    }
    /** gh#113: fleet-wide loss counters for the state face (the team verifier reads them). */
    mailStats() {
        let dropped = 0;
        let truncated = 0;
        for (const n of this.dropped.values())
            dropped += n;
        for (const n of this.truncated.values())
            truncated += n;
        return { dropped, truncated };
    }
    sweep() {
        const now = this.now();
        let dirty = false;
        for (const row of this.deposits.values()) {
            if (row.expiresAt <= now && row.expiredAt === undefined) {
                this.markExpired(row, false);
                dirty = true;
            }
        }
        if (dirty)
            this.pruneAndPersist();
    }
    /** Mark one row expired (tombstone) and persist unless the caller batches the sweep. */
    markExpired(row, persist = true) {
        const tomb = { ...row, expiredAt: this.now() };
        this.deposits.set(tomb.handle, tomb);
        if (persist)
            this.pruneAndPersist();
        return tomb;
    }
    pruneAndPersist() {
        this.pruneTombstones();
        this.requestPersist();
    }
    /** #990: whether an unfinished receipt commit still references `handle`'s mailbox. */
    hasPendingReceiptCommit(handle) {
        return this.receiptCommits.some(r => r.phase === 'pending' && r.handle === handle);
    }
    /** #990: reclaim mailbox and loss counters once a handle leaves `deposits` and has no pending receipt commit. */
    dropOrphanedHandle(handle) {
        if (this.deposits.has(handle) || this.hasPendingReceiptCommit(handle))
            return;
        this.mailbox.delete(handle);
        this.dropped.delete(handle);
        this.truncated.delete(handle);
    }
    /**
     * #990: bound orphaned `nextSeq` entries for handles no longer in `deposits`, `mailbox`, or pending receipt commits.
     * Rotating `epoch` when any orphaned cursor is dropped guarantees a re-deposited handle never reuses seq=1 under the old epoch.
     */
    pruneOrphanedNextSeq() {
        if (this.nextSeq.size <= CLI_NEXT_SEQ_CAP)
            return;
        let pruned = false;
        for (const handle of this.nextSeq.keys()) {
            if (this.nextSeq.size <= CLI_NEXT_SEQ_CAP)
                break;
            if (this.deposits.has(handle) || this.mailbox.has(handle) || this.hasPendingReceiptCommit(handle))
                continue;
            this.nextSeq.delete(handle);
            pruned = true;
        }
        if (pruned)
            this.epoch = newEpoch();
    }
    /** Keep at most TOMBSTONE_CAP offline rows — oldest evictions fall off. */
    pruneTombstones() {
        const tombstones = [...this.deposits.values()].filter(row => row.expiredAt !== undefined);
        if (tombstones.length <= CLI_TOMBSTONE_CAP)
            return;
        tombstones.sort((a, b) => (a.expiredAt ?? 0) - (b.expiredAt ?? 0));
        for (let i = 0; i < tombstones.length - CLI_TOMBSTONE_CAP; i += 1) {
            const handle = tombstones[i].handle;
            this.deposits.delete(handle);
            this.dropOrphanedHandle(handle);
        }
        this.pruneOrphanedNextSeq();
    }
    persist() {
        const mailbox = {};
        for (const [handle, list] of this.mailbox)
            mailbox[handle] = [...list];
        const snapshot = {
            deposits: [...this.deposits.values()], mailbox, epoch: this.epoch,
            ...(this.receiptCommits.length ? { receiptCommits: this.receiptCommits } : {}), ...(this.receiptCommitsCorrupt ? { receiptCommitsCorrupt: true } : {}),
            nextSeq: Object.fromEntries(this.nextSeq), dropped: Object.fromEntries(this.dropped), truncated: Object.fromEntries(this.truncated),
        };
        try {
            writeTaskLedger(this.path, JSON.stringify(snapshot));
            this.unpersisted = false;
        }
        catch {
            // Persistence stays best-effort (re-publishes self-heal), but a seq
            // handed out from memory must never be handed out again after a
            // restart under the same epoch: the disk still holds the older
            // nextSeq, so a reader holding a newer seq would skip new mail.
            // Leave the epoch on disk behind — readers of this memory-only run
            // fall back to their `at` cursor after a restart (gh#113 review P2).
            if (!this.unpersisted) {
                this.unpersisted = true;
                this.epoch = newEpoch();
            }
        }
    }
    restore() {
        if (this.path === '' || !existsSync(this.path))
            return;
        try {
            const snapshot = JSON.parse(readFileSync(this.path, 'utf8'));
            if (snapshot.receiptCommitsCorrupt)
                this.receiptCommitsCorrupt = true;
            if (snapshot.receiptCommits !== undefined) {
                if (!Array.isArray(snapshot.receiptCommits) || snapshot.receiptCommits.length > RECEIPT_MAILBOX_CAP)
                    this.receiptCommitsCorrupt = true;
                else
                    for (const raw of snapshot.receiptCommits) {
                        const parsed = parseReceiptMailbox(raw);
                        if (!parsed || this.receiptCommits.some(r => r.transportId === parsed.transportId)) {
                            this.receiptCommitsCorrupt = true;
                            break;
                        }
                        this.receiptCommits.push(parsed);
                    }
            }
            for (const row of snapshot.deposits ?? []) {
                if (typeof row?.handle === 'string' && typeof row.cardJson === 'string' && typeof row.expiresAt === 'number') {
                    this.deposits.set(row.handle, row);
                }
            }
            // The epoch is kept only when the seq record that goes with it survived:
            // an epoch without nextSeq would restart seq at 1 under the same name.
            let keepEpoch = typeof snapshot.epoch === 'string' && snapshot.epoch !== '' && snapshot.nextSeq !== null && typeof snapshot.nextSeq === 'object';
            const counts = (record, into) => {
                let clean = true;
                for (const [handle, n] of Object.entries(record ?? {})) {
                    if (typeof n === 'number' && Number.isInteger(n) && n >= 0)
                        into.set(handle, n);
                    else
                        clean = false;
                }
                return clean;
            };
            // A nextSeq value we cannot read, or a mailbox handle with no nextSeq,
            // could hand out seq again under the kept epoch: start a new one.
            if (!counts(snapshot.nextSeq, this.nextSeq))
                keepEpoch = false;
            for (const handle of Object.keys(snapshot.mailbox ?? {}))
                if (!this.nextSeq.has(handle))
                    keepEpoch = false;
            counts(snapshot.dropped, this.dropped);
            counts(snapshot.truncated, this.truncated);
            let renumbered = false;
            for (const [handle, list] of Object.entries(snapshot.mailbox ?? {})) {
                if (!Array.isArray(list))
                    continue;
                const rows = list.filter((m) => m !== null && typeof m === 'object').map(sanitizeMail);
                const seqs = rows.map(m => m.seq);
                const sound = seqs.every(isSeq) && new Set(seqs).size === seqs.length &&
                    seqs.every((n, i) => i === 0 || n < seqs[i - 1]) && (this.nextSeq.get(handle) ?? 0) > Math.max(0, ...seqs);
                if (sound) {
                    this.mailbox.set(handle, rows);
                    continue;
                }
                // A pre-gh#113 snapshot (no seq), or one whose seqs are not unique
                // positive integers in newest-first order: number the whole handle
                // afresh, oldest first, under a new epoch.
                renumbered = true;
                const numbered = [...rows].reverse().map((m, i) => ({ ...m, seq: i + 1 })).reverse();
                this.mailbox.set(handle, numbered);
                this.nextSeq.set(handle, numbered.length + 1);
            }
            if (renumbered)
                keepEpoch = false;
            if (keepEpoch)
                this.epoch = snapshot.epoch;
            this.sweep();
            // Pin the epoch (and any renumbering) on disk now, so it does not change on every start.
            if (!keepEpoch)
                this.persist();
        }
        catch {
            // corrupt file: start empty (re-publish heals)
        }
    }
}
