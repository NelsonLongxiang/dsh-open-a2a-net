import { HeldDir } from './held-dir.ts';
import type { TicketDirPurgeMode, TicketDirPurger, TicketDirPurgeReport } from './ticket-dir-purge.ts';
import { type TicketDirLayout, type TicketDirRow } from './ticket-dirs.ts';
/** off: no pass. report: a pass lists what it would do. act: a pass does it. */
export type TicketDirRetireMode = 'off' | 'report' | 'act';
export type TicketDirAction = 'keep' | 'remove-worktree' | 'delete-empty' | 'move' | 'note-end';
/** kept: judged keep. planned: an action a `report` pass would take. done, skipped (a check failed when it came to it), failed. */
export type TicketDirStatus = 'kept' | 'planned' | 'done' | 'skipped' | 'failed';
/** How long a directory stays as it is after its ticket ended. */
export declare const TICKET_DIR_GRACE_MS: number;
/** A directory with a change younger than this is still in use. */
export declare const TICKET_DIR_QUIET_MS: number;
/** A walk past this many entries stops, and the directory is kept. */
export declare const TICKET_DIR_WALK_CAP = 20000;
/** The first pass after the host starts, once its seats are back. */
export declare const TICKET_DIR_RETIRE_FIRST_MS: number;
/** Then one pass an hour. */
export declare const TICKET_DIR_RETIRE_EVERY_MS = 3600000;
/** Runs git in `cwd`; resolves its output without the trailing newline, rejects with the exit status in `code`. */
export type TicketDirGit = (args: readonly string[], cwd: string) => Promise<string>;
/** git, as a pass runs it. */
export declare const runGit: TicketDirGit;
/**
 * Ticket ids named in a text: each run of 32 hex digits that is not part of a longer one, lowercased.
 * @param text - any text: a command line, a path, a timer's unit file.
 * @returns the ids.
 */
export declare function ticketIdsIn(text: string): Set<string>;
/**
 * The ticket ids this host's processes name: in their cwd, the files they hold open and their command line (Linux /proc;
 * another user's process shows what it lets this user read).
 * @param procRoot - where /proc is (tests).
 * @returns the ids, or undefined where there is no process table to read (macOS, Windows).
 */
export declare function procTicketIds(procRoot?: string): Promise<Set<string> | undefined>;
/**
 * The ticket ids the system's timers name: /etc/crontab, /etc/cron.d, the systemd units in /etc/systemd and this user's,
 * and this user's crontab. A source that is absent or unreadable names nothing.
 * @param home - this user's home (tests).
 * @returns the ids.
 */
export declare function timerTicketIds(home?: string): Promise<Set<string>>;
export interface Walk {
    /** The newest mtime in the directory, itself included. */
    readonly newest: number;
    /** The walk stopped at the cap. */
    readonly cut: boolean;
    /** Absolute symbolic links into the directory itself, which a move leaves pointing at nothing. */
    readonly selfLinks: number;
    /** .git ties to another place (absoluteGitTie), which a move breaks. */
    readonly nested: number;
}
/** Walks a directory by lstat, never following a link, leaving out UNWALKED entries and what lies under them. */
export declare function walk(dir: string): Promise<Walk>;
/**
 * The ticket ids a DSH schedule names in what defines it: its title, prompt and target, whatever its status. What it
 * delivered already (lastDelivery, deliveryHistory) is history, not a use.
 * @param items - the schedule catalog's items.
 * @param workspaces - the folders of each workspace: from DSH 0.4.0 on a schedule may name a workspace instead of a folder.
 * @returns the ids.
 */
export declare function scheduleTicketIds(items: readonly unknown[], workspaces?: ReadonlyMap<string, readonly string[]>): Set<string>;
/** The row's directory by its canonical path, when that is where the row says it is: no link anywhere under its root. */
export declare function placed(row: TicketDirRow): Promise<{
    readonly path: string;
    readonly root: string;
} | undefined>;
export type ManifestState = {
    readonly state: 'missing';
} | {
    readonly state: 'foreign';
} | {
    readonly state: 'open' | 'noted';
    readonly manifest: Readonly<Record<string, unknown>>;
};
/** What a ticket directory's ticket.json says: none, not this ticket's (or not one the host can read), or this ticket's with or without its end. */
export declare function manifestOf(dir: string, ticketId: string): Promise<ManifestState>;
/** The same, read through the directory held. */
export declare const manifestIn: (dir: HeldDir, ticketId: string) => ManifestState;
/** What one pass knows besides the directory: when it looks, and what holds tickets now. */
export interface TicketDirLook {
    readonly now: number;
    /** Ids processes name; undefined where the host cannot see its processes. */
    readonly processIds: ReadonlySet<string> | undefined;
    /** Ids the DSH schedules and the system's timers name; undefined when the schedules could not be read. */
    readonly scheduledIds: ReadonlySet<string> | undefined;
    /** Live seats' working directories. */
    readonly seatCwds: readonly string[];
    readonly git: TicketDirGit;
}
/** Why something still holds a ticket's directory, '' when nothing does. `removing`: also what a removal or a move needs. */
export declare function holder(ticketId: string, path: string, look: TicketDirLook, removing: boolean): string;
export interface TicketDirDecision {
    readonly ticketId: string;
    readonly path: string;
    readonly layout: TicketDirLayout;
    readonly action: TicketDirAction;
    /** Why it is kept; '' when it acts. */
    readonly reason: string;
    /** move: where it goes. */
    readonly target?: string;
    /** remove-worktree: what the judge saw, so that acting can tell a change. */
    readonly head?: string;
    readonly branch?: string;
    readonly gitDir?: string;
}
/**
 * Judge one directory. Reads only; changes nothing.
 * @param row - a row of the view.
 * @param look - what the pass knows.
 * @param taken - move targets this pass already gave out: a second directory of the same ticket is kept.
 * @returns the decision.
 */
export declare function judgeTicketDir(row: TicketDirRow, look: TicketDirLook, taken?: Set<string>): Promise<TicketDirDecision>;
export interface TicketDirOutcome extends TicketDirDecision {
    readonly status: TicketDirStatus;
    /** Why a planned action was skipped when it came to it; '' otherwise. */
    readonly detail: string;
}
/** Holds `root` and each of `parts` below it, never following a link (made first when `make`); undefined, with all closed, when one cannot be held. */
export declare function holdChain(root: string, parts: readonly string[], make?: boolean): HeldDir[] | undefined;
/** Whether the canonical path still leads, level by level, to the directories held. */
export declare const stillAt: (root: string, parts: readonly string[], held: readonly HeldDir[]) => boolean;
/**
 * Do what was decided, after checking each condition again. A check that fails skips the directory; nothing is forced.
 * Every change goes through directories held open from the root down (held-dir.ts), so a name swapped meanwhile can take
 * a change only somewhere else in the same workspace, never out of it; where the host cannot hold a directory open
 * (Windows) nothing is changed.
 * @param decision - the judge's decision for `row`.
 * @param row - the row it was made for.
 * @param look - a fresh look at what holds tickets now.
 * @returns the outcome.
 */
export declare function actOnTicketDir(decision: TicketDirDecision, row: TicketDirRow, look: TicketDirLook): Promise<TicketDirOutcome>;
export interface TicketDirRetireCounts {
    readonly total: number;
    /** Planned (report) or done (act), by action. */
    readonly byAction: Readonly<Record<string, number>>;
    /** Kept, by reason. */
    readonly kept: Readonly<Record<string, number>>;
    readonly planned: number;
    readonly done: number;
    readonly skipped: number;
    readonly failed: number;
    /** Directories someone has to look at: kept or skipped for a reason that does not pass by itself, or failed. */
    readonly blocked: number;
}
export interface TicketDirRetireReport {
    readonly mode: 'report' | 'act';
    readonly at: string;
    readonly finishedAt: string;
    /** Whether the host could see what its processes hold. Without it nothing is removed or moved. */
    readonly processScan: boolean;
    readonly counts: TicketDirRetireCounts;
    readonly rows: readonly TicketDirOutcome[];
    /** #1420 slice 2c: what the purge listed or removed (ticket-dir-purge.ts); absent when it is off. */
    readonly purge?: TicketDirPurgeReport;
}
/** What admin state shows: the three numbers of the design's end state, from the last pass. */
export interface TicketDirRetireState {
    readonly mode: TicketDirRetireMode;
    /** From the last pass; absent before the first. */
    readonly lastPassAt?: string;
    readonly directories?: number;
    readonly blocked?: number;
    /** Directories retired since 00:00 UTC (removed, deleted, moved or noted), counted since the host started. */
    readonly retiredToday: number;
    /** #1420 slice 2c; absent when the purge is off. */
    readonly purge?: TicketDirPurgeState;
}
/** The purge's part of admin state. */
export interface TicketDirPurgeState {
    readonly mode: TicketDirPurgeMode;
    /** From the last pass: targets a `report` pass would remove. */
    readonly planned?: number;
    /** Targets removed since 00:00 UTC, counted since the host started. */
    readonly purgedToday: number;
    /** What those removals freed on disk, in bytes. */
    readonly freedBytesToday: number;
}
export interface TicketDirRetirerDeps {
    readonly mode: () => TicketDirRetireMode;
    /** Every row the view lists now (ticket-dirs.ts), with no limit. */
    readonly rows: () => readonly TicketDirRow[];
    /** Live seats' working directories. */
    readonly seatCwds: () => Iterable<string>;
    readonly processIds?: () => Promise<ReadonlySet<string> | undefined>;
    /** The DSH schedules' and the system timers' ids; undefined when the schedules could not be read. */
    readonly scheduledIds?: () => Promise<ReadonlySet<string> | undefined>;
    readonly git?: TicketDirGit;
    readonly now?: () => number;
    readonly log?: (line: string) => void;
    /** #1420 slice 2c: the purge step (ticket-dir-purge.ts ticketDirPurger); absent: no purge. */
    readonly purge?: TicketDirPurger;
}
/** Runs passes, one at a time, and keeps the last report. */
export declare class TicketDirRetirer {
    private readonly d;
    private running;
    private last;
    private day;
    private retired;
    private purged;
    private freed;
    constructor(d: TicketDirRetirerDeps);
    /**
     * One pass, unless the mode is off. A pass already running is returned instead of a second one. Never rejects.
     * @returns the pass's report, or undefined when none ran.
     */
    pass(): Promise<TicketDirRetireReport | undefined>;
    /** The last pass's report. */
    report(): TicketDirRetireReport | undefined;
    /** What admin state shows. */
    state(): TicketDirRetireState;
    private run;
}
