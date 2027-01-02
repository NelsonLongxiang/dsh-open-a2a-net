/** A rule set: the team's rules, the dispatch rules, or one member's profile. */
export type RuleScope = 'team' | 'dispatch' | `member:${string}`;
export declare const memberScope: (member: string) => RuleScope;
export interface RuleProposal {
    readonly id: string;
    readonly scope: RuleScope;
    readonly by: string;
    readonly at: string;
    readonly atMs: number;
    readonly reason: string;
    /** The revision this proposal was written against. */
    readonly base: number;
    readonly value: unknown;
}
export interface RuleChange {
    readonly at: string;
    readonly by: string;
    readonly reason?: string;
    readonly message?: string;
}
export declare class RuleChanges {
    private readonly path;
    private state;
    constructor(path: string);
    private save;
    revision(scope: RuleScope): number;
    pending(scope: RuleScope): RuleProposal | undefined;
    propose(scope: RuleScope, by: string, value: unknown, reason: string, now?: number): RuleProposal;
    /** The rule set changed: its revision moves, and a pending proposal stays so it can say it went stale. */
    changed(scope: RuleScope, change: RuleChange): void;
    /** An applied proposal is gone. */
    applied(scope: RuleScope, change: RuleChange): void;
    requestOf(messageId: string): string | undefined;
    /** Whether a Trigger is a person's message filed from the router's own session. */
    filedFromChat(triggerId: string): boolean;
    recordRequest(messageId: string, triggerId: string): void;
    /** For the team page. */
    view(): {
        revisions: Record<string, number>;
        pending: Record<string, RuleProposal>;
        last: Record<string, RuleChange>;
    };
}
