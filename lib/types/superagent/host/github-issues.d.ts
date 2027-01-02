import type { Engine } from '../upstream/dsh-superagent/src/core/index.ts';
import { type GhRun } from './pr-follow.ts';
import type { GithubIntake } from './policy.ts';
/** The label, or the mention, that addresses an issue to the team (G2). */
export declare const ISSUE_LABEL = "superagent", ISSUE_MENTION = "@superagent";
/** The prefix of a reply posted on an issue (G5). */
export declare const REPLY_PREFIX = "[superagent] ";
interface GhUser {
    readonly login?: string;
    readonly type?: string;
}
interface GhIssue {
    readonly number: number;
    readonly title?: string;
    readonly body?: string | null;
    readonly user?: GhUser | null;
    readonly created_at?: string;
    readonly pull_request?: unknown;
    readonly labels?: ReadonlyArray<{
        readonly name?: string;
    } | string>;
}
export interface IssueSourceDeps {
    readonly path: string;
    readonly settings: () => {
        readonly on: boolean;
        readonly intake: GithubIntake | undefined;
    };
    readonly engine: () => Engine;
    readonly gh: GhRun;
    /** GitHub logins that are persons (settings `allowed.github`); matched without regard to case, as GitHub does. */
    readonly allowed: () => readonly string[];
    readonly paused: () => boolean;
    readonly now?: () => number;
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
}
/** Whether an issue is addressed to the team (G2). */
export declare function issueAddressed(issue: Pick<GhIssue, 'title' | 'body' | 'labels'>, intake: GithubIntake['intake']): boolean;
/** An issue's thread id: `owner/name#number`, the same shape the pull request follower uses. */
export declare const issueThread: (repo: string, number: number) => string;
export declare class IssueSource {
    private readonly d;
    private seen;
    private running;
    private nextAt;
    private failures;
    private problemText;
    constructor(d: IssueSourceDeps);
    private load;
    private save;
    private now;
    /** Why the last round failed, for the team page. */
    get problem(): string | undefined;
    /** From the host's pass: at most one round at a time, only when one is due and the source is on. */
    tick(): void;
    /** One round over every listed repository; exported for tests through {@link IssueSource.tick}'s promise-free twin. */
    round(intake: GithubIntake): Promise<void>;
    private api;
    private readRepo;
    /** A login as the allowed list spells it, when it is on the list. */
    private person;
    private issueTrigger;
    private commentTrigger;
    /**
     * Post a reply on its issue (G5).
     * @param address - the channel's address: `{ repo, issue }`.
     * @param text - the reply.
     * @returns sent, or gone when the address names no issue.
     */
    send(address: Record<string, string>, text: string): Promise<'sent' | 'gone'>;
    /**
     * The logins with push access to the listed repositories (G6).
     * @param repos - the repositories.
     * @returns the logins, sorted.
     */
    collaborators(repos: readonly string[]): Promise<string[]>;
}
export {};
