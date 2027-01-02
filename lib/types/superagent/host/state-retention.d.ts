/**
 * #990: which rows of a team's state document can go once they are old and nothing live points at them.
 *
 * The team state file only grows (12-07 reading: 22.7 MB with 1597 tickets, 3564 triggers, 3559 decisions, 2477 outbox
 * rows); restarting stalled on it until the ended entries older than two days were removed by hand (down to 2.5 MB, ready
 * in 4 s). This module plans that cut so it can be done safely and repeatably. It only plans; `JsonRepositories.prune`
 * applies a plan in one atomic write. Nothing runs it on its own yet: when and with which horizon is the next slice, and
 * the horizon is the owner's to set.
 *
 * Read-side trimming (#1088 / #1122: `only`, `summary=1`) shrinks what a reader is sent; this shrinks what is kept.
 *
 * Kept, whatever its age (fail closed — a row is dropped only when it is provably dead):
 *  - every open ticket, every ticket that ended at or after the horizon, any ended ticket that still has undelivered inputs,
 *    a pending or running assignment or an open question, and any ended ticket whose id a kept ticket names;
 *  - every ticket the caller holds (`held`): the parts of a split whose parent is still in the document, and the parts of
 *    a split cleanup not released yet whose parent is still there too (#1505);
 *  - every pending outbox row, every row of a kept ticket, and the ticket and trigger a pending row names (it is delivered
 *    through them);
 *  - every decision of a kept ticket, and any decision on a thread with triggers waiting or an eval running;
 * Rows whose ticket or decision is already gone (an earlier run, a hand prune) are judged by the same age rule, so repeated
 * runs keep the document bounded.
 *  - every trigger waiting on a thread or in its running eval, named by a kept decision or a kept ticket, or whose disposition reaches a kept ticket
 *    or a kept decision; a disposition goes with its trigger;
 *  - every thread that is busy (pending triggers or running eval), recent (`lastAt ?? createdAt` at or after the horizon),
 *    subscribed by a kept ticket, or referenced by a kept decision, trigger, outbox row or kept ticket; provably dead
 *    per-request threads (such as one-shot `workbench:*` and `a2a:*` threads) older than the horizon go (#990);
 *  - a row whose timestamp cannot be read.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/state-retention
 */
import { type Decision, type Thread, type Ticket, type Trigger, type TriggerDisposition } from '../upstream/dsh-superagent/src/core/index.ts';
import type { StoredMessage } from './store.ts';
/** The rows a plan reads: the same arrays the state document holds. */
export interface RetentionInput {
    readonly tickets: readonly Ticket[];
    readonly triggers: readonly Trigger[];
    readonly dispositions: ReadonlyArray<readonly [string, TriggerDisposition]>;
    readonly decisions: readonly Decision[];
    readonly outbox: readonly StoredMessage[];
    readonly threads: readonly Thread[];
}
export interface RetentionPlan {
    /** Rows older than this instant may go (ISO). */
    readonly horizon: string;
    readonly tickets: readonly string[];
    readonly triggers: readonly string[];
    readonly decisions: readonly string[];
    readonly outbox: readonly string[];
    /** Dead threads older than the horizon with no kept references (#990). Optional for legacy hand-built plans. */
    readonly threads?: readonly string[];
}
/** The smallest horizon a caller may ask for: one day, so an hour's mistake cannot empty a working team. */
export declare const RETENTION_MIN_MS: number;
export declare function planStateRetention(input: RetentionInput, options: {
    readonly now: number;
    readonly keepMs: number;
    readonly held?: ReadonlySet<string>;
}): RetentionPlan;
/** How much a plan removes, for a log line or a dry run. */
export declare function retentionCounts(plan: RetentionPlan): {
    tickets: number;
    triggers: number;
    decisions: number;
    outbox: number;
    threads: number;
};
