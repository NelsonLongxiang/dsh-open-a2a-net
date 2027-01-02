/**
 * GitHub check for node task pointers (docs/design/node-identity.md §6, §8-8; slice N6).
 *
 * - Credentials are the host's own: `GITHUB_TOKEN` in the environment, else
 *   an existing `gh` login. The plugin stores none.
 * - One call per pointer: the issues endpoint answers for issues AND pull
 *   requests (`pull_request.merged_at` says whether a PR merged).
 * - Anything that is not a clean answer — no credential, offline, rate
 *   limited, a malformed body — is `undefined`: the state is UNKNOWN, never
 *   guessed, and an unknown state never triggers a reminder.
 * @module @nelsonlongxiang/dsh-open-a2a-net/node-github
 */
export type TaskState = 'open' | 'merged' | 'closed' | 'declined';
/** `owner/repo#n` — the pointer form (GitHub's own owner and repo character sets; `.` and `..` are no repo). */
export declare const TASK_REF: RegExp;
/** One pointer's state on GitHub, and when it finished (merged_at / closed_at), if it did. */
export interface TaskFact {
    readonly state: TaskState;
    readonly finishedAt?: string;
}
/** One pointer's fact on GitHub, or undefined when it cannot be known right now. */
export type GithubProbe = (ref: string) => Promise<TaskFact | undefined>;
/** Map one issues-API body to a fact; undefined for anything that does not look like one. */
export declare function factOf(body: unknown): TaskFact | undefined;
/** Just the state of {@link factOf}. */
export declare function stateOf(body: unknown): TaskState | undefined;
export interface GithubProbeDeps {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof globalThis.fetch;
    /** Runs `gh api <path>` and resolves its stdout; rejects when gh is missing, logged out or fails. */
    readonly gh?: (path: string) => Promise<string>;
    readonly timeoutMs?: number;
}
/** The production probe: token first, then `gh`, else unknown. Never throws. */
export declare function githubProbe(d?: GithubProbeDeps): GithubProbe;
