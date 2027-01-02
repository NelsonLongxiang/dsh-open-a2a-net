/** Stateless ledger row types, classifiers and restore projections; moved verbatim for #258. */
import { parseAuthorization } from "./task-auth.js";
import { parseDelegations } from "./task-delegation.js";
import { GRANT_ID, PAIR_ID } from "./relay-grants.js";
/**
 * Caller-ended summaries (abandon / cancel) share one isolation law: late
 * receipts never rewrite the verdict — they only stamp lateReceiptAt, and
 * the projected outcome collapses to 'abandoned'.
 */
export const CALLER_ENDED_PREFIX = /^caller-(abandoned|cancelled)/;
/** Hard cap on the owed book (pending + dead-lettered rows, most recent first). */
export const TASK_CAP = 64;
/** Hard cap on the settled archive (most recent kept). */
export const ARCHIVE_CAP = 64;
/** Longest receipt summary kept on a record (multi-line outcomes collapse). */
export const SUMMARY_CAP = 200;
/**
 * #881 v2 B2: whether a row already archived by a receipt was settled by this same receipt (a replay after a stop between
 * settling and recording it): the same settler and the same summary line. Any other receipt finds the task settled by
 * someone else, which endorses nothing. Without a recorded settler (settlement auth off) it cannot be bound: false.
 */
export function archivedBySameReceipt(row, caller, summary) {
    // An off-chain settlement (settled only because settlement auth observes) is never a positive verdict, replayed or not.
    return row.endedBy === 'receipt' && row.settledBy !== undefined && row.settledBy.chain_role !== 'off-chain' && row.settledBy.caller === caller && (row.summary ?? '') === summary.trim().slice(0, SUMMARY_CAP);
}
/**
 * Longest dispatch brief kept per row. A ledger row without its payload is
 * unreadable to supervision — "direct-8f3a1c2b → dsh/ec4ce7f8, 3h old" says
 * nothing about whether to nudge, abandon, or read the receipt. The brief is
 * the first non-empty line of the message, capped; the full body never enters
 * the ledger (it can be arbitrarily large and may quote another session's log).
 */
export const BRIEF_CAP = 120;
/** Reduce a dispatch body to one readable line: first non-empty line, collapsed, capped. */
export function briefOf(message) {
    if (message === undefined)
        return undefined;
    for (const raw of message.split('\n')) {
        const line = raw.trim().replace(/\s+/g, ' ');
        if (line !== '')
            return line.length <= BRIEF_CAP ? line : `${line.slice(0, BRIEF_CAP - 1)}…`;
    }
    return undefined;
}
/**
 * Age at which an unsettled task auto-dead-letters. A dead row exits the
 * owed view, disarms its async-nudge retry (a cold session cannot consume a
 * re-steer anyway), and still accepts a late receipt from a revived target.
 * Injectable per instance so tests can use short windows; sweeping stays
 * lazy — every read/write entry point sweeps first.
 */
export const TASK_STALE_TTL_MS = 24 * 60 * 60_000;
/** How long a row its target acknowledged stays owed past its acknowledgement before it dead-letters (7 days). */
export const TASK_ACKNOWLEDGED_TTL_MS = 7 * 24 * 60 * 60_000;
/** How long a dead-lettered row stays in the owed book, where people and sessions see it, before it goes to the archive (7 days). */
export const TASK_DEAD_KEEP_MS = 7 * 24 * 60 * 60_000;
export const ARCHIVE_ENDS = ['receipt', 'echo', 'abandoned', 'cancelled', 'evicted'];
/** Summary marker {@link TaskLedger.resolveEcho} writes on echo-settled rows. */
export const ECHO_SUMMARY = '(settled by content echo)';
const SENDER_KINDS = ['session', 'host', 'bridge', 'cli'];
/** Longest sender id kept; anything longer is malformed, not truncated. */
export const SENDER_ID_CAP = 256;
/**
 * Restore-side allowlist for one persisted sender: a well-formed value comes
 * back as a fresh object holding only kind, id and (when present) face; anything else is dropped whole (the row
 * itself survives — a bad sender never costs the debt record).
 * @param raw - the persisted value.
 * @returns the sender, or undefined when absent or malformed.
 */
export function parseSender(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const { kind, id, face } = raw;
    if (typeof kind !== 'string' || !SENDER_KINDS.includes(kind))
        return undefined;
    if (typeof id !== 'string' || id === '' || id.length > SENDER_ID_CAP)
        return undefined;
    if (face !== undefined && (typeof face !== 'string' || face === '' || face.length > SENDER_ID_CAP))
        return undefined;
    // `face` belongs to hosts and sessions; on any other kind it is dropped, the sender kept.
    return { kind: kind, id, ...(face !== undefined && (kind === 'host' || kind === 'session') ? { face } : {}) };
}
/**
 * Spread helper for restore: `{ sender }` when the persisted value parses and
 * the row is not inbound (an inbound row's originator is its caller, never a
 * sender this host recorded), else nothing.
 */
export function withSender(raw, direction) {
    if (direction === 'inbound')
        return {};
    const sender = parseSender(raw);
    return sender === undefined ? {} : { sender };
}
/**
 * #114 S2: `{ auth }` when a persisted INBOUND row carries a record that
 * parses whole (parseAuthorization) and belongs to THIS row — its target is
 * the row's team and its receipt target the row's peer — else nothing: the
 * row survives as a pre-S2 row, never with a partially adopted or borrowed
 * record.
 */
export function withAuth(raw, entry, now) {
    if (entry.direction !== 'inbound' && entry.direction !== 'outbound')
        return {};
    const auth = parseAuthorization(raw, now);
    if (auth === undefined || auth.target !== entry.team)
        return {};
    if (entry.direction === 'inbound')
        return auth.ingress === 'wire' && `local:${auth.receipt_target}` === entry.peer ? { auth } : {};
    // Forwarded births retain the verified local CLI wire admission for audit, never borrowed remote authority.
    if (entry.forwarded === true && typeof entry.peer === 'string' && !entry.peer.startsWith('local')) {
        const sender = parseSender(entry.sender);
        return auth.ingress === 'wire' && auth.proof === 'cli-identity' && sender?.kind === 'cli' && sender.id === auth.caller && auth.receipt_target === auth.caller ? { auth } : {};
    }
    return auth.ingress === 'local' && entry.peer === 'local' ? { auth } : {};
}
/** Routing and answer facts copied unchanged between a row and its archive entry. */
export function routingOf(row) {
    return {
        ...(row.receiptFollows === true ? { receiptFollows: true } : {}),
        ...(row.acknowledgedAt !== undefined ? { acknowledgedAt: row.acknowledgedAt } : {}),
        ...(row.receiverMembers !== undefined ? { receiverMembers: [...row.receiverMembers] } : {}),
        ...(row.answeredAt !== undefined ? { answeredAt: row.answeredAt } : {}),
        ...(row.forwarded === true ? { forwarded: true } : {}),
        ...(row.peerKey !== undefined ? { peerKey: row.peerKey } : {}),
        ...(row.peerHost !== undefined ? { peerHost: row.peerHost } : {}),
        ...(row.relayGrantId !== undefined ? { relayGrantId: row.relayGrantId, ...(row.targetPairId !== undefined ? { targetPairId: row.targetPairId } : {}) } : {}),
        ...(row.deliveredTo !== undefined ? { deliveredTo: row.deliveredTo } : {}),
        ...(row.delegations !== undefined && row.delegations.length > 0 ? { delegations: row.delegations.map(d => ({ ...d })) } : {}),
    };
}
/** The facts of one outbound birth that fit the row (see {@link withRouting} for the same shape on restore). */
export function birthFacts(peer, birth, team = '', sender, now = Date.now(), warn = console.warn) {
    if (birth === undefined)
        return {};
    const fact = (v) => v !== undefined && v !== '' && v.length <= ROUTING_FACT_CAP;
    const remote = peer !== 'local' && !peer.startsWith('local:');
    const receiverMembers = remote && birth.forwarded === true && fact(birth.peerKey) ? parseReceiverMembers(birth.receiverMembers, warn) : undefined;
    return {
        ...withAuth(birth.auth, { direction: 'outbound', team, peer, sender, forwarded: birth.forwarded }, now),
        ...(typeof birth.consumed === 'boolean' ? { consumed: birth.consumed } : {}),
        ...(peer === 'local' && fact(birth.receiverSessionId) ? { receiverSessionId: birth.receiverSessionId } : {}),
        ...(receiverMembers !== undefined ? { receiverMembers } : {}),
        ...(remote && birth.forwarded === true ? { forwarded: true } : {}),
        ...(remote && fact(birth.peerKey) ? { peerKey: birth.peerKey } : {}),
        ...(remote && fact(birth.peerHost) ? { peerHost: birth.peerHost } : {}),
        ...(remote ? relayPair(birth.relayGrantId, birth.targetPairId) : {}),
        ...(fact(birth.deliveredTo) ? { deliveredTo: birth.deliveredTo } : {}),
        ...(remote && birth.forwarded === true && birth.receiptFollows === true && fact(birth.deliveredTo) ? { receiptFollows: true } : {}),
    };
}
/** Bound on a persisted routing fact; anything longer (or empty, or not a string) is dropped on restore. */
export const ROUTING_FACT_CAP = 256;
/**
 * #1477 3b-3a: the relay grant and the receiver's pairing of a task sent through a relay, as a row keeps them: both
 * well-formed, or neither.
 * @param grant the grant id
 * @param pair the receiver's pairing id in this host's pairing book
 */
export function relayPair(grant, pair) {
    return typeof grant === 'string' && GRANT_ID.test(grant) && typeof pair === 'string' && PAIR_ID.test(pair) ? { relayGrantId: grant, targetPairId: pair } : {};
}
/**
 * #1477 3b-3b-ii-d: the grant an inbound task came through, as its row keeps it: well-formed, or not at all.
 * @param grant the grant id
 */
export function relayGrantOf(grant) {
    return typeof grant === 'string' && GRANT_ID.test(grant) ? { relayGrantId: grant } : {};
}
export function parseReceiverMembers(value, warn = console.warn) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value)) {
        warn('a2a: receiverMembers is not an array; ignored');
        return undefined;
    }
    const members = new Set();
    if (value.length > 256)
        warn('a2a: receiverMembers exceeds 256 entries; tail ignored');
    for (const [index, member] of value.slice(0, 256).entries()) {
        if (typeof member !== 'string' || !new RegExp('^[a-z0-9-]+/[0-9a-f]{8}(?:[0-9a-f]{8})?$', 'i').test(member)) {
            warn('a2a: invalid receiverMembers entry at index ' + index + '; ignored');
            continue;
        }
        members.add(member);
    }
    return members.size === 0 ? undefined : Object.freeze([...members]);
}
/**
 * #139: restore-side allowlist for the routing facts. Each is kept only in
 * its shape — a non-empty string within the cap — and the peer facts only on
 * a remote outbound row; anything else is dropped (the row survives as one
 * born before the fields, judged by current membership and origin).
 */
export function withRouting(entry, warn = console.warn) {
    const fact = (v) => typeof v === 'string' && v !== '' && v.length <= ROUTING_FACT_CAP;
    const remoteOutbound = entry.direction === 'outbound' && typeof entry.peer === 'string' && entry.peer !== 'local' && !entry.peer.startsWith('local:');
    const receiverMembers = remoteOutbound && entry.forwarded === true && fact(entry.peerKey) ? parseReceiverMembers(entry.receiverMembers, warn) : undefined;
    const deliveredTo = fact(entry.deliveredTo) ? entry.deliveredTo : undefined;
    const team = typeof entry.team === 'string' ? entry.team : '';
    const delegations = parseDelegations(entry.delegations, deliveredTo, team, warn);
    return {
        ...(typeof entry.answeredAt === 'number' && Number.isFinite(entry.answeredAt) && entry.answeredAt >= 0 ? { answeredAt: entry.answeredAt } : {}),
        ...(typeof entry.acknowledgedAt === 'number' && Number.isFinite(entry.acknowledgedAt) && entry.acknowledgedAt >= 0 ? { acknowledgedAt: entry.acknowledgedAt } : {}),
        ...(entry.receiptDelivery === 'receipt-undelivered' ? { receiptDelivery: 'receipt-undelivered' } : {}),
        ...(receiverMembers !== undefined ? { receiverMembers } : {}),
        ...(remoteOutbound && entry.forwarded === true ? { forwarded: true } : {}),
        ...(remoteOutbound && fact(entry.peerKey) ? { peerKey: entry.peerKey } : {}),
        ...(remoteOutbound && fact(entry.peerHost) ? { peerHost: entry.peerHost } : {}),
        ...(remoteOutbound ? relayPair(entry.relayGrantId, entry.targetPairId) : entry.direction === 'inbound' ? relayGrantOf(entry.relayGrantId) : {}),
        ...(deliveredTo !== undefined ? { deliveredTo } : {}),
        ...(delegations !== undefined ? { delegations } : {}),
        ...(remoteOutbound && entry.forwarded === true && entry.receiptFollows === true && deliveredTo !== undefined ? { receiptFollows: true } : {}),
    };
}
export const WITHDRAWAL_RESULTS = ['removed', 'claimed-steered', 'withdraw-failed-steered', 'no-agent'];
export function isWithdrawalResult(value) { return typeof value === 'string' && WITHDRAWAL_RESULTS.includes(value); }
/**
 * How one archived row ended (gh#31). The recorded field wins; legacy rows
 * fall back to the summary markers this ledger writes itself. The fallback
 * reads a receipt-settled row's summary, which is the peer's text, so it is
 * only as exact as the legacy data allows.
 * @param row - the archived record.
 * @returns the archive path that ended it.
 */
export function archivedEndedBy(row) {
    if (row.endedBy !== undefined)
        return row.endedBy;
    const summary = row.summary ?? '';
    if (summary.startsWith('caller-cancelled'))
        return 'cancelled';
    if (summary.startsWith('caller-abandoned'))
        return 'abandoned';
    if (summary === ECHO_SUMMARY)
        return 'echo';
    return 'receipt';
}
/** Bound on ids and callers kept in settlement records; longer values are cut on write and refused on restore. */
export const SETTLEMENT_ID_CAP = 256;
/** Bound of the refusal ring (design §4.4). */
export const SETTLEMENT_REFUSAL_CAP = 64;
const SETTLEMENT_REASONS = ['settler-off-chain', 'settler-unverified', 'on-behalf-mismatch', 'echo-off-chain'];
const CHAIN_ROLES = ['target', 'target-member', 'delegated-member', 'host-face', 'compat', 'legacy', 'off-chain'];
const PROOF_VALUES = ['origin-claim', 'claim-mismatch', 'legacy-window', 'unbound', 'cli-identity', 'in-process', 'none'];
/** Restore-side allowlist for settledBy: whole or nothing. */
export function withSettledBy(raw) {
    if (raw === null || typeof raw !== 'object')
        return {};
    const r = raw;
    if (typeof r.caller !== 'string' || r.caller.length > SETTLEMENT_ID_CAP || typeof r.chain_role !== 'string' || !CHAIN_ROLES.includes(r.chain_role))
        return {};
    return { settledBy: { caller: r.caller, chain_role: r.chain_role } };
}
/** Restore-side allowlist for one refusal record: whole or nothing. */
export function parseRefusal(raw) {
    if (raw === null || typeof raw !== 'object')
        return undefined;
    const r = raw;
    const st = r.settler;
    if (typeof r.taskId !== 'string' || r.taskId === '' || r.taskId.length > SETTLEMENT_ID_CAP || typeof r.at !== 'number' || !Number.isFinite(r.at))
        return undefined;
    if (typeof r.reason !== 'string' || !SETTLEMENT_REASONS.includes(r.reason) || typeof r.head !== 'string' || typeof r.enforced !== 'boolean')
        return undefined;
    if (st === null || typeof st !== 'object' || typeof st.caller !== 'string' || st.caller.length > SETTLEMENT_ID_CAP || typeof st.proof !== 'string' || !PROOF_VALUES.includes(st.proof) || (st.ingress !== 'wire' && st.ingress !== 'local'))
        return undefined;
    const count = r.count === undefined ? 1 : r.count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1)
        return undefined;
    return { taskId: r.taskId, at: r.at, settler: { caller: st.caller, proof: st.proof, ingress: st.ingress }, reason: r.reason, head: r.head.slice(0, SUMMARY_CAP), enforced: r.enforced, count };
}
