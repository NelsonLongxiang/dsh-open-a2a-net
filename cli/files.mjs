/**
 * Files of this machine's sessions for their owner to look at from the host (`a2a-net user report --files`): what lies in the folder a session works in, and
 * a file elsewhere when the session itself named it in an answer. By the same rules as a host has for its own sessions (`lib/workspace-files.js`), with the
 * session's own log here to say what it handed over. Nothing is written but a line for each look, in `files.jsonl` in this client's folder.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { plainLinesBack } from '../lib/session-events-page.js'
import { FILE_PIECE_BYTES, FileRefusal, find, handsOver, lookInto, ofSession, openFile, partAsked } from '../lib/workspace-files.js'

/** How long somebody at the screen has to answer. */
const ASKS_MS = 10_000
/**
 * A Mac asks on its screen before a program may read what lies in some places (the folders Downloads and Documents, another disk), and holds the program up until
 * somebody there has answered. Everything else goes on here meanwhile: a small program of the system tries it first, and only that one waits.
 */
const heldUp = (path, folder) => process.platform !== 'darwin' ? false : new Promise(go => {
  const [program, ...args] = folder ? ['/usr/bin/find', path, '-maxdepth', '0', '-empty'] : ['/usr/bin/head', '-c', '1', path]
  const trying = spawn(program, args, { stdio: 'ignore' }), late = setTimeout(() => { trying.kill('SIGKILL'); go(true) }, ASKS_MS)
  for (const over of ['exit', 'error']) trying.on(over, () => { clearTimeout(late); go(false) })
})
const really = path => { try { return realpathSync.native(path) } catch { return path } }
/** Whether a folder is this one, or holds it. */
const holds = (folder, one) => { const way = relative(folder, one); return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way) }
/** So much of a log is looked through, back from an answer, for the places where its session stood. */
const STOOD_BYTES = 4 * 1024 * 1024
/** A folder that is told of by its whole path. */
const whole = one => typeof one === 'string' && isAbsolute(one) ? one : undefined
/** Where a session stood when it wrote a line of its log, as Claude Code notes it on each. */
const standsIn = line => { try { return whole(JSON.parse(line).cwd) } catch { return undefined } }
/**
 * Where a path may start that names no folder at its beginning: first where the session stood when it wrote the answer at this place of its log, which is the folder it
 * works in when its log does not say; then, as guesses, its folders and where it had stood before, the latest first.
 */
function* startsFrom(works, folders, log, at) {
  let told
  for (const { text } of plainLinesBack(log, at + 1, STOOD_BYTES)) {
    const stood = standsIn(text)
    if (told === undefined) { const first = stood ?? works; told = new Set([first]); yield first && really(first) }
    for (const one of [...folders, stood]) if (one !== undefined && !told.has(one)) { told.add(one); yield really(one) }
  }
}

/**
 * @param o.home - the home folder. A session that was started in it, or above it, has no folder of its own: all of it is not what a session works on.
 * @param o.folder - where this client keeps what is its own.
 * @param o.of - what a session told of has here: `{ folders, log, read }`, the folders it works in, the way to its log and the reader for that.
 */
export function filesHere({ home, folder, of }) {
  const at = really(home)
  /** What is asked for: what there is at a path, or a piece of a file. What the rules do not let out comes back as `refused`. */
  return async ({ session, file: { path, at: place, beyond: may, look, range, had, from, to, version } }) => {
    const { folders: all, log, read } = of(session), folders = all.filter(one => whole(one) !== undefined && !holds(really(one), at))
    const named = Number.isSafeInteger(place) && log !== undefined
    const handed = () => { const event = read(log, { before: place + 1, limit: 1, chars: Infinity }).events.at(-1); return event?.seq === place && handsOver(event, path) }
    try {
      const { got, beyond } = await ofSession(async (...where) => {
        const { real, stat, closed } = find(...where), first = version === undefined && (look ? stat.isDirectory() : stat.isFile() && !closed)
        if (first && await heldUp(real, look)) throw new FileRefusal(500, 'unreadable', 'that computer asks on its screen whether this program may read what lies there', { why: 'asks' })
        return await (look ? lookInto : openFile)(...where)
      }, String(path), {
        folders, from: named ? startsFrom(whole(all[0]), folders, log, place) : undefined, may: may === true, handed: named ? handed : undefined,
      })
      try {
        // The rest of a file that is being read has its line already.
        if (version === undefined) appendFileSync(join(folder, 'files.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), session, ...(look ? { look: true } : {}), file: got.absolutePath ?? join(got.folder, got.path) })}\n`, { mode: 0o600 })
        if (look) return { shown: got, beyond }
        const { fd, ...file } = got
        if (version !== undefined && version !== file.version) return {}
        const part = version === undefined ? partAsked(range, had, file) : { from, to }
        if (part === undefined) return { file, beyond }
        const bytes = Buffer.alloc(Math.max(0, Math.min(part.to - part.from, FILE_PIECE_BYTES)))
        return { file, beyond, from: part.from, data: bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, part.from)).toString('base64') }
      } finally { if (got.fd !== undefined) closeSync(got.fd) }
    } catch (error) {
      if (!(error instanceof FileRefusal)) throw error
      return { refused: { code: error.code, error: error.message, ...error.more } }
    }
  }
}
