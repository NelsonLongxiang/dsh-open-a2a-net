import type { Engine, Ticket } from '../upstream/dsh-superagent/src/core/index.ts';
export declare const GITHUB_SOURCE = "github";
/** How often the followed pull requests are read, and the longest a failing read backs off to. */
export declare const PR_POLL_MS = 60000;
export declare const PR_POLL_MAX_MS: number;
export type GhRun = (args: string[]) => Promise<string>;
/** `gh` as the operator set it up on this host. */
export declare const defaultGh: GhRun;
/** A pull request URL's repository and number, and the id of its thread; undefined for anything else. */
export declare function parsePullRequest(url: string): {
    repo: string;
    number: number;
    id: string;
} | undefined;
export interface PrFollowDeps {
    readonly path: string;
    readonly tickets: () => readonly Ticket[];
    readonly engine: () => Engine;
    readonly gh: GhRun;
    /** GitHub logins whose comments are a person's (settings `allowed.github`). */
    readonly allowed: () => readonly string[];
    readonly paused: () => boolean;
    /** An open pull request was read: the review channel looks at its head. */
    readonly onOpen?: (thread: string, head: string, url: string, ticketId: string) => Promise<void>;
    /** #965 T08 Rule A: host-observed PR head/base/tree/merge snapshot from GitHub API (never member self-report). */
    readonly onPullObserved?: (obs: {
        readonly thread: string;
        readonly ticketId: string;
        readonly head: string;
        readonly base?: string;
        readonly baseRef?: string;
        readonly tree?: string;
        readonly merged: boolean;
        readonly mergeCommitSha?: string;
        readonly at: string;
    }) => void;
    readonly logger: {
        warn(format: string, ...args: unknown[]): void;
    };
}
export declare class PrFollower {
    private readonly d;
    private seen;
    private running;
    private nextAt;
    private failures;
    private problemText;
    constructor(d: PrFollowDeps);
    private load;
    private save;
    /** Why the last read failed, for the team page. */
    get problem(): string | undefined;
    /** The open tickets' followed pull requests, as thread ids. */
    private followed;
    /** From the host's pass: at most one round at a time, only when one is due. */
    tick(now?: number): void;
    private round;
    private api;
    private readThread;
    /** A review with no words says only its verdict; one that merely groups inline comments says nothing. */
    private textOf;
    private trigger;
}
