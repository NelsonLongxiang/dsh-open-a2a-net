import { type TicketDirDecision, type TicketDirLook } from './ticket-dir-retire.ts';
import type { TicketDirRow } from './ticket-dirs.ts';
/** off: nothing is looked at. report: a pass lists what it would remove. act: it removes it. */
export type TicketDirPurgeMode = 'off' | 'report' | 'act';
export type TicketDirPurgeClass = 'middleware' | 'tmp';
/** planned: what a `report` pass would remove. kept: judged to stay. done; skipped (a check failed when it came to it, or
 *  the pass had removed its budget); failed (an error; what was removed stays removed). */
export type TicketDirPurgeStatus = 'planned' | 'kept' | 'done' | 'skipped' | 'failed';
/** Rebuilt on demand: installed packages, virtual environments and caches. */
export declare const PURGE_MIDDLEWARE: ReadonlySet<string>;
/** A directory named like a deliverable or the evidence for one: kept whole, and not searched. */
export declare const KEEP_DIR: RegExp;
/** The files tmp/ keeps: documents, data, images, archives and databases. */
export declare const KEEP_EXT: ReadonlySet<string>;
/** A pass starts no target once it has removed this many entries. */
export declare const PURGE_ENTRY_BUDGET = 200000;
/** A pause after every this many entries removed... */
export declare const PURGE_PAUSE_EVERY = 1000;
/** ...of this long, so the node's other work gets the disk. */
export declare const PURGE_PAUSE_MS = 100;
/** The host's other work runs after every this many entries removed. */
export declare const PURGE_YIELD_EVERY = 256;
/** A directory judged with nothing to remove is judged again after this long. */
export declare const PURGE_RECHECK_MS: number;
export interface TicketDirPurgeTarget {
    readonly class: TicketDirPurgeClass;
    /** Its canonical path, under the ticket's directory. */
    readonly path: string;
    /** The top of the git repository it lies in, '' when none. */
    readonly repo: string;
    readonly status: TicketDirPurgeStatus;
    /** Why it is kept, skipped or failed; '' otherwise. */
    readonly detail: string;
    readonly removedEntries: number;
    /** What the removed entries took on disk; a file also linked from elsewhere (a pnpm store) frees nothing and counts nothing. */
    readonly freedBytes: number;
}
export interface TicketDirPurgeRow {
    readonly ticketId: string;
    /** The ticket's directory, as the view lists it. */
    readonly path: string;
    /** Why nothing in it is looked at this pass; '' when its targets are listed. */
    readonly reason: string;
    readonly targets: readonly TicketDirPurgeTarget[];
}
/** How far and how fast one pass removes: shared by all its directories. */
export interface TicketDirPurgePacing {
    /** Entries this pass may still remove before it starts no more targets. */
    left: number;
    /** Entries since the last pause. */
    sincePause: number;
    readonly pauseEvery: number;
    readonly pause: () => Promise<void>;
}
/** A pass's pacing: PURGE_ENTRY_BUDGET entries, a PURGE_PAUSE_MS pause after every PURGE_PAUSE_EVERY. */
export declare const purgePacing: (over?: Partial<TicketDirPurgePacing>) => TicketDirPurgePacing;
/**
 * Judge what in one ticket's directory goes. Reads only; changes nothing.
 * @param row - a row of the view.
 * @param retire - what the retirement pass decided for it.
 * @param look - what the pass knows.
 * @param acting - whether the retirement acts this pass: then a directory it removes, deletes or moves is left to it, since
 *   a purge first would make it look changed and hold it a day.
 * @returns the row: its targets planned or kept, or why none are looked at.
 */
export declare function judgeTicketDirPurge(row: TicketDirRow, retire: TicketDirDecision, look: TicketDirLook, acting: boolean): Promise<TicketDirPurgeRow>;
/**
 * Remove what was judged to go, after checking each condition again. A check that fails skips the target; nothing is
 * forced. Each target is reached through directories held open from the root down, so a name swapped meanwhile for a link
 * can take a removal only somewhere else in the same workspace, never out of it.
 * @param row - the row it was judged for.
 * @param judged - the judgement.
 * @param look - a fresh look at what holds tickets now.
 * @param pacing - the pass's budget and pauses.
 * @returns the row, each planned target's status updated.
 */
export declare function actOnTicketDirPurge(row: TicketDirRow, judged: TicketDirPurgeRow, look: TicketDirLook, pacing: TicketDirPurgePacing): Promise<TicketDirPurgeRow>;
export interface TicketDirPurgeCounts {
    /** Directories with a target listed. */
    readonly directories: number;
    readonly planned: number;
    readonly done: number;
    readonly skipped: number;
    readonly failed: number;
    /** Targets kept, and directories not looked at, for a reason that does not pass by itself: by reason. */
    readonly kept: Readonly<Record<string, number>>;
    readonly removedEntries: number;
    readonly freedBytes: number;
}
export interface TicketDirPurgeReport {
    readonly mode: 'report' | 'act';
    readonly counts: TicketDirPurgeCounts;
    readonly rows: readonly TicketDirPurgeRow[];
}
/** A pass's purge counts. */
export declare function tallyPurge(rows: readonly TicketDirPurgeRow[]): TicketDirPurgeCounts;
/** The retirement pass's purge step (TicketDirRetirerDeps.purge in ticket-dir-retire.ts). */
export interface TicketDirPurger {
    readonly mode: () => TicketDirPurgeMode;
    readonly judge: (row: TicketDirRow, retire: TicketDirDecision, look: TicketDirLook, acting: boolean) => Promise<TicketDirPurgeRow>;
    readonly act: (row: TicketDirRow, judged: TicketDirPurgeRow, look: TicketDirLook, pacing: TicketDirPurgePacing) => Promise<TicketDirPurgeRow>;
    /** A new pass's pacing. */
    readonly pacing: () => TicketDirPurgePacing;
    readonly tally: (rows: readonly TicketDirPurgeRow[]) => TicketDirPurgeCounts;
}
/**
 * The purge step a retirement pass runs. A directory judged with nothing to remove (nothing found, or every target kept)
 * is not judged again for PURGE_RECHECK_MS: its row says `checked`. Each judgement walks the whole directory, and an
 * ended ticket's directory seldom changes.
 * @param mode - the setting, read at each pass.
 * @param pacing - a pass's budget and pauses (tests).
 * @returns the step.
 */
export declare function ticketDirPurger(mode: () => TicketDirPurgeMode, pacing?: () => TicketDirPurgePacing): TicketDirPurger;
