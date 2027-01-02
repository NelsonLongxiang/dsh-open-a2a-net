/** A ticket id as the engine mints it: 32 lowercase hex digits. */
export declare const TICKET_DIR_NAME: RegExp;
/** The folder that slice 2 gives new ticket directories, by month: `<cwd>/a2a-tickets/<yyyy-mm>/<ticket id>/`. */
export declare const TICKET_DIRS_FOLDER = "a2a-tickets";
/** Rows a view returns when the caller names no limit. Every count still covers all rows. */
export declare const TICKET_DIRS_LIMIT_DEFAULT = 500;
/** The most rows a caller may ask for. */
export declare const TICKET_DIRS_LIMIT_MAX = 5000;
export type TicketDirLayout = 'root' | 'worktree' | 'ticket-dir';
export type TicketDirState = 'open' | 'ended' | 'unknown';
/** What a local team knows about one ticket. `team` is the registry id ('' for the primary team). */
export interface TicketLedgerEntry {
    readonly state: 'open' | 'ended';
    readonly team: string;
    readonly createdAt?: string;
    readonly endedAt?: string;
    readonly outcome?: string;
}
export interface TicketDirRow {
    readonly ticketId: string;
    readonly path: string;
    /** The root it was found under (the first one, when roots nest). */
    readonly root: string;
    readonly layout: TicketDirLayout;
    readonly state: TicketDirState;
    readonly team?: string;
    readonly createdAt?: string;
    readonly endedAt?: string;
    readonly outcome?: string;
}
/** Why a root was not listed: it is itself a symbolic link (never followed), or it is gone, not a directory or not permitted. */
export type TicketDirRootRefusal = 'symbolic-link' | 'unreadable';
export interface TicketDirRoot {
    readonly path: string;
    /** False when the root was not listed. It then counts nothing, and `reason` says why. */
    readonly readable: boolean;
    readonly reason?: TicketDirRootRefusal;
    /** Child directories directly under the root. */
    readonly entries: number;
    /** Ticket directories this root contributed, in every layout. */
    readonly ticketDirs: number;
}
export interface TicketDirsView {
    readonly at: string;
    readonly roots: readonly TicketDirRoot[];
    readonly counts: {
        readonly total: number;
        readonly open: number;
        readonly ended: number;
        readonly unknown: number;
        readonly root: number;
        readonly worktree: number;
        readonly ticketDir: number;
    };
    /** Sorted by path, cut at the limit. */
    readonly rows: readonly TicketDirRow[];
    readonly truncated: boolean;
}
/** One child of a listed directory. */
export interface DirEntry {
    readonly name: string;
    readonly directory: boolean;
}
/** Lists a directory's children; throws when it cannot. */
export type ReadDir = (path: string) => readonly DirEntry[];
/** How the scan reaches the filesystem. Tests inject an in-memory tree. */
export interface TicketDirsFs {
    /** Where to list a root from: its canonical path, unless the root is itself a symbolic link or is not a readable directory. */
    readonly resolveRoot: (root: string) => {
        readonly ok: true;
        readonly path: string;
    } | {
        readonly ok: false;
        readonly reason: TicketDirRootRefusal;
    };
    /** Lists a directory below a resolved root, by its canonical path. */
    readonly list: ReadDir;
}
/** A root as the filesystem has it. The root's own last part must not be a link; the parents above it are resolved. */
export declare const resolveTicketDirRoot: TicketDirsFs['resolveRoot'];
/**
 * The filesystem reader. It lists `path` only when the path is canonical (its real path is itself, so no symbolic link
 * lies anywhere along it), its last part is a directory and not a link, and it is the same directory (device and inode)
 * after the read as before it, so a swap during the read is refused. A linked child counts as not a directory.
 */
export declare const readDirEntries: ReadDir;
/** The real filesystem. */
export declare const ticketDirsFs: TicketDirsFs;
/** What a ticket's ledger row carries besides its id: when it was created, and when and how it ended. */
export interface ArchivedTicket {
    readonly createdAt?: string;
    readonly endedAt?: string;
    readonly outcome?: string;
}
/** A team as the ledger reads it: its registry id, a visit over its live tickets, and the ended ids its archive holds. */
export interface LedgerTeam {
    readonly id: string;
    readonly forEachTicket: (visit: (ticket: {
        readonly id: string;
        readonly createdAt?: string;
        readonly ended?: {
            readonly at?: string;
            readonly outcome?: string;
        };
    }) => void) => void;
    readonly archived: () => ReadonlyMap<string, ArchivedTicket>;
}
/** A team as the view and the retirer read it: its ledger, and the workspaces its executor captured for assignments. */
export interface TicketDirTeam extends LedgerTeam {
    readonly workspaces: () => Iterable<string>;
}
/**
 * Where to look and what the tickets are: every live seat's cwd and every workspace a team's executor captured, and the
 * local teams' ledger.
 * @param teams - the registry's teams.
 * @param seatCwds - the live seats' working directories.
 * @returns the roots and the ledger, for ticketDirsView.
 */
export declare function ticketDirSources(teams: readonly TicketDirTeam[], seatCwds: Iterable<string>): {
    readonly roots: Set<string>;
    readonly ledger: Map<string, TicketLedgerEntry>;
};
/**
 * Every ticket the local teams know, by id. A live row wins over an archived one, and the first team to name an id keeps it.
 * @param teams - the registry's teams.
 * @returns the ledger.
 */
export declare function ticketLedger(teams: Iterable<LedgerTeam>): Map<string, TicketLedgerEntry>;
/** What the cache keeps of one parsed archive file: the file's identity and change stamps when it was parsed, and its tickets. */
export interface ArchiveCacheEntry {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    readonly tickets: ReadonlyMap<string, ArchivedTicket>;
}
/** The parsed files of ONE archive directory, by path. */
export type ArchiveCache = Map<string, ArchiveCacheEntry>;
/** Keep at most the newest 30 daily archive files parsed in memory (#990 P3). */
export declare const ARCHIVE_CACHE_MAX_FILES = 30;
/**
 * How old a file's last change must be before its parse is kept. A change inside the same timestamp tick (a jiffy on
 * Linux, about 16 ms on Windows) leaves every stamp as it was, so a younger file is parsed again on the next read, the way
 * git treats a racily clean index entry. Any later change then lands on a later tick and shows.
 */
export declare const ARCHIVE_SETTLED_MS = 2000;
/**
 * The tickets a team's state-retention archive holds: `<stateDir>/archive/state-<day>.jsonl`, lines `{kind:'ticket', row}`
 * (state-retention-runner.ts). A line that does not parse is skipped. A missing archive is an empty map.
 *
 * With a cache, a file's parse is reused only while the file keeps its identity (device, inode) and its change stamps
 * (size, modification and change time, in nanoseconds). So a file rewritten in place, truncated and grown back to the
 * same size, or replaced under the same name (rotation) is parsed again. A parse is kept only when the file did not
 * change while it was read and its last change is at least `settledMs` old. Only the newest ARCHIVE_CACHE_MAX_FILES
 * listed daily files are eligible for caching. Older files are still read into the answer in ascending day order.
 * @param archiveDir - `<stateDir>/archive`.
 * @param cache - this archive directory's parsed files.
 * @param options - `settledMs` (tests only): see ARCHIVE_SETTLED_MS.
 * @returns ended ticket ids with their creation time, end time and outcome when the row has them.
 */
export declare function archivedTickets(archiveDir: string, cache?: ArchiveCache, options?: {
    readonly settledMs?: number;
}): Map<string, ArchivedTicket>;
/**
 * List the ticket directories under the given roots and classify each against the ledger. Read-only: names only.
 * @param input - the roots to look under, the ledger, the time to stamp, the row limit and (in tests) the filesystem.
 * @returns the view: every root with what it held, counts over all rows, and the rows sorted by path up to the limit.
 */
export declare function ticketDirsView(input: {
    readonly roots: Iterable<string>;
    readonly ledger: ReadonlyMap<string, TicketLedgerEntry>;
    readonly now: string;
    readonly limit: number;
    readonly fs?: TicketDirsFs;
}): TicketDirsView;
