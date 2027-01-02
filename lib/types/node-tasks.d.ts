/**
 * Node task pointers (docs/design/node-identity.md §2 "任务指针", §5 task context, §6; slice N6).
 *
 * - A pointer is `owner/repo#n` plus a CACHED state — GitHub is the truth
 *   (`open` / `merged` / `closed` / `declined`; `unknown` until a check
 *   answers). Each records the node's `core_version` and `mutable_version`
 *   when it was tracked (§6 归因).
 * - Kept in `node-tasks.json` under the a2a home, beside the roster rather
 *   than inside it: a cache that changes on every check must not rewrite
 *   the identity roster. The newest 64 per node stay — finished pointers are
 *   evicted before open ones — and evicted ones are appended to
 *   `node-tasks-archive.jsonl`.
 * - Checks: once when a pointer is tracked, a full pass right after the
 *   plugin loads, and a full pass every 12 hours. Finished pointers are not
 *   re-checked (a re-opened issue keeps reading finished — the cost of not
 *   polling finished work). One check per ref at a time; a finished state
 *   is never walked back to open by a late answer. A probe that cannot
 *   answer marks the check `unknown` and keeps the last known state.
 * - Reminder (§6 主触发): a pointer that finished AFTER it was tracked —
 *   it was `open` here, or GitHub's merged_at / closed_at is later than
 *   `since` — calls `onSettled` once. A pointer that finished before it
 *   was tracked, or whose finish time cannot be told, does not remind; an
 *   unknown state never does. A reminder that reached no session (a cold
 *   host boot: the load-time pass runs before any session is live) is kept
 *   as `remind_pending` and handed out the next time the node mounts on a
 *   session (`takePending`), so a merge during downtime is not swallowed.
 *   The finish-time comparison trusts the host clock; skew of a few minutes
 *   can add or drop a reminder for a pointer whose first check failed.
 * - After the plugin unloads (`dispose`), a check still in flight neither
 *   writes nor reminds: a newer instance owns the file by then.
 * - A file that does not parse is left in place and the table is read-only;
 *   malformed rows are backed up before the next write drops them (as the
 *   roster and the bindings table do).
 * @module @nelsonlongxiang/dsh-open-a2a-net/node-tasks
 */
import { type GithubProbe, type TaskState } from './node-github.ts';
import type { NodeResult } from './node-store.ts';
export declare const TASK_KEEP = 64;
/** §5: the task context is generated, so it is truncated (not refused) at this many characters. */
export declare const TASKS_CONTEXT_MAX = 1500;
/** §6 / §8-8: the full check runs twice a day. */
export declare const TASKS_CHECK_MS: number;
export interface TaskPointer {
    readonly ref: string;
    readonly state: TaskState | 'unknown';
    /** Whether the last check answered ('ok') or could not ('unknown': no credential, offline, …). */
    readonly check: 'ok' | 'unknown' | 'pending';
    readonly since: string;
    readonly checked_at: string;
    readonly core_version: number;
    readonly mutable_version: number;
    readonly by: string;
    /** A reminder is owed: it finished, but no live session carried the node at the time. */
    readonly remind_pending?: true;
}
/** The §6 reminder for a pointer that finished. */
export declare function settledReminder(p: TaskPointer): string;
/** The part of a Cordis context the table schedules on. */
export interface TaskSchedule {
    effect(execute: () => () => void, label?: string): () => unknown;
}
export interface NodeTasksDeps {
    readonly probe: GithubProbe;
    readonly logger: {
        warn: (format: string, ...args: unknown[]) => void;
    };
    /** A pointer finished after it was tracked (§6 主触发); returns how many sessions got the reminder. */
    readonly onSettled: (node: string, pointer: TaskPointer) => number;
    readonly now?: () => string;
}
export declare class NodeTasks {
    private readonly root;
    private readonly d;
    private table;
    private readOnlyReason;
    private running;
    private readonly inflight;
    /** Owed reminders already handed out by this process: a clear that could not be written must not repeat at every mount. */
    private readonly handedOut;
    private disposed;
    private readonly now;
    /** @param root - the `<home>/a2a` directory; '' keeps the table in memory (tests). */
    constructor(root: string, d: NodeTasksDeps);
    private get file();
    private stamp;
    private restore;
    private commit;
    get readOnly(): string;
    list(node: string): readonly TaskPointer[];
    /**
     * Run the checks on the plugin's context: one full pass right after load (a restart within 12 hours
     * would otherwise never check), one every 12 hours, and stop writing once the plugin unloads.
     */
    schedule(ctx: TaskSchedule): void;
    /** Track a pointer at the node's current versions; checks it once in the background. Re-tracking is a no-op. */
    track(node: string, ref: unknown, versions: {
        core: number;
        mutable: number;
    }, by: string): NodeResult<TaskPointer>;
    untrack(node: string, ref: unknown): NodeResult<true>;
    /** An archived node's pointers move to the archive file. */
    dropNode(node: string): void;
    /** Check one pointer now; joins a check of the same pointer already in flight. Never throws. */
    check(node: string, ref: string): Promise<void>;
    private checkOnce;
    private setPending;
    /**
     * The reminders owed to `node`, cleared as they are handed out (one session gets each). A clear that
     * cannot be written still hands them out, once per process — a reminder may then repeat after a restart,
     * never vanish.
     */
    takePending(node: string): TaskPointer[];
    /** The full pass: every pointer not yet finished, one at a time. A pass already running is joined. */
    checkAll(): Promise<void>;
    /** §5 task context: open first, then newest; truncated (never refused) at {@link TASKS_CONTEXT_MAX}. '' when none. */
    render(node: string): string;
}
