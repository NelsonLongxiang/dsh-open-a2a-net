export declare const RESULT_BODY_MAX_BYTES: number;
export declare const RESULT_BODY_TTL_MS: number;
export declare const RESULT_INDEX_TTL_MS: number;
export declare const RESULT_BODY_CAP: {
    readonly count: 256;
    readonly bytes: number;
};
export declare const RESULT_INDEX_CAP: {
    readonly count: 1024;
    readonly bytes: number;
};
export declare const RESULT_INDEX_ROW_MAX = 1024;
export type OutboundResultStatus = 'ready' | 'truncated' | 'pending' | 'terminal_no_body' | 'expired' | 'unavailable';
export type SourceCompleteness = 'complete' | 'source-truncated' | 'unproven';
export type UnavailableReason = 'source-truncated' | 'source-unproven' | 'storage' | 'conflict';
/** The one refusal every unauthorised, unknown or out-of-scope query gets: no hint that anything exists. */
export declare const RESULT_UNAVAILABLE: {
    readonly ok: false;
    readonly code: "outbound-result-unavailable";
    readonly error: "出站结果不可用";
};
/** The receipt itself in a mailbox text: the whole text on the local face, or after the exact wire direct header. */
export declare function receiptSource(text: string): {
    readonly kind: 'local' | 'wire';
    readonly receipt: string;
} | undefined;
export interface ResultBody {
    readonly version: 1;
    readonly normalized: string;
    readonly outcome?: string;
    /** No publishable body: a legacy receipt without a v2 line, or a final one without an outcome (attention without a question). */
    readonly terminalNoBody: boolean;
}
/** The human body of a final receipt for `taskId` (v1 projection), or undefined when it is not that task's receipt. */
export declare function projectResultBody(raw: string, taskId: string): ResultBody | undefined;
export interface ResultCredential {
    readonly ticketId: string;
    readonly card: string;
    readonly task: string;
    readonly sender: string;
    readonly replier: string;
    readonly transportId: string;
    readonly proof: string;
    readonly approvedAt: string;
    readonly text: string;
    readonly completeness: SourceCompleteness;
}
export type RegisterResult = 'stored' | 'indexed' | 'duplicate' | 'conflict' | 'full' | 'failed' | 'not-a-result';
export interface ResultView {
    readonly status: OutboundResultStatus;
    readonly sourceCompleteness?: SourceCompleteness;
    readonly truncated?: boolean;
    readonly hasBody?: boolean;
    readonly outcome?: string;
    readonly reason?: UnavailableReason;
}
/** The team's verified outbound results: an index and the bodies, each its own 0o600 file, replaced atomically. */
export declare class OutboundResults {
    private readonly d;
    private index;
    private bodies;
    private broken;
    constructor(d: {
        readonly indexPath: string;
        readonly bodyPath: string;
        readonly now: () => number;
        readonly logger: {
            warn(format: string, ...args: unknown[]): void;
        };
    });
    /** Record one verified final result. Never throws: a failure here never touches settlement, notes or retries. */
    register(c: ResultCredential): RegisterResult;
    /** What one exact request result is, or undefined when nothing was recorded for it. */
    view(ticketId: string, task: string): ResultView | undefined;
    /** The stored body of a result that reads ready or truncated, for the delivery pipeline (never served as is). */
    bodyOf(ticketId: string, task: string): {
        readonly text: string;
        readonly hash: string;
        readonly outcome?: string;
        readonly source: 'local' | 'wire' | 'none';
        readonly clipped: boolean;
    } | undefined;
    /**
     * Write bodies first, then the index that names their generation (a stop in between leaves an orphan, never a dangling
     * row), and only then take them as the store's state. A failed write leaves memory as it was and closes the store until a
     * restart reloads it from disk: nothing that was not committed is ever read.
     */
    private commit;
}
export declare function writePrivate(path: string, data: string): void;
