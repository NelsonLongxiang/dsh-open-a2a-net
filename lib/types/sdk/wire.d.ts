export { parseDispatch, DISPATCH_PREFIX, ID_MAX } from '../dispatch.ts';
export type { DispatchLine } from '../dispatch.ts';
export { parseReceipt, formatReceipt, taskIdRefusal, holdsRow, receiptTaskId, RECEIPT_PATTERN, RECEIPT_OUTCOMES, RECEIPT_DISPOSITIONS, PROGRESS_STATES, TICKET_STATES, SEAT_ROLES, SEAT_ID_PATTERN, RECEIPT_FIELD_LIMITS } from '../receipt.ts';
export type { ParsedReceipt, ReceiptEnvelopeV2Fields, ReceiptOutcomeV2, ReceiptDisposition, ProgressState, ReceiptProgress, ReceiptTicket, ReceiptBy, ReceiptArtifact, ReceiptQuestion } from '../receipt.ts';
/**
 * Build a request whose first line is the dispatch line: `[A2A dispatch] {json}` then the request's text. Refuses an
 * empty line (neither `for` nor `rework`), a `for` over `ID_MAX` characters, or a `rework.of` over it — the same
 * bounds `parseDispatch` reads — by returning undefined: a refused line is plain text, not an error.
 */
export declare function formatDispatch(line: {
    for?: string;
    rework?: {
        of: string;
    };
}, text: string): string | undefined;
/** A seat on a roster line, as the requester reads it (the same shape the host sends, superagent-market-progress-roster.md P3). */
export interface RosterSeat {
    readonly seat: string;
    readonly seatId?: string;
    readonly name?: string;
    readonly team?: string;
    readonly teamLabel?: string;
    readonly role: 'router' | 'member' | 'observer';
    readonly online: boolean;
    readonly active: number;
    readonly queued: number;
    readonly blocked?: number;
    readonly waiting?: number;
    readonly lastActiveAt?: string;
}
/** A parsed `[A2A roster]` line: the head's host fp8, and the JSON body's host, at and seats. */
export interface ParsedRoster {
    readonly host: string;
    readonly at: string;
    readonly seats: readonly RosterSeat[];
}
/**
 * Parse a roster the host sent: `[A2A roster] <fp8> <at>` then one JSON line with `{host, at, seats}`. Returns undefined
 * for any other text, a body that is not that JSON, or a body whose `host` does not start with the head's fp8 — the
 * head and the body must name the same host, or the line is not trusted.
 */
export declare function parseRoster(text: string): ParsedRoster | undefined;
/** The task-id forms a receipt or report rides (receipt-envelope-fields.md, superagent-market-progress-roster.md). */
export type TaskKind = {
    kind: 'ack';
    task: string;
} | {
    kind: 'progress';
    task: string;
    n: number;
} | {
    kind: 'attention';
    task: string;
    questionId: string;
} | {
    kind: 'receipt';
    task: string;
} | {
    kind: 'roster';
    host: string;
} | {
    kind: 'other';
};
/**
 * Classify a task id by its documented form. Real task ids contain `-` themselves (`direct-…`, `wbe-….d26.a1`), so this
 * reads the prefix and the LAST segment, never a plain split: `ack-<task>`, `receipt-<task>`, `progress-<task>-<n>`
 * (last segment all digits), `attention-<task>-<qid>` (last segment, an alphanumeric question id), `roster-<fp8>-<ms>`.
 */
export declare function taskKind(taskId: string): TaskKind;
/**
 * Whether a task id's receipt holds the caller's row open instead of settling it: the ack, attention (a question) and
 * progress forms hold (task-ledger-rows: an `acknowledged` receipt, or an `attention` one carrying a question, marks the
 * row and restarts its clock); `receipt-<task>` settles. Roster ids are not the caller's task at all. For an envelope in
 * hand, the receipt module's own `holdsRow(envelope)` answers the same question from the envelope.
 */
export declare function taskHoldsRow(taskId: string): boolean;
/** The capabilities a host or a team may declare on its card; the wire side only reads them (superagent-root-team.md §R9). */
export declare const CAPABILITIES: {
    readonly progressReceipts: "progressReceipts";
    readonly teamRoster: "teamRoster";
    readonly directedSeats: "directedSeats";
    readonly reworkReturns: "reworkReturns";
};
export type Capability = (typeof CAPABILITIES)[keyof typeof CAPABILITIES];
/** Whether a pinned card declares a capability: true only when the card's `capabilities[name]` is exactly true — a string "true" is not a declaration. */
export declare function declares(card: unknown, name: string): boolean;
