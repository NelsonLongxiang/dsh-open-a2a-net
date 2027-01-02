/**
 * What the sessions of this machine's harnesses are doing, for the owner's list of sessions (GET /__dsh_a2a/user/sessions) at
 * a host: one row per running session, and one of each whose window was closed lately. One entry of HARNESSES, at the end, is all a harness needs here.
 *
 * Claude Code keeps a small file per running session (~/.claude/sessions/<pid>.json) and a log of each session
 * (~/.claude/projects/<folder>/<session id>.jsonl). Antigravity's CLI keeps a log of each conversation, a step to a line,
 * and holds a lock file open for each one that is open (both in ~/.gemini/antigravity-cli). None of it is documented. It is
 * read and never written, and what is missing in it is left out of the row.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { asksNobody } from '../lib/permission-mode.js'
import { harnessId } from './harness.mjs'

const SAID_MAX = 2000
/** Of one that is closed only so much: thirty of them go with every report. */
const SAID_CLOSED = 300
/** How far back a log is read for the last words: nearly always they stand in the first piece. */
const PIECES = [256 * 1024, 4 * 1024 * 1024]
const cut = (text, most) => [...text].slice(0, most).join('')
const json = text => { try { return JSON.parse(text) ?? undefined } catch { return undefined } }
const read = path => { try { return json(readFileSync(path, 'utf8')) } catch { return undefined } }

// What a session waits for its owner to decide. It hangs this up itself (`a2a-net waiting`), in a file of its own on this machine.
const waitingFile = (home, id) => join(home, '.a2a', 'waiting', `${id.replace(':', '-')}.json`)
export const waitingOf = (home, id) => { const rows = read(waitingFile(home, id)); return Array.isArray(rows) ? rows : [] }
export function keepWaiting(home, id, rows) {
  const path = waitingFile(home, id)
  if (rows.length === 0) { rmSync(path, { force: true }); return }
  mkdirSync(join(home, '.a2a', 'waiting'), { recursive: true, mode: 0o700 })
  writeFileSync(`${path}.tmp`, JSON.stringify(rows), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

/** A start as `ps` tells it and Claude Code writes it down: `Tue Dec 22 06:23:28 2026`, in UTC. */
const START = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/
/** The start of each process: a number alone may have gone to another process. Undefined where `ps` cannot tell. */
function processStarts() {
  if (process.platform === 'win32') return undefined
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,lstart='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } })
    return new Map(out.split('\n').map(line => line.trim().split(/\s+/)).filter(words => words.length > 1).map(([pid, ...start]) => [Number(pid), start.join(' ')]))
  } catch { return undefined }
}

/** Whether there is a process of this number. One that belongs to somebody else cannot be asked, and is there. */
export const isThere = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

/** What Claude Code itself says of a session: its `status`, since when, and the process it runs in. */
export function claudeCodeState(home, sessionId) {
  const dir = join(home, '.claude', 'sessions')
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => read(join(dir, name))).filter(file => file?.sessionId === sessionId)
    .sort((a, b) => (b.statusUpdatedAt ?? 0) - (a.statusUpdatedAt ?? 0))[0]
}

/** The user-pinned title Claude Code wrote for this process and session, or undefined. */
export function claudeCodeTitle(home, pid, sessionId) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const dir = join(home, '.claude', 'sessions')
  const match = file => file?.pid === pid && file?.sessionId === sessionId && file?.nameSource === 'user' && typeof file?.name === 'string' ? file.name : undefined
  const direct = match(read(join(dir, `${String(pid)}.json`)))
  if (direct !== undefined) return direct
  if (!existsSync(dir)) return undefined
  for (const name of readdirSync(dir)) if (name.endsWith('.json')) { const found = match(read(join(dir, name))); if (found !== undefined) return found }
  return undefined
}

/** The log of a session. It lies in the folder of the project the session was started in. */
export function claudeCodeLog(home, sessionId) {
  const projects = join(home, '.claude', 'projects')
  return (existsSync(projects) ? readdirSync(projects) : []).map(name => join(projects, name, `${sessionId}.jsonl`)).find(path => existsSync(path))
}

/** What a session itself says in a row of its log: not what one of its helpers does. */
const wordsOf = row => (row?.type === 'assistant' && row.isSidechain !== true && Array.isArray(row.message?.content) ? row.message.content : []).flatMap(part => part?.type === 'text' ? [part.text] : []).join('\n').trim()

/** What a row of a log tells: when it was written, what the session says in it, how the session stands after it, and until when, where a limit was reached. */
const claudeCodeTells = row => ({
  at: Date.parse(row.timestamp), text: wordsOf(row),
  ...(row.type === 'assistant' && row.isSidechain !== true ? { stands: row.isApiErrorMessage === true ? String(row.error) : 'said', until: Math.trunc(Number(row.quotaLimits?.resetsAt) * 1000) } : {}),
})

/** Where a session first said something from a place in its log on: the number a page of events has for those words. */
function wordsFrom(path, from, tells) {
  const file = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(Math.max(0, Math.min(PIECES[1], fstatSync(file).size - from)))
    readSync(file, bytes, 0, bytes.length, from)
    for (let at = 0, end; (end = bytes.indexOf('\n', at)) >= 0; at = end + 1) if (tells(json(bytes.toString('utf8', at, end)) ?? {}).text !== '') return from + at
    return undefined
  } finally { closeSync(file) }
}

/** The rows of these lines, one after the other: they are not all held at once. */
function* rowsOf(lines) { for (const line of lines) { const row = json(line); if (row !== undefined) yield row } }
/** The rows at the end of a log, the newest first, in a piece of each length of {@link PIECES}; `all`: there is nothing before them. */
function* lastRows(path) {
  const { size } = statSync(path), file = openSync(path, 'r')
  try {
    for (const most of PIECES) {
      const from = Math.max(0, size - most), bytes = Buffer.alloc(size - from)
      readSync(file, bytes, 0, bytes.length, from)
      const lines = bytes.toString('utf8').split('\n').reverse()
      if (from > 0) lines.pop()
      yield { rows: rowsOf(lines), all: from === 0 }
      if (from === 0) return
    }
  } finally { closeSync(file) }
}

/** From the end of a session's log: when something last happened, what was said last, how the session stands, and when what it does was asked for. */
function endOfLog(path, tells) {
  const found = {}
  for (const { rows } of lastRows(path)) {
    for (const row of rows) {
      const { at, text, stands, until, begins } = tells(row)
      if (at > 0) found.at ??= at
      if (begins) found.began ??= at
      if (found.stands === undefined && stands !== undefined) Object.assign(found, { stands, ...(until > 0 ? { until } : {}) })
      if (text !== '' && at > 0) found.said ??= { text: cut(text, SAID_MAX), at }
    }
    if (found.said !== undefined) break
  }
  return found
}

/** The end of a log, with the way to it. One that is not there or cannot be read tells nothing, and its session is on the list all the same. */
const endOf = (path, tells) => { try { return { path, ...endOfLog(path, tells) } } catch { return {} } }

/** What stands behind a turn that its user stopped, and behind a command of Claude Code's own: nothing is being answered then. */
const OVER = /^(\[Request interrupted by user|<(command-name|local-command-\w+)>)/
/** A box that asks for leave, with nothing else done in the meantime, is a stop only after so long, and is told of after so long though the session goes on beside it. */
const BOX_STOPS_MS = 2 * 60_000, BOX_TOLD_MS = 10 * 60_000

/**
 * What a session does beside a box in its window, by the end of its log. `at`: when it last did something itself. `works`: it writes its next answer, or every call of
 * its last one has begun, so that the box is one of its helpers'. `plan`: it is its own, and asks whether a plan is good.
 */
function besideBox(path) {
  let found = {}
  for (const { rows } of lastRows(path)) {
    const begun = new Set(), calls = new Map()
    let at, newest, answer
    for (const row of rows) {
      // It may stand before the call it belongs to.
      if (row.type === 'call-started') begun.add(row.toolUseId)
      if (row.isSidechain === true || (row.type !== 'assistant' && row.type !== 'user')) continue
      if (row.type === 'assistant' && row.message?.id !== (answer ??= row.message?.id)) return found
      const { content } = row.message ?? {}, parts = Array.isArray(content) ? content : [{ text: content }]
      if (newest === undefined && OVER.test(parts[0]?.text)) return { at: Date.parse(row.timestamp) }
      at ??= Date.parse(row.timestamp); newest ??= row.type
      for (const part of parts) if (part?.type === 'tool_result') begun.add(part.tool_use_id); else if (part?.type === 'tool_use') calls.set(part.id, part.name)
      const open = [...calls].filter(([id]) => !begun.has(id))
      found = { at, works: open.length === 0 && (newest === 'user' || calls.size > 0), plan: open.some(([, name]) => name === 'ExitPlanMode') }
    }
  }
  return found
}

/** How a session stands while its window asks for leave: one of its helpers may ask, and the session itself go on. `boxed`: no key may be pressed there, it would answer the box. */
function atBox(since, path, now = Date.now()) {
  let its = {}
  try { its = besideBox(path) } catch { /* its log tells nothing */ }
  if (its.plan) return { state: 'stopped', why: 'dialog' }
  return {
    boxed: true, ...(since > 0 && now - since >= BOX_TOLD_MS ? { dialogSince: Math.trunc(since) } : {}),
    ...(its.works || now - Math.max(since, its.at || 0) < BOX_STOPS_MS ? { state: 'working', since } : { state: 'stopped', why: 'dialog' }),
  }
}

/** Where a session stands, in the words of the owner's list. */
function stateOf(file, runs, { stands = 'said', until, path }) {
  if (!runs) return { state: 'stopped', why: 'exited' }
  if (file.status === 'waiting') return file.waitingFor === 'permission prompt' ? atBox(file.statusUpdatedAt, path) : { state: 'stopped', why: 'dialog' }
  if (file.status === 'busy') return { state: 'working', since: file.statusUpdatedAt }
  if (stands === 'rate_limit') return { state: 'stopped', why: 'limit', ...(until === undefined ? {} : { until }) }
  if (stands !== 'said') return { state: 'stopped', why: 'error' }
  return { state: 'idle' }
}

/** One row of the owner's list. For this machine alone are `pid`, the process in whose window the session is, and `works`, a call that tells the folder it was started in (what goes out as JSON has no calls). Antigravity's have `asks` as well, a call that tells what its window asks. */
export function rowOf(home, harness, sessionId, { pid, works, name, state: { since, ...state }, log, tells, at = 0 }) {
  const id = `${harness}:${sessionId}`, last = Math.max(log.at ?? 0, Math.trunc(Number(at)) || 0)
  const waiting = waitingOf(home, id).map(({ from, ...matter }) => ({ ...matter, seq: log.path === undefined || from === undefined ? undefined : wordsFrom(log.path, from, tells) }))
  return {
    pid, works, id, name: cut(name.trim() || sessionId, 200), harness, ...state, ...(since > 0 ? { since: Math.trunc(since) } : {}),
    ...(waiting.length > 0 ? { waiting } : {}), ...(log.said !== undefined ? { said: log.said } : {}), ...(last > 0 ? { mtimeMs: last } : {}),
  }
}

/** The row of one whose window is closed: what its log says is all there is of it. */
export function closedRow(home, { id, name, folder, at, skipped }) {
  const [harness] = id.split(':', 1), own = id.slice(harness.length + 1), { log, tells, given } = HARNESSES[harness], { at: last = at, said } = endOf(log(home, own), tells)
  return { id, name: cut(given?.(home, own) ?? name, 200), harness, state: 'stopped', why: 'exited', mute: 'exited', ...(skipped ? { skipped } : {}), works: () => folder, mtimeMs: last, ...(said === undefined ? {} : { said: { ...said, text: cut(said.text, SAID_CLOSED) } }) }
}

/** Whether a session was started in a folder of one of these names, or below one. */
export const startedIn = (cwd, names) => typeof cwd === 'string' && cwd.split(/[\\/]/).some(name => names.includes(name))

/** Recent folders used by Claude Code sessions on this machine, newest first. */
export function recentSessionFolders(home, skip = []) {
  const dir = join(home, '.claude', 'sessions')
  if (!existsSync(dir)) return []
  const items = []
  for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const file = read(join(dir, name))
    if (typeof file?.cwd === 'string' && file.cwd.length > 0 && !startedIn(file.cwd, skip)) items.push({ cwd: file.cwd, at: Number(file.statusUpdatedAt) || 0 })
  }
  items.sort((a, b) => b.at - a.at)
  return items.map(x => x.cwd)
}

/** The running sessions of Claude Code, and those whose process ended without a word; without those started in a folder named in `skip`. */
export function claudeCodeSessions(home, skip = []) {
  const dir = join(home, '.claude', 'sessions')
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter(name => name.endsWith('.json')).map(name => read(join(dir, name))).filter(file => typeof file?.sessionId === 'string' && Number.isSafeInteger(file.pid) && !startedIn(file.cwd, skip))
  const starts = processStarts()
  const runs = file => {
    const start = String(file.procStart).trim().split(/\s+/).join(' ')
    return starts === undefined || !START.test(start) ? isThere(file.pid) : starts.get(file.pid) === start
  }
  // A session resumed after its process ended has two files: the one that runs stands for it.
  const one = new Map()
  for (const file of files.sort((a, b) => Number(runs(a)) - Number(runs(b)) || (a.statusUpdatedAt ?? 0) - (b.statusUpdatedAt ?? 0))) one.set(file.sessionId, file)
  return [...one.values()].map(file => {
    const log = endOf(claudeCodeLog(home, file.sessionId), claudeCodeTells)
    return { ...rowOf(home, 'claude-code', file.sessionId, {
      // Once its list of sessions was opened Claude Code has moved this one into the background: whatever the window shows from then on is another.
      pid: file.parkedJobId === undefined ? file.pid : undefined, works: () => file.cwd,
      name: String(file.name ?? basename(String(file.cwd ?? file.sessionId))), state: stateOf(file, runs(file), log), log, tells: claudeCodeTells, at: file.statusUpdatedAt,
    }), ...(log.path !== undefined && asksNobody(log.path) ? { skipped: true } : {}) }
  })
}

const antigravity = (home, ...parts) => join(home, '.gemini', 'antigravity-cli', ...parts)
const ANTIGRAVITY_ID = /^(?!\.)(?!.*\.\.)[^\\/\0-\x1f:]{1,128}$/
const PBTXT_MAX_BYTES = 256 * 1024
const DB_MAX_BYTES = 64 * 1024 * 1024
const LOCK_MAX_BYTES = 1024 * 1024
const WIN_LOCKS_TIMEOUT_MS = 10_000
const WIN_LOCKS_TTL_MS = 60_000
const WIN_LOCKS_IDLE_TTL_MS = 600_000
const WIN_LOCKS_STALE_GRACE_MS = 120_000
const WIN_LOCKS_STDOUT_MAX = 4 * 1024 * 1024

/** The conversations that Antigravity's CLI had open in a home when that was last asked; none is kept where nobody could tell. One whose lock is not asked about may well be open. */
const openThere = new Map()
const nowOpen = (root, held, unasked) => { openThere.set(root, new Set([...held.keys(), ...unasked].map(id => `antigravity:${id}`))) }

/** Per-home cache for Windows Antigravity lock probes: `-shm` + lock-name fingerprint, 60s/10m TTL, single-flight, 2m stale grace. */
const winLockCache = new Map()

/** Verify `path` is a single-link regular file strictly inside a real directory `root`, without following symlinks or junctions. */
function regularFile(root, path, maxBytes) {
  try {
    const rootStat = lstatSync(root)
    if (!rootStat.isDirectory()) return undefined
    const rel = relative(root, path)
    if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) return undefined
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) return undefined
    if (maxBytes !== undefined && stat.size > maxBytes) return undefined
    if (realpathSync.native(path) !== join(realpathSync.native(root), rel)) return undefined
    return stat
  } catch { return undefined }
}

/** Parse a local `file:` URI into a local filesystem path, rejecting remote hosts and non-file schemes. */
function localFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return undefined
  try {
    const parsed = new URL(uri)
    if (parsed.protocol !== 'file:' || (parsed.hostname !== '' && parsed.hostname !== 'localhost')) return undefined
    // Handle Windows drive URIs (`file:///C:/...`) consistently even when running in simulated win32 tests on POSIX.
    if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(parsed.pathname)) {
      return decodeURIComponent(parsed.pathname.slice(1)).replace(/\//g, '\\')
    }
    return fileURLToPath(parsed)
  } catch { return undefined }
}

/** Tail-bounded read of a regular file (never allocates more than `maxBytes`). */
function readTail(path, maxBytes) {
  const { size } = statSync(path), file = openSync(path, 'r')
  try {
    const from = Math.max(0, size - maxBytes), bytes = Buffer.alloc(size - from)
    readSync(file, bytes, 0, bytes.length, from)
    const text = bytes.toString('utf8')
    if (from <= 0) return text
    const nl = text.indexOf('\n')
    return nl < 0 ? '' : text.slice(nl + 1)
  } finally { closeSync(file) }
}

/**
 * What is read of one of Antigravity's databases, which leaves its folder as it was; undefined when it cannot be read. While its writer has it open (`-wal` and
 * `-shm` are there) it is opened as it is, so that fresh rows are seen, otherwise with immutable=1, so that SQLite never makes either of them.
 */
function ofDatabase(root, path, read, maxBytes = undefined) {
  if (regularFile(root, path, maxBytes) === undefined) return undefined
  const beside = ['-wal', '-shm', '-journal'].filter(s => lstatSync(path + s, { throwIfNoEntry: false }) !== undefined)
  if (!beside.every(s => regularFile(root, path + s, maxBytes) !== undefined)) return undefined
  let db
  try {
    const sqlite = process.getBuiltinModule('node:sqlite'), live = beside.includes('-wal') && beside.includes('-shm')
    db = new sqlite.DatabaseSync(live ? path : `${pathToFileURL(path).href}?immutable=1`, { readOnly: true })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    return read(db)
  } catch { return undefined /* corrupt or locked: it tells nothing */ } finally { try { db?.close() } catch { /* ignore */ } }
}

/** Read-only workspace and fallback title index for Windows Antigravity sessions (`conversation_summaries.db` + `history.jsonl`). */
function antigravityMeta(home) {
  const root = antigravity(home), meta = new Map()
  const set = (id, patch) => {
    if (typeof id !== 'string' || !ANTIGRAVITY_ID.test(id)) return
    const cur = meta.get(id) ?? {}
    meta.set(id, { ...cur, ...patch })
  }
  ofDatabase(root, join(root, 'conversation_summaries.db'), db => {
    for (const row of db.prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries').all()) {
      const title = typeof row.title === 'string' ? row.title.replace(/\s+/g, ' ').trim() : ''
      let workspace
      if (typeof row.workspace_uris === 'string') {
        const uris = json(row.workspace_uris)
        if (Array.isArray(uris)) workspace = uris.map(localFileUri).find(Boolean)
      }
      set(row.conversation_id, { ...(title ? { title } : {}), ...(workspace ? { workspace } : {}) })
    }
  }, DB_MAX_BYTES)
  const histPath = join(root, 'history.jsonl')
  if (regularFile(root, histPath) !== undefined) {
    try {
      for (const line of readTail(histPath, PIECES[1]).split('\n')) {
        const row = json(line)
        if (typeof row?.conversationId !== 'string' || typeof row?.workspace !== 'string' || !row.workspace.trim()) continue
        const cur = meta.get(row.conversationId)
        if (!cur?.workspace) set(row.conversationId, { workspace: row.workspace.trim() })
      }
    } catch { /* fail soft on unreadable history */ }
  }
  return meta
}

/** The `presence/<id>.lock` files: those that are asked about, by their ids, with a sorted list of these; and the ids of the others, links say. */
function locksOf(root, dir, locks) {
  const valid = new Map(), unasked = []
  for (const name of locks) {
    const id = basename(name, '.lock'), full = join(dir, name)
    if (!ANTIGRAVITY_ID.test(id)) continue
    if (regularFile(root, full, LOCK_MAX_BYTES) !== undefined) valid.set(id, full)
    else unasked.push(id)
  }
  return { valid, names: [...valid.keys()].sort().join('\n'), unasked }
}

/** Return the currently usable held-lock map, honoring the 2-minute stale grace window after helper errors/timeouts. */
function effectiveWinHeld(entry, valid, nowMs) {
  if (entry.lastFailed && (entry.okAt === 0 || nowMs - entry.okAt > WIN_LOCKS_STALE_GRACE_MS)) {
    entry.held = new Map()
    return new Map()
  }
  const out = new Map()
  for (const [id, pid] of entry.held) if (valid.has(id)) out.set(id, pid)
  return out
}

/** Asynchronously query which validated `presence/<id>.lock` files are held open by live processes of the current Windows user; kills cleanly on timeout. */
function runWindowsLocksAsync(valid, timeoutMs = WIN_LOCKS_TIMEOUT_MS) {
  return new Promise(resolve => {
    const sysRoot = process.env.SystemRoot
    if (typeof sysRoot !== 'string' || sysRoot === '') { resolve({ ok: false, error: 'systemroot-missing' }); return }
    const ps = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = fileURLToPath(new URL('./windows-locks.ps1', import.meta.url))
    let child
    try {
      child = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', script], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      resolve({ ok: false, error: 'spawn-failed' })
      return
    }
    let settled = false, killing = false, bytes = 0
    const chunks = []
    const killClean = () => {
      if (settled || killing) return
      killing = true
      const killDirect = () => { try { child.kill('SIGKILL') } catch { /* already gone */ } }
      const taskkill = join(sysRoot, 'System32', 'taskkill.exe')
      if (child.pid && existsSync(taskkill)) {
        try {
          const tk = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          let done = false
          const after = timedOut => {
            if (done) return
            done = true
            clearTimeout(tkTimer)
            if (timedOut) { try { tk.kill('SIGKILL') } catch { /* already gone */ } }
            killDirect()
          }
          const tkTimer = setTimeout(() => after(true), 2_000)
          tkTimer.unref?.()
          tk.once('close', () => after(false))
          tk.once('error', () => after(false))
          tk.unref()
          return
        } catch { /* fall through to SIGKILL */ }
      }
      killDirect()
    }
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      killClean()
      finish({ ok: false, error: 'timeout' })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', chunk => {
      if (settled) return
      bytes += chunk.length
      if (bytes > WIN_LOCKS_STDOUT_MAX) {
        killClean()
        finish({ ok: false, error: 'stdout-limit' })
        return
      }
      chunks.push(chunk)
    })
    child.stderr?.resume()
    child.on('error', err => { finish({ ok: false, error: err && typeof err.code === 'string' ? err.code : 'spawn-error' }) })
    child.on('close', code => {
      if (code !== 0) { finish({ ok: false, error: `exit-${String(code)}` }); return }
      const parsed = json(Buffer.concat(chunks).toString('utf8').trim())
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ ok: false, error: 'malformed json' })
        return
      }
      const held = new Map()
      for (const [id, pid] of Object.entries(parsed)) {
        const n = Number(pid)
        if (valid.has(id) && Number.isSafeInteger(n) && n > 0) held.set(id, String(n))
      }
      finish({ ok: true, held })
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({ locks: [...valid.values()] }))
  })
}

export function antigravityLog(home, id) {
  if (typeof id !== 'string' || !ANTIGRAVITY_ID.test(id)) return undefined
  const root = antigravity(home)
  const path = join(root, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
  return regularFile(root, path) !== undefined ? path : undefined
}
/** An answer that calls no tool ends the turn, and so does a stop by the person. After anything else the model has the next word. */
const antigravityTells = ({ type, status, created_at: at, content, tool_calls: calls }) => {
  const asks = Array.isArray(calls) ? calls.map(call => call?.name) : []
  return {
    // A notice, of a timer or of a task that has ended, is no move by itself: out of quota they go on coming, and nobody answers them.
    at: type === 'SYSTEM_MESSAGE' ? undefined : Date.parse(at), begins: type === 'USER_INPUT', text: type === 'PLANNER_RESPONSE' && typeof content === 'string' ? content.trim() : '',
    stands: status === 'CANCELED' ? 'idle' : type === 'ERROR_MESSAGE' ? 'error' : type !== 'PLANNER_RESPONSE' ? 'working' : asks.includes('ask_question') ? 'dialog' : asks.length > 0 ? 'working' : 'idle',
  }
}
/** What the answers a person gave begin with in the row of their question. */
export const ANSWERED = /^Created At: .*\nCompleted At: .*\n(?:Duration: .*\n)?A1:/
/** The last answer of the model in a log, and the rows behind it. */
function lastAnswer(path) {
  for (const { rows, all } of lastRows(path)) {
    const later = []
    for (const row of rows) { if (row.type === 'PLANNER_RESPONSE') return { row, later }; later.push(row) }
    if (all) return undefined
  }
  return undefined
}
/**
 * What a conversation asks its user and nobody has answered yet, as the model put it; `questions` is missing where that has another shape than the one known here. A step
 * may call other tools beside the question. Each call gets its row once it is done, so the question stands until one has its answers, or until all calls have theirs.
 */
export function antigravityAsks(path) {
  let last
  try { last = lastAnswer(path) } catch { /* one that cannot be read tells nothing */ }
  const { tool_calls: calls, step_index: step, created_at: created } = last?.row ?? {}, asked = Array.isArray(calls) ? calls.find(call => call?.name === 'ask_question') : undefined
  const done = last?.later.filter(row => row.type === 'GENERIC')
  if (asked === undefined || done.length >= calls.length || last.later.some(row => row.type === 'USER_INPUT') || done.some(row => row.status === 'CANCELED' || ANSWERED.test(row.content))) return undefined
  const since = Date.parse(created), questions = Array.isArray(asked.args?.questions) ? asked.args.questions.map(one => ({ question: one?.question, options: one?.options, many: one?.is_multi_select === true })) : []
  const isText = text => typeof text === 'string' && text.trim() !== '', known = questions.length > 0 && questions.every(({ question, options }) => isText(question) && Array.isArray(options) && options.length > 0 && options.every(isText))
  return { key: `${String(step)}-${String(since)}`, since, ...(known ? { questions } : {}) }
}
/**
 * How the round of a conversation was turned away: its log has no row of that, only the conversation's own database, as its last step (of the kind 17). When, whether that
 * was for want of quota (`limit`), and until when, as its provider said it; `at` is undefined where it cannot be read. Undefined after any other step. The metadata of a step begins with its moment, as protobuf
 * writes one: 0a <length> 08 <the seconds, seven bits a byte, the lowest first>.
 */
function antigravityRefused(home, id) {
  const root = antigravity(home)
  const last = ofDatabase(root, join(root, 'conversations', `${id}.db`), db => db.prepare('SELECT metadata, step_payload FROM steps WHERE step_type = 17 AND idx = (SELECT max(idx) FROM steps)').get())
  if (last === undefined) return undefined
  const made = last.metadata
  let at, n = 3
  if (made?.[0] === 0x0a && made[2] === 0x08) { at = 0; do at += (made[n] & 127) * 128 ** (n - 3) * 1000; while (made[n++] > 127); if (n > made.length) at = undefined }
  const told = Buffer.from(last.step_payload ?? '').toString('latin1'), until = Date.parse(/"quotaResetTimeStamp": *"([^"]{1,40})"/.exec(told)?.[1])
  return { at, limit: told.includes('RESOURCE_EXHAUSTED'), ...(until > 0 ? { until } : {}) }
}
/** It tries again by itself after an error, mostly within seconds: an error that is still the last word after this long is the end. */
const TRIES_AGAIN_MS = 2 * 60_000
/** It ends with an error of its own when one of the files is held by nobody, and tells the rest. Where there is no `lsof`, or it was broken off, nobody can tell which are open. */
const lsof = (...args) => { const { error, signal, stdout } = spawnSync('lsof', args, { encoding: 'utf8' }); if (error ?? signal) throw error ?? new Error(`lsof was ended by ${signal}`); return stdout.split('\n') }
/** The folder a process runs in. */
const cwdOf = pid => lsof('-a', '-d', 'cwd', '-p', pid, '-F', 'n').find(line => line.startsWith('n'))?.slice(1)
/** The title stored in Antigravity's annotation file (`title: "…"`), or undefined when absent. */
export function antigravityTitle(home, id) {
  if (typeof id !== 'string' || !ANTIGRAVITY_ID.test(id)) return undefined
  const root = antigravity(home), path = join(root, 'annotations', `${id}.pbtxt`)
  if (regularFile(root, path, PBTXT_MAX_BYTES) === undefined) return undefined
  try {
    const title = /^title:\s*("(?:[^"\\]|\\.)*")/m.exec(readFileSync(path, 'utf8'))?.[1]
    const name = title === undefined ? undefined : (json(title) ?? title.slice(1, -1)).replace(/\s+/g, ' ').trim()
    return name || undefined
  } catch { return undefined }
}
/** Basename that handles both Windows backslash and POSIX slash paths. */
const baseOf = path => typeof path === 'string' ? path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path : undefined
/** The title is in a file of its own, as `title: "…"`. Without one the folder the program runs in stands for it. */
function antigravityName(home, id, pid, meta) {
  return antigravityTitle(home, id) || meta?.title || baseOf(meta ? meta.workspace : cwdOf(pid)) || id
}
/** How long the log of a conversation was when its window showed that a turn was over of which the log tells nothing: one stopped before anything was answered. */
const overAt = new Map()
export const turnIsOver = (id, length) => { overAt.set(id, length) }
function buildAntigravityRows(home, held, skip, isWin, only) {
  if (held.size === 0) return []
  const metaMap = isWin ? antigravityMeta(home) : undefined
  const entries = typeof only === 'string'
    ? (held.has(only) ? [[only, held.get(only)]] : [])
    : [...held]
  return entries.filter(([id, by]) => {
    if (skip.length === 0) return true
    const where = isWin ? metaMap.get(id)?.workspace : cwdOf(by)
    return !startedIn(where, skip)
  }).map(([id, by]) => {
    const meta = isWin ? (metaMap.get(id) ?? {}) : undefined
    const log = endOf(antigravityLog(home, id), antigravityTells), over = overAt.has(id) && log.path !== undefined && statSync(log.path).size === overAt.get(id)
    const asks = over || log.path === undefined ? undefined : antigravityAsks(log.path)
    const refused = !over && asks === undefined && log.stands === 'working' ? antigravityRefused(home, id) : undefined, brokeAt = refused?.at ?? (log.stands === 'error' ? log.at : undefined)
    const stands = over ? 'idle' : asks !== undefined ? 'dialog' : refused?.limit === true ? 'limit' : brokeAt === undefined ? log.stands ?? 'idle' : Date.now() - brokeAt < TRIES_AGAIN_MS ? 'working' : 'error'
    const state = stands === 'working' ? { state: stands, since: log.began } : stands === 'idle' ? { state: stands } : { state: 'stopped', why: stands, ...(refused?.until === undefined ? {} : { until: refused.until }) }
    return { ...rowOf(home, 'antigravity', id, { pid: Number(by), works: isWin ? () => meta.workspace : () => cwdOf(by), name: antigravityName(home, id, by, meta), state, log, tells: antigravityTells }), ...(asks === undefined ? {} : { asks: () => asks }) }
  })
}

/**
 * The conversations that are open in Antigravity's CLI; without those started in a folder named in `skip`.
 * On Windows, lock ownership always comes from the async helper (never cleared solely because `-shm` is absent);
 * `conversation_summaries.db-shm` presence + sorted lock names drive re-probe timing (immediate on change, else 60s when
 * `-shm` is present, any lock is currently held, or the last probe failed, and 10m only when idle with `-shm` absent)
 * with single-flight deduplication, while targeted lookups (`only` or `opts.cachedOnly`) synchronously reuse the cached lock map.
 */
export function antigravitySessions(home, skip = [], only = undefined, opts = undefined) {
  const root = antigravity(home), dir = join(root, 'presence')
  const isWin = process.platform === 'win32'
  const cachedOnly = typeof only === 'string' || opts?.cachedOnly === true
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  const dirStat = rootStat?.isDirectory() ? lstatSync(dir, { throwIfNoEntry: false }) : undefined
  // In a folder that is a link nothing is looked for: nobody can tell then which are open.
  let locks = [], unread = [rootStat, dirStat].some(stat => stat?.isDirectory() === false)
  if (dirStat?.isDirectory()) {
    try { locks = readdirSync(dir).filter(name => name.endsWith('.lock')) } catch { unread = true }
  }
  if (unread || !cachedOnly) openThere.delete(root)
  const { valid, names, unasked } = locksOf(root, dir, locks)
  if (!isWin) {
    const held = new Map()
    let pid
    for (const line of valid.size === 0 ? [] : lsof('-F', 'pn', '--', ...valid.values())) {
      if (line.startsWith('p')) pid = line.slice(1)
      else if (line.startsWith('n')) held.set(basename(line, '.lock'), pid)
    }
    if (!unread) nowOpen(root, held, unasked)
    return buildAntigravityRows(home, held, skip, false, only)
  }

  const nowFn = typeof opts?.now === 'function' ? opts.now : Date.now
  const timeoutMs = typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : WIN_LOCKS_TIMEOUT_MS
  const log = typeof opts?.log === 'function' ? opts.log : undefined
  let entry = winLockCache.get(root)
  if (entry === undefined) {
    entry = { fingerprint: '', held: new Map(), okAt: 0, checkedAt: 0, lastFailed: false, loggedFail: false, gen: 0, inFlight: undefined, inFlightGen: 0 }
    winLockCache.set(root, entry)
  }
  if (valid.size === 0) {
    entry.fingerprint = ''
    entry.held = new Map()
    entry.lastFailed = false
    entry.gen += 1
    if (!unread) nowOpen(root, entry.held, unasked)
    return cachedOnly ? [] : Promise.resolve([])
  }
  if (cachedOnly) {
    return buildAntigravityRows(home, effectiveWinHeld(entry, valid, nowFn()), skip, true, only)
  }
  const shmPresent = rootStat?.isDirectory() === true && regularFile(root, join(root, 'conversation_summaries.db-shm'), DB_MAX_BYTES) !== undefined
  const fingerprint = `${shmPresent ? '1' : '0'}\n${names}`
  const ttlMs = shmPresent || entry.held.size > 0 || entry.lastFailed ? WIN_LOCKS_TTL_MS : WIN_LOCKS_IDLE_TTL_MS
  const myGen = entry.gen
  return (async () => {
    const nowMs = nowFn()
    const needsRefresh = entry.checkedAt === 0
      || fingerprint !== entry.fingerprint
      || (nowMs - entry.checkedAt >= ttlMs)
    const activeFlight = entry.inFlight !== undefined && entry.inFlightGen === entry.gen ? entry.inFlight : undefined
    if (needsRefresh || activeFlight !== undefined) {
      let flight = activeFlight
      if (flight === undefined) {
        // Wait for any superseded in-flight probe (e.g. after locks dropped to 0 and returned) before spawning a new helper.
        while (entry.inFlight !== undefined && entry.inFlightGen !== entry.gen) {
          await entry.inFlight.catch(() => {})
        }
        // If locks changed again while waiting (gen incremented), this call's `valid` snapshot is stale — do not launch a probe with it.
        if (entry.gen !== myGen) {
          return buildAntigravityRows(home, effectiveWinHeld(entry, valid, nowFn()), skip, true, only)
        }
        flight = entry.inFlight !== undefined && entry.inFlightGen === entry.gen ? entry.inFlight : undefined
      }
      if (flight === undefined) {
        const snapshotValid = valid, snapshotFp = fingerprint, gen = entry.gen
        entry.inFlightGen = gen
        flight = runWindowsLocksAsync(snapshotValid, timeoutMs).then(res => {
          if (entry.gen !== gen) return
          const doneAt = nowFn()
          entry.fingerprint = snapshotFp
          entry.checkedAt = doneAt
          if (res.ok) {
            entry.held = res.held
            entry.okAt = doneAt
            entry.lastFailed = false
            entry.loggedFail = false
          } else {
            entry.lastFailed = true
            if (!entry.loggedFail) {
              entry.loggedFail = true
              log?.(`antigravity lock check failed on Windows (${res.error}); keeping last answer up to 2m`)
            }
          }
        }).finally(() => {
          if (entry.inFlight === flight) entry.inFlight = undefined
        })
        entry.inFlight = flight
      }
      await flight
    }
    if (!entry.lastFailed) nowOpen(root, entry.held, unasked)
    return buildAntigravityRows(home, effectiveWinHeld(entry, valid, nowFn()), skip, true, only)
  })()
}

/** Indexed source factory: keeps each reader's verified path map private to one reporter instance. */
const indexed = (kind, more = {}) => ({
  indexed: true,
  ...more,
  async open() {
    const { indexedReader } = await import('../lib/reported-chats.js')
    return indexedReader(kind, startedIn)
  },
})

/**
 * Unified registry of reportable harnesses: discovery, shell id, native delivery opt-in, queue timing (`until`), what can be done in a window with the turn it is in and with its model (`ways`),
 * by the rows of a report which of its windows are open (`windows`; undefined when nobody can tell), and the name a person gave a session where its log does not have it (`given`).
 */
export const HARNESSES = {
  'claude-code': { byDefault: true, sendTo: ['win32'], untilQueued: 'step', ways: { steer: true, queue: true, stop: true, recall: true, model: true }, sessions: claudeCodeSessions, windows: (_, rows) => new Set(rows.filter(row => row.why !== 'exited').map(row => row.id)), log: claudeCodeLog, tells: claudeCodeTells, shell: 'CLAUDE_CODE_SESSION_ID' },
  antigravity: { byDefault: true, untilQueued: 'turn', ways: { steer: true, queue: true, stop: true, recall: true }, sessions: antigravitySessions, windows: home => openThere.get(antigravity(home)), given: antigravityTitle, log: antigravityLog, tells: antigravityTells, shell: 'ANTIGRAVITY_CONVERSATION_ID' },
  codex: indexed('codex', { sendTo: ['win32', 'darwin'] }),
  'pi-web': indexed('pi-web', { sendTo: ['win32', 'darwin'], untilQueued: 'turn' }),
}

/** Validate `--sources`: default sources keep existing windows first when approaching the host's report limit. */
export function reportSources(value) {
  const names = Object.keys(HARNESSES)
  if (value === undefined) return names.filter(name => HARNESSES[name].byDefault)
  const wanted = value.split(',').map(harnessId)
  if (wanted.some(name => !names.includes(name))) return undefined
  return names.filter(name => wanted.includes(name))
}

/** The CLI and the reporter must agree on which programs take native messages here. */
export const canSendTo = (name, platform = process.platform) => HARNESSES[name]?.sendTo?.includes(platform) === true

/** Validate `--send-to`: explicit opt-in for native text delivery on a subset of the selected sources. */
export function messageSources(value, sources, platform = process.platform) {
  if (value === undefined) return []
  const wanted = reportSources(value)
  if (!wanted?.length || !wanted.every(name => sources?.includes(name) && canSendTo(name, platform))) return undefined
  return wanted
}
