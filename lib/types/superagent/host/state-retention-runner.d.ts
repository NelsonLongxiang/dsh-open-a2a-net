import { type RetentionPlan } from './state-retention.ts';
import type { JsonRepositories } from './store.ts';
/**
 * What the archive asks the filesystem for. Exported so a test can pin it: Windows ignores these bits, so on that platform
 * checking the call is the only way to notice them being widened.
 */
export declare const RUNNER_ARCHIVE_MODES: {
    readonly dir: 448;
    readonly file: 384;
};
export interface RetentionRun {
    /** A write happened: rows were archived and removed. */
    readonly pruned: boolean;
    readonly tickets: number;
    readonly triggers: number;
    readonly decisions: number;
    readonly outbox: number;
    readonly threads: number;
    /** Which archive files were appended to. */
    readonly archives: readonly string[];
    /** Why nothing was done: the switch is off, nothing was old enough, or the archive could not be written. */
    readonly reason?: 'disabled' | 'nothing-to-prune' | 'archive-write-failed' | 'store-unreadable';
}
/**
 * Move what ended before `now - keepDays` out of the team state document.
 * @param store the team's store (its document is rewritten once by `prune`)
 * @param root the team's directory; the archive is `<root>/archive/`
 */
export declare function applyStateRetention(store: JsonRepositories, options: {
    readonly root: string;
    readonly now: number;
    readonly keepDays: number;
    readonly held?: ReadonlySet<string>;
}): RetentionRun;
export type { RetentionPlan };
