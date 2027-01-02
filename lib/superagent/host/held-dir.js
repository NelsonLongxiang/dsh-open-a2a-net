/**
 * #1420 (docs/design/superagent-ticket-dirs.md): how the host writes in a member's workspace. The member may change any
 * name there at any moment, a level of a path swapped for a link between two steps included, so the host never writes
 * there along a path: each step names the directory the step before it opened. Linux names an open descriptor as
 * /proc/self/fd/<fd>, macOS a directory by its device and inode as /.vol/<dev>/<ino>. Node on Windows has neither, so
 * there the host makes and writes nothing in a member's workspace (heldDirs() is false).
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
const OPEN_DIR = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/** Whether the host can hold a directory open and name it, as above: Linux and macOS. */
export const heldDirs = () => process.platform === 'linux' || process.platform === 'darwin';
const errorCode = (error) => error?.code;
/** A directory the host holds open: what it makes or writes in one lands in it, whatever path leads there by then. */
export class HeldDir {
    fd;
    dev;
    ino;
    /** The path that names this directory whatever path leads to it (see above). */
    name;
    constructor(fd, dev, ino, name) { this.fd = fd; this.dev = dev; this.ino = ino; this.name = name; }
    /** Holds the directory at `path`, which the caller trusts: a workspace's real path (links above it are the host's layout). */
    static open(path) { return heldDirs() ? HeldDir.hold(path, OPEN_DIR) : undefined; }
    static hold(path, flags) {
        let fd;
        try {
            fd = openSync(path, flags);
            const st = fstatSync(fd, { bigint: true }); // a directory: O_DIRECTORY
            const held = new HeldDir(fd, st.dev, st.ino, process.platform === 'linux' ? `/proc/self/fd/${fd}` : `/.vol/${st.dev}/${st.ino}`);
            fd = undefined;
            return held;
        }
        catch {
            return undefined;
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    /** The directory `entry` in this one, made first when `make` and it is missing; undefined when a link, a file or nothing stands there. */
    child(entry, make = false) {
        if (make)
            try {
                mkdirSync(`${this.name}/${entry}`);
            }
            catch (error) {
                if (errorCode(error) !== 'EEXIST')
                    return undefined;
            }
        return HeldDir.hold(`${this.name}/${entry}`, OPEN_DIR | NOFOLLOW);
    }
    /** Writes a new file `entry` in this directory; false when something is there already or it cannot be written. */
    create(entry, text) {
        let fd;
        try {
            fd = openSync(`${this.name}/${entry}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644); // O_EXCL: never through a link
            writeFileSync(fd, text);
            return true;
        }
        catch {
            return false;
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    /** The path that names `entry` in this directory, for a step on the entry itself: rename, rmdir and unlink follow no link there. */
    at(entry) { return `${this.name}/${entry}`; }
    /** The entries of this directory. */
    list() { return readdirSync(this.name, { withFileTypes: true }); }
    /** The regular file `entry` in this directory, up to `max` bytes; undefined when it is missing, a link, not a file or larger. */
    read(entry, max) {
        let fd;
        try {
            fd = openSync(this.at(entry), constants.O_RDONLY | NOFOLLOW);
            const st = fstatSync(fd);
            return st.isFile() && st.size <= max ? readFileSync(fd) : undefined;
        }
        catch {
            return undefined;
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    /** Whether `other` is this very directory. */
    same(other) { return other.dev === this.dev && other.ino === this.ino; }
    /** Whether `path` leads to this very directory with no link at its last step (lstat: a link is no directory). */
    isAt(path) {
        try {
            const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
            return st !== undefined && st.isDirectory() && st.dev === this.dev && st.ino === this.ino;
        }
        catch {
            return false;
        }
    }
    close() { try {
        closeSync(this.fd);
    }
    catch { /* closed already */ } }
}
const turn = () => new Promise(done => setImmediate(done));
/**
 * Removes everything in the held directory `dir`, never following a link: each level below is held while it is emptied,
 * then removed by its name; what cannot be held as a directory (a file, or a link: a directory swapped for one meanwhile
 * included) is removed as itself.
 * Yields to other work every few hundred entries. Throws when an entry cannot be removed; what was removed stays removed.
 */
export async function emptyHeldDir(dir, removed = { count: 0 }) {
    for (const item of dir.list()) {
        // A file or a link is removed as itself; anything else (a directory, or a type readdir did not give) is held first.
        const sub = item.isFile() || item.isSymbolicLink() ? undefined : dir.child(item.name);
        if (sub === undefined)
            unlinkSync(dir.at(item.name));
        else {
            try {
                await emptyHeldDir(sub, removed);
            }
            finally {
                sub.close();
            }
            rmdirSync(dir.at(item.name));
        }
        removed.count += 1;
        if (removed.count % 256 === 0)
            await turn();
    }
}
