/**
 * #1420 (docs/design/superagent-ticket-dirs.md): how the host writes in a member's workspace. The member may change any
 * name there at any moment, a level of a path swapped for a link between two steps included, so the host never writes
 * there along a path: each step names the directory the step before it opened. Linux names an open descriptor as
 * /proc/self/fd/<fd>, macOS a directory by its device and inode as /.vol/<dev>/<ino>. Node on Windows has neither, so
 * there the host makes and writes nothing in a member's workspace (heldDirs() is false).
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs'

const OPEN_DIR = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0)
const NOFOLLOW = constants.O_NOFOLLOW ?? 0

/** Whether the host can hold a directory open and name it, as above: Linux and macOS. */
export const heldDirs = (): boolean => process.platform === 'linux' || process.platform === 'darwin'

const errorCode = (error: unknown): unknown => (error as { code?: unknown } | null)?.code

/** A directory the host holds open: what it makes or writes in one lands in it, whatever path leads there by then. */
export class HeldDir {
  private readonly fd: number
  private readonly dev: bigint
  private readonly ino: bigint
  /** The path that names this directory whatever path leads to it (see above). */
  private readonly name: string
  private constructor(fd: number, dev: bigint, ino: bigint, name: string) { this.fd = fd; this.dev = dev; this.ino = ino; this.name = name }

  /** Holds the directory at `path`, which the caller trusts: a workspace's real path (links above it are the host's layout). */
  static open(path: string): HeldDir | undefined { return heldDirs() ? HeldDir.hold(path, OPEN_DIR) : undefined }

  private static hold(path: string, flags: number): HeldDir | undefined {
    let fd: number | undefined
    try {
      fd = openSync(path, flags)
      const st = fstatSync(fd, { bigint: true }) // a directory: O_DIRECTORY
      const held = new HeldDir(fd, st.dev, st.ino, process.platform === 'linux' ? `/proc/self/fd/${fd}` : `/.vol/${st.dev}/${st.ino}`)
      fd = undefined
      return held
    } catch { return undefined } finally { if (fd !== undefined) closeSync(fd) }
  }

  /** The directory `entry` in this one, made first when `make` and it is missing; undefined when a link, a file or nothing stands there. */
  child(entry: string, make = false): HeldDir | undefined {
    if (make) try { mkdirSync(`${this.name}/${entry}`) } catch (error) { if (errorCode(error) !== 'EEXIST') return undefined }
    return HeldDir.hold(`${this.name}/${entry}`, OPEN_DIR | NOFOLLOW)
  }

  /** Writes a new file `entry` in this directory; false when something is there already or it cannot be written. */
  create(entry: string, text: string): boolean {
    let fd: number | undefined
    try {
      fd = openSync(`${this.name}/${entry}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644) // O_EXCL: never through a link
      writeFileSync(fd, text)
      return true
    } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
  }

  /** Whether `path` leads to this very directory with no link at its last step (lstat: a link is no directory). */
  isAt(path: string): boolean {
    try {
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      return st !== undefined && st.isDirectory() && st.dev === this.dev && st.ino === this.ino
    } catch { return false }
  }

  close(): void { try { closeSync(this.fd) } catch { /* closed already */ } }
}
