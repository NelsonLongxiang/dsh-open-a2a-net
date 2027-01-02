export interface DisclosureInput {
    readonly ticketId: string;
    readonly task: string;
    readonly outcome?: string;
    readonly bodyHash: string;
    readonly source: 'local' | 'wire' | 'none';
}
export type DisclosurePolicy = (input: DisclosureInput) => {
    readonly allow: true;
    readonly rule: string;
} | {
    readonly allow: false;
};
/** The default and, in this slice, the only policy the host installs: nothing is disclosed. */
export declare const DENY_ALL: DisclosurePolicy;
export declare const AUDIT_PER_HOUR = 60;
export declare const AUDIT_KEEP_MS: number;
export declare const AUDIT_CAP = 10000;
export interface AuditRow {
    readonly at: number;
    readonly session: string;
    readonly role: string;
    readonly ticketId: string;
    readonly task: string;
    readonly bodyHash: string;
    readonly rule: string;
}
/** The team's delivery audit: one 0o600 file, replaced atomically; a row is on disk before its delivery. */
export declare class ResultAudit {
    private readonly d;
    private rows;
    private broken;
    constructor(d: {
        readonly path: string;
        readonly now: () => number;
        readonly logger: {
            warn(format: string, ...args: unknown[]): void;
        };
    });
    /** Record one delivery before it happens: 'recorded' only when the row is on disk. */
    record(row: Omit<AuditRow, 'at'>): 'recorded' | 'quota' | 'failed';
}
/** The text a session gets in place of the last words of a turn that held an outbound result body. */
export declare const RESTRICTED_TURN_TEXT = "\uFF08\u672C\u8F6E\u4F1A\u8BDD\u6536\u5230\u8FC7\u5176\u4ED6\u56E2\u961F\u7684\u53D7\u9650\u51FA\u7AD9\u7ED3\u679C\u6B63\u6587\uFF0C\u5BBF\u4E3B\u4E0D\u8F6C\u8FF0\u5176\u5185\u5BB9\uFF1B\u8BF7\u770B\u8BE5\u6210\u5458\u7684\u6B63\u5F0F\u56DE\u62A5\u3002\uFF09";
/**
 * The one way a body is shown: a fixed header that names it as another team's content, kept to this ticket, then the body
 * unchanged. Nothing in the body can replace the header.
 */
export declare function renderResultBody(r: {
    readonly ticketId: string;
    readonly task: string;
    readonly outcome?: string;
    readonly clipped: boolean;
    readonly text: string;
}): string;
