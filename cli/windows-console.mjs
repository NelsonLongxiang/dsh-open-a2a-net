/**
 * The console that a session's own process runs in on Windows, in a window of its own or in a tab of the Windows Terminal: what it shows, and keys for it. A program
 * beside this one does that (`windows-console.ps1`), for as long as one saying takes: it needs a second or two to start, and answers within milliseconds then.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { powershell } from './windows-session.mjs'

/** So long is its first answer waited for while somebody waits for his words, and so long each that follows. */
const STARTS_MS = 10_000, ANSWERS_MS = 4_000
/** So long where consoles are looked for: the first start after the machine's own takes its time. */
const FIRST_MS = 20_000
/** After so long a console that could not be read is tried again: the machine may only have been slow. */
const AGAIN_MS = 2 * 60_000
/** Hard cap for the isolated short-lived process snapshot helper on Windows. */
export const WINDOWS_PROCS_TIMEOUT_MS = 15_000

/** Stands right behind the sign of an input box while the cursor does: before a hint of the program's own, too, which has no colour here. A sequence like those by which another terminal tells colours. */
const CURSOR = '\x1b[?25h'
const shown = ({ got, at: [row, column] = [] }) => ({ got: column === 2 ? got.split('\n').map((line, n) => n === row ? line.replace(/^[❯>]\s/, `$&${CURSOR}`) : line).join('\n') : got })

/** What was found out of the consoles of the processes that run now: whether they can be read, and when. */
const known = new Map(), keyOf = ({ pid, start }) => `${String(pid)} ${start}`

/** @returns `ask` tells `{ got }`, of a screen also the line and the cell `at` which its cursor stands, or `{ no }` with why it cannot; undefined when no answer came, and nobody knows what was done. */
function helper(limit) {
  const child = spawn(...powershell('./windows-console.ps1'), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }), asked = []
  let over = false
  const end = () => { over = true; child.kill(); for (const go of asked.splice(0)) go(undefined) }
  child.on('error', end).on('close', end); child.stdin.on('error', () => {})
  createInterface({ input: child.stdout }).on('line', line => {
    let told; try { told = JSON.parse(line) } catch { /* looked at below */ }
    // After anything else nobody can tell which question the next line belongs to.
    if (typeof (told?.got ?? told?.no) === 'string') asked.shift()?.(told); else end()
  })
  return {
    ask: ({ pid, start }, text) => new Promise(go => {
      if (over) { go(undefined); return }
      // One that comes too late would be taken for the next one's: after that it is not asked any more.
      const late = setTimeout(end, limit); limit = ANSWERS_MS
      asked.push(told => { clearTimeout(late); go(told) })
      child.stdin.write(`${JSON.stringify({ pid, start, text })}\n`)
    }),
    close: () => { child.stdin.end() },
  }
}

/**
 * Sample Windows `(pid, ppid, name, mib)` in its own short-lived hidden PowerShell process (`windows-procs.ps1`).
 * Never shares a process or queue with `consoleOf()` / `windows-console.ps1`, and on timeout kills only itself.
 */
export function windowsProcesses(timeoutMs = WINDOWS_PROCS_TIMEOUT_MS, spawnFn = spawn) {
  return new Promise(resolve => {
    let child
    try {
      child = spawnFn(...powershell('./windows-procs.ps1'), { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      resolve(undefined)
      return
    }
    const chunks = []
    let bytes = 0
    let done = false
    const finish = value => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* best-effort */ }
      finish(undefined)
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', chunk => {
      if (done) return
      bytes += chunk.length
      if (bytes > 16 * 1024 * 1024) {
        try { child.kill() } catch { /* best-effort */ }
        finish(undefined)
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => finish(undefined))
    child.on('close', code => {
      if (code !== 0) { finish(undefined); return }
      try {
        const told = JSON.parse(Buffer.concat(chunks).toString('utf8').trim())
        finish(Array.isArray(told?.procs) ? told.procs : undefined)
      } catch {
        finish(undefined)
      }
    })
  })
}

/** Opens the console of a process: `{ pid, start }`, and `start` is when it began, as its session's own record has it. */
export function consoleOf(its) {
  const one = helper(STARTS_MS)
  // Where it fails it is found out anew before the next words are taken for it.
  const tells = async text => { const told = await one.ask(its, text); if (told?.got === undefined) known.delete(keyOf(its)); return told }
  return {
    /** @returns `{ got }`, what it shows, or `{ no }`, why that cannot be read. */
    look: async () => { const told = await tells() ?? { no: 'access' }; return told.got === undefined ? told : shown(told) },
    /** @returns 'typed', or why nothing was. It throws when nobody can say whether the keys arrived. */
    type: async text => { const told = await tells(text); if (told === undefined) throw new Error('the console gave no answer'); return told.no ?? told.got },
    close: () => { one.close() },
  }
}

/** Those of these processes whose console can be read. Each is asked about once, as that does not change while it runs; one that could not be read is tried again after a while. */
export async function withConsole(all) {
  const names = new Set(all.map(keyOf))
  for (const key of known.keys()) if (!names.has(key)) known.delete(key)
  const fresh = all.filter(its => { const last = known.get(keyOf(its)); return last === undefined || (!last.reads && Date.now() - last.at >= AGAIN_MS) })
  let one, silent = 0
  for (const its of fresh) {
    // One console that gives no answer does not take the others with it: they are asked over another helper. After two of them there is no more waiting this time.
    const told = silent < 2 ? await (one ??= helper(FIRST_MS)).ask(its) : undefined
    known.set(keyOf(its), { reads: told?.got !== undefined, at: Date.now() })
    if (told === undefined) { silent += 1; one = undefined }
  }
  one?.close()
  return all.filter(its => known.get(keyOf(its))?.reads === true)
}
