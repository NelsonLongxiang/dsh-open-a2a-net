/**
 * #1420 (docs/design/superagent-ticket-dirs.md): how the host writes in a member's workspace. The member may change any
 * name there at any moment, a level of a path swapped for a link between two steps included, so the host never writes
 * there along a path: each step names the directory the step before it opened. Linux names an open descriptor as
 * /proc/self/fd/<fd>, macOS a directory by its device and inode as /.vol/<dev>/<ino>. Node on Windows has neither, so
 * there the host makes and writes nothing in a member's workspace (heldDirs() is false).
 */
import { type Dirent } from 'node:fs';
/** Whether the host can hold a directory open and name it, as above: Linux and macOS. */
export declare const heldDirs: () => boolean;
/** A directory the host holds open: what it makes or writes in one lands in it, whatever path leads there by then. */
export declare class HeldDir {
    private readonly fd;
    private readonly dev;
    private readonly ino;
    /** The path that names this directory whatever path leads to it (see above). */
    private readonly name;
    private constructor();
    /** Holds the directory at `path`, which the caller trusts: a workspace's real path (links above it are the host's layout). */
    static open(path: string): HeldDir | undefined;
    private static hold;
    /** The directory `entry` in this one, made first when `make` and it is missing; undefined when a link, a file or nothing stands there. */
    child(entry: string, make?: boolean): HeldDir | undefined;
    /** Writes a new file `entry` in this directory; false when something is there already or it cannot be written. */
    create(entry: string, text: string): boolean;
    /** The path that names `entry` in this directory, for a step on the entry itself: rename, rmdir and unlink follow no link there. */
    at(entry: string): string;
    /** The entries of this directory. */
    list(): Dirent[];
    /** The regular file `entry` in this directory, up to `max` bytes; undefined when it is missing, a link, not a file or larger. */
    read(entry: string, max: number): Buffer | undefined;
    /** Whether `other` is this very directory. */
    same(other: HeldDir): boolean;
    /** Whether `path` leads to this very directory with no link at its last step (lstat: a link is no directory). */
    isAt(path: string): boolean;
    close(): void;
}
/**
 * Removes everything in the held directory `dir`, never following a link: each level below is held while it is emptied,
 * then removed by its name; what cannot be held as a directory (a file, or a link: a directory swapped for one meanwhile
 * included) is removed as itself.
 * Yields to other work every few hundred entries. Throws when an entry cannot be removed; what was removed stays removed.
 */
export declare function emptyHeldDir(dir: HeldDir, removed?: {
    count: number;
}): Promise<void>;
