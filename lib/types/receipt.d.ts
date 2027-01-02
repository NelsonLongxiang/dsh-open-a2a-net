/**
 * Receipt text codec — single home for the correlation pattern and the v2
 * structured envelope (receipt-envelope-v2.md). The header line
 * `[A2A receipt] task <id> …` stays byte-identical to the network's original
 * contract; the machine payload rides EXACTLY ONE following line that must be
 * a complete JSON object containing at least one known key. Everything after
 * it is human continuation and every consumer ignores unknown keys.
 *
 * Discriminator over a bare `{`: an object qualifies as an envelope only when
 * one of the known keys is present, so legacy prose summaries that happen to
 * open with a brace can never be mistaken for machine payloads.
 * @module @nelsonlongxiang/dsh-open-a2a-net/receipt
 */
/**
 * Refusal text for an unusable task id, or undefined when the id is fine.
 * Both delivery paths (wire face, local candidate) refuse at intake.
 */
export declare function taskIdRefusal(taskId: string): string | undefined;
/** The network's fixed, case-sensitive correlation template. */
export declare const RECEIPT_PATTERN: RegExp;
/**
 * Controlled outcome vocabulary — how the work ended. One of the envelope's two
 * branchable fields; {@link RECEIPT_DISPOSITIONS} is the other.
 */
export declare const RECEIPT_OUTCOMES: readonly ["completed", "failed", "abandoned", "expired", "rejected", "sync_completed", "unknown"];
export type ReceiptOutcomeV2 = (typeof RECEIPT_OUTCOMES)[number];
/**
 * superagent p1-receipt-cmd (S14): what the receipt hands back — the work's
 * result, or a question that needs the caller's attention. A closed set; any
 * other value is dropped. An attention receipt settles the task like any
 * receipt but is not a completion (it carries no outcome); the answer comes
 * back as a new task in the same context.
 *
 * `acknowledged` (superagent v4, requester acknowledgement): the target took the task up and will answer later — the
 * caller's row stays owed (the result receipt settles it) but no longer counts against the queue cap or expires at the
 * 24-hour TTL. It rides the receipt form so every hop treats it as settlement traffic (no debt of its own, never refused
 * by a queue). A host that predates it drops the unknown value and settles the row on it; the result then arrives as a
 * late receipt that updates the settled row's summary and outcome.
 */
export declare const RECEIPT_DISPOSITIONS: readonly ["result", "attention", "acknowledged", "progress"];
export type ReceiptDisposition = (typeof RECEIPT_DISPOSITIONS)[number];
/** Envelope fields this codec extracts; anything else rides through ignored (append-only). */
export interface ReceiptEnvelopeV2Fields {
    outcome?: ReceiptOutcomeV2;
    idempotencyKey?: string;
    sessionKey?: string;
    elapsedMs?: number;
    /**
     * #114 S5: the session a host-synthesized receipt speaks for (the host is
     * only its courier). Additive: parsers that predate it ignore it.
     */
    onBehalfOf?: string;
    /** #114 S5: 16-hex ref of the inbound authorization record (task-auth.ts authorizationRef); audit only. */
    authRef?: string;
    /** p1-receipt-cmd: result or attention (S14). Additive: parsers that predate it ignore it. */
    disposition?: ReceiptDisposition;
    /** market N1c: the seat that took the work up (docs/design/receipt-envelope-fields.md). Additive. */
    by?: ReceiptBy;
    /** market N1c: what the work produced, as ids in the requester's system (a table, a file, an SOP run). Additive. */
    artifacts?: ReceiptArtifact[];
    /**
     * market N1d/N2c: the structured question of an `attention` receipt. An attention receipt that carries one is an open
     * question, not an ending: it marks the caller's row (owed until the result) and rides its own task id
     * `attention-<task>-<question id>`, so the task's result receipt still follows. Additive.
     */
    question?: ReceiptQuestion;
    /**
     * market N2a (superagent-market-progress-roster P1): a `progress` receipt's step — marks the caller's row like an
     * acknowledgement, rides `progress-<task>-<n>`. Additive.
     */
    progress?: ReceiptProgress;
    /** market N2b: the tickets the request became or was fanned into, with who holds each and its state. Additive. */
    tickets?: ReceiptTicket[];
}
/** Where a request stands between its acknowledgement and its result. */
export declare const PROGRESS_STATES: readonly ["queued", "working", "waiting", "blocked"];
export type ProgressState = (typeof PROGRESS_STATES)[number];
/** One progress step: its number (1, 2, …), the state, a one-line summary, when, and for `queued` how many are ahead. */
export interface ReceiptProgress {
    n: number;
    state: ProgressState;
    summary?: string;
    at: string;
    ahead?: number;
}
export declare const TICKET_STATES: readonly ["queued", "working", "waiting", "blocked", "ended"];
/** One ticket a request became: its id and title, the seat holding it, its state and, once ended, its outcome. */
export interface ReceiptTicket {
    id: string;
    title?: string;
    seat?: string;
    state: (typeof TICKET_STATES)[number];
    outcome?: string;
}
/** Bounds on the added fields: what a parser keeps, and what a sender may claim. */
export declare const RECEIPT_FIELD_LIMITS: {
    readonly text: 2000;
    readonly short: 200;
    readonly artifacts: 16;
    readonly options: 6;
    readonly questionId: 24;
    readonly tickets: 16;
};
/** The roles a seat can have in its team: the router decides and hands out, a member or an observer does the work. */
export declare const SEAT_ROLES: readonly ["router", "member", "observer"];
/**
 * Who took the work up: a seat id (a session id or a qualified member ref), its display name, the team it serves, and its
 * role — `router` until a member holds the work (an acknowledgement, a queued step), then the member.
 */
export interface ReceiptBy {
    seat: string;
    seatId?: string;
    name?: string;
    team?: string;
    role?: (typeof SEAT_ROLES)[number];
}
/** A seat's stable id (superagent's `seat-<8 hex>`, the roster's `seatId`): it outlives the session behind the seat. */
export declare const SEAT_ID_PATTERN: RegExp;
/** One product of the work, named by the system that keeps it (`kind` such as table, file, sop-run), with a title for people (display only). */
export interface ReceiptArtifact {
    kind: string;
    id: string;
    title?: string;
}
/** A question for the caller: its id, its text, the answers offered and the one taken when nobody answers. */
export interface ReceiptQuestion {
    id: string;
    text: string;
    options?: string[];
    default?: string;
}
/** A question id: what may follow `attention-<task>-` in a task id. */
export declare const QUESTION_ID_PATTERN: RegExp;
/** Whether a receipt marks the caller's row instead of settling it: an acknowledgement, or an attention carrying a question. */
export declare function holdsRow(envelope: ReceiptEnvelopeV2Fields | undefined): boolean;
/** The `by` field, or undefined when it is not a well-formed one. */
export declare function parseBy(value: unknown): ReceiptBy | undefined;
/** The `artifacts` field, or undefined when it holds no well-formed item; malformed items are dropped. */
export declare function parseArtifacts(value: unknown): ReceiptArtifact[] | undefined;
/** The `progress` field, or undefined when it is not a well-formed one. */
export declare function parseProgress(value: unknown): ReceiptProgress | undefined;
/** The `tickets` field, or undefined when it holds no well-formed item; malformed items are dropped. */
export declare function parseTickets(value: unknown): ReceiptTicket[] | undefined;
/** The `question` field, or undefined when it is not a well-formed one (an id the task-id grammar takes, and a text). */
export declare function parseQuestion(value: unknown): ReceiptQuestion | undefined;
export interface ParsedReceipt {
    /** Correlation key from the immutable header. */
    taskId: string;
    /**
     * Raw post-id text. When a machine line was recognized this is ONLY the
     * human summary line (continuation prose excluded); without one it is the
     * legacy multi-line remainder, byte-for-byte.
     */
    summary: string;
    /** Present when the second line carried a recognized envelope. */
    envelope?: ReceiptEnvelopeV2Fields;
}
/**
 * Parse one inbound message against the receipt contract.
 * @returns `null` when the message is not a receipt at all; otherwise the
 * correlation key with its summary and, when present, the v2 envelope.
 */
export declare function parseReceipt(message: string): ParsedReceipt | null;
/**
 * Compose a receipt text: the immutable header (+ human summary) followed,
 * when any envelope field is supplied, by exactly one complete JSON line.
 * @param taskId - correlation key echoed in the header.
 * @param summary - human-readable outcome tail on the header line.
 * @param fields - structured projection; omit entirely for a pure v1 receipt.
 */
export declare function formatReceipt(taskId: string, summary: string, fields?: ReceiptEnvelopeV2Fields): string;
/**
 * market N1c/N1d: the receipt switches that add fields (`a2a-net receipt` and the host's team face read the same ones):
 * `--by SEAT [--by-name NAME] [--by-team TEAM]`, `--artifacts KIND:ID[,KIND:ID…]`, and with `--attention`
 * `--question-id ID [--options A|B|…] [--default X]` (the receipt's one line is the question's text). Returns the fields,
 * or the usage error that sends nothing. cli/a2a.mjs keeps a copy of these rules (it runs without the plugin's sources).
 */
export declare function receiptExtras(flag: (name: string) => string | undefined, attention: boolean, text: string, now?: () => string): {
    fields: Pick<ReceiptEnvelopeV2Fields, 'by' | 'artifacts' | 'question' | 'progress' | 'tickets'>;
} | {
    error: string;
};
/** The task id a receipt rides: `ack-<task>`, `attention-<task>-<question id>` for a question, else `receipt-<task>`. */
export declare function receiptTaskId(task: string, disposition: ReceiptDisposition, question?: ReceiptQuestion, progress?: ReceiptProgress): string;
