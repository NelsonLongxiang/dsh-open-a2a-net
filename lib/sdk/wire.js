/**
 * `@nelsonlongxiang/dsh-open-a2a-net/sdk/wire` — the credential-free wire SDK for an A2A requester (the workbench
 * market first, docs/design/superagent-root-team.md §R9): the request and receipt formats a requester sends and reads,
 * with no network, no fs and no host credentials. Everything here is the same implementation the host itself uses
 * (src/dispatch.ts, src/receipt.ts) plus small pure helpers over the documented task-id forms; the owner-side parts
 * never live in this export.
 * @module @nelsonlongxiang/dsh-open-a2a-net/sdk/wire
 */
import { ID_MAX, DISPATCH_PREFIX } from "../dispatch.js";
import { parseDisplayLabel } from "../display-label.js";
// The dispatch line, receipts: one implementation, two import paths.
export { parseDispatch, DISPATCH_PREFIX, ID_MAX } from "../dispatch.js";
export { parseReceipt, formatReceipt, taskIdRefusal, holdsRow, receiptTaskId, RECEIPT_PATTERN, RECEIPT_OUTCOMES, RECEIPT_DISPOSITIONS, PROGRESS_STATES, TICKET_STATES, SEAT_ROLES, SEAT_ID_PATTERN, RECEIPT_FIELD_LIMITS } from "../receipt.js";
/**
 * Build a request whose first line is the dispatch line: `[A2A dispatch] {json}` then the request's text. Refuses an
 * empty line (neither `for` nor `rework`), a `for` over `ID_MAX` characters, or a `rework.of` over it — the same
 * bounds `parseDispatch` reads — by returning undefined: a refused line is plain text, not an error.
 */
export function formatDispatch(line, text) {
    const named = typeof line.for === 'string' && line.for.trim() !== '' && line.for.trim().length <= ID_MAX ? line.for.trim() : undefined;
    const of = typeof line.rework?.of === 'string' && line.rework.of.trim() !== '' && line.rework.of.trim().length <= ID_MAX ? line.rework.of.trim() : undefined;
    if (named === undefined && of === undefined)
        return undefined;
    const head = { ...(named !== undefined ? { for: named } : {}), ...(of !== undefined ? { rework: { of } } : {}) };
    const body = text.replace(/\r\n/g, '\n').replace(/^\n+/, '');
    return `${DISPATCH_PREFIX}${JSON.stringify(head)}\n${body}`;
}
const rosterCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const ROSTER_HEAD = /^\[A2A roster\] ([0-9a-f]{8}) (\S+)$/;
/**
 * Parse a roster the host sent: `[A2A roster] <fp8> <at>` then one JSON line with `{host, at, seats}`. Returns undefined
 * for any other text, a body that is not that JSON, or a body whose `host` does not start with the head's fp8 — the
 * head and the body must name the same host, or the line is not trusted.
 */
export function parseRoster(text) {
    const newline = text.indexOf('\n');
    if (!text.startsWith('[A2A roster] ') || newline === -1)
        return undefined;
    const head = ROSTER_HEAD.exec(text.slice(0, newline));
    if (head === null)
        return undefined;
    let raw;
    try {
        raw = JSON.parse(text.slice(newline + 1));
    }
    catch {
        return undefined;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        return undefined;
    const value = raw;
    const fp8 = head[1] ?? '';
    const host = typeof value.host === 'string' ? value.host : undefined;
    const at = typeof value.at === 'string' ? value.at : undefined;
    if (host === undefined || at === undefined || !Array.isArray(value.seats))
        return undefined;
    if (!host.startsWith(fp8))
        return undefined;
    const seats = [];
    for (const seat of value.seats) {
        if (typeof seat !== 'object' || seat === null)
            return undefined;
        const row = seat;
        if (typeof row.seat !== 'string' || typeof row.online !== 'boolean' || typeof row.active !== 'number' || typeof row.queued !== 'number')
            return undefined;
        if (row.role !== 'router' && row.role !== 'member' && row.role !== 'observer')
            return undefined;
        const seatId = typeof row.seatId === 'string' && SEAT_ID_PATTERN.test(row.seatId) ? row.seatId : undefined;
        const name = typeof row.name === 'string' && row.name !== '' ? row.name : undefined;
        const team = typeof row.team === 'string' && row.team !== '' ? row.team : undefined;
        const teamLabel = parseDisplayLabel(row.teamLabel);
        const blocked = rosterCount(row.blocked), waiting = rosterCount(row.waiting);
        const lastActiveAt = typeof row.lastActiveAt === 'string' ? row.lastActiveAt : undefined;
        seats.push({
            seat: row.seat,
            ...(seatId !== undefined ? { seatId } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(team !== undefined ? { team } : {}),
            ...(teamLabel !== undefined ? { teamLabel } : {}),
            role: row.role,
            online: row.online, active: row.active, queued: row.queued,
            ...(blocked !== undefined ? { blocked } : {}),
            ...(waiting !== undefined ? { waiting } : {}),
            ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
        });
    }
    return { host, at, seats };
}
import { SEAT_ID_PATTERN } from "../receipt.js";
/**
 * Classify a task id by its documented form. Real task ids contain `-` themselves (`direct-…`, `wbe-….d26.a1`), so this
 * reads the prefix and the LAST segment, never a plain split: `ack-<task>`, `receipt-<task>`, `progress-<task>-<n>`
 * (last segment all digits), `attention-<task>-<qid>` (last segment, an alphanumeric question id), `roster-<fp8>-<ms>`.
 */
export function taskKind(taskId) {
    for (const prefix of ['ack', 'receipt', 'progress', 'attention', 'roster']) {
        if (taskId.startsWith(prefix + '-')) {
            const rest = taskId.slice(prefix.length + 1);
            const cut = rest.lastIndexOf('-');
            const head = cut === -1 ? rest : rest.slice(0, cut);
            const last = cut === -1 ? undefined : rest.slice(cut + 1);
            if (prefix === 'ack' || prefix === 'receipt')
                return rest !== '' ? { kind: prefix, task: rest } : { kind: 'other' };
            if (prefix === 'progress')
                return last !== undefined && /^\d+$/.test(last) && head !== '' ? { kind: 'progress', task: head, n: Number(last) } : { kind: 'other' };
            if (prefix === 'attention')
                return last !== undefined && /^[A-Za-z0-9]+$/.test(last) && head !== '' ? { kind: 'attention', task: head, questionId: last } : { kind: 'other' };
            return last !== undefined && /^[0-9a-f]{8}$/.test(head) && /^\d+$/.test(last) ? { kind: 'roster', host: head } : { kind: 'other' };
        }
    }
    return { kind: 'other' };
}
/**
 * Whether a task id's receipt holds the caller's row open instead of settling it: the ack, attention (a question) and
 * progress forms hold (task-ledger-rows: an `acknowledged` receipt, or an `attention` one carrying a question, marks the
 * row and restarts its clock); `receipt-<task>` settles. Roster ids are not the caller's task at all. For an envelope in
 * hand, the receipt module's own `holdsRow(envelope)` answers the same question from the envelope.
 */
export function taskHoldsRow(taskId) {
    const kind = taskKind(taskId);
    return kind.kind === 'ack' || kind.kind === 'attention' || kind.kind === 'progress';
}
/** The capabilities a host or a team may declare on its card; the wire side only reads them (superagent-root-team.md §R9). */
export const CAPABILITIES = {
    progressReceipts: 'progressReceipts',
    teamRoster: 'teamRoster',
    directedSeats: 'directedSeats',
    reworkReturns: 'reworkReturns',
};
/** Whether a pinned card declares a capability: true only when the card's `capabilities[name]` is exactly true — a string "true" is not a declaration. */
export function declares(card, name) {
    if (typeof card !== 'object' || card === null)
        return false;
    const capabilities = card.capabilities;
    if (typeof capabilities !== 'object' || capabilities === null)
        return false;
    return capabilities[name] === true;
}
