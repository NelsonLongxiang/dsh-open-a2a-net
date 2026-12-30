/**
 * What the sessions of this machine's harnesses are doing, for the owner's list of sessions (GET /__dsh_a2a/user/sessions) at
 * a host: one row per running session. One entry of HARNESSES, at the end, is all a harness needs here.
 *
 * Claude Code keeps a small file per running session (~/.claude/sessions/<pid>.json) and a log of each session
 * (~/.claude/projects/<folder>/<session id>.jsonl). Antigravity's CLI keeps a log of each conversation, a step to a line,
 * and holds a lock file open for each one that is open (both in ~/.gemini/antigravity-cli). None of it is documented. It is
 * read and never written, and what is missing in it is left out of the row.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { harnessId } from './harness.mjs'

const SAID_MAX = 2000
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

/** What a row of a log tells: when it was written, what the session says in it, and how the session stands after it. */
const claudeCodeTells = row => ({
  at: Date.parse(row.timestamp), text: wordsOf(row),
  ...(row.type === 'assistant' && row.isSidechain !== true ? { stands: row.isApiErrorMessage === true ? String(row.error) : 'said' } : {}),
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

/** From the end of a session's log: when something last happened, what was said last, how the session stands, and when what it does was asked for. */
function endOfLog(path, tells) {
  const found = {}
  const { size } = statSync(path), file = openSync(path, 'r')
  try {
    for (const most of PIECES) {
      const from = Math.max(0, size - most), bytes = Buffer.alloc(size - from)
      readSync(file, bytes, 0, bytes.length, from)
      const lines = bytes.toString('utf8').split('\n').reverse()
      if (from > 0) lines.pop()
      for (const line of lines) {
        const row = json(line)
        if (row === undefined) continue
        const { at, text, stands, begins } = tells(row)
        if (at > 0) found.at ??= at
        if (begins) found.began ??= at
        found.stands ??= stands
        if (text !== '' && at > 0) found.said ??= { text: cut(text, SAID_MAX), at }
      }
      if (found.said !== undefined || from === 0) break
    }
  } finally { closeSync(file) }
  return found
}

/** The end of a log, with the way to it. One that is not there or cannot be read tells nothing, and its session is on the list all the same. */
const endOf = (path, tells) => { try { return { path, ...endOfLog(path, tells) } } catch { return {} } }

/** Where a session stands, in the words of the owner's list. */
function stateOf(file, runs, stands = 'said') {
  if (!runs) return { state: 'stopped', why: 'exited' }
  if (file.status === 'waiting') return { state: 'stopped', why: 'dialog' }
  if (file.status === 'busy') return { state: 'working', since: file.statusUpdatedAt }
  if (stands !== 'said') return { state: 'stopped', why: stands === 'rate_limit' ? 'limit' : 'error' }
  return { state: 'idle' }
}

/** One row of the owner's list. For this machine alone are `pid`, the process in whose window the session is, and `works`, a call that tells the folder it was started in (what goes out as JSON has no calls). */
export function rowOf(home, harness, sessionId, { pid, works, name, state: { since, ...state }, log, tells, at = 0 }) {
  const id = `${harness}:${sessionId}`, last = Math.max(log.at ?? 0, Math.trunc(Number(at)) || 0)
  const waiting = waitingOf(home, id).map(({ from, ...matter }) => ({ ...matter, seq: log.path === undefined || from === undefined ? undefined : wordsFrom(log.path, from, tells) }))
  return {
    pid, works, id, name: cut(name.trim() || sessionId, 200), harness, ...state, ...(since > 0 ? { since: Math.trunc(since) } : {}),
    ...(waiting.length > 0 ? { waiting } : {}), ...(log.said !== undefined ? { said: log.said } : {}), ...(last > 0 ? { mtimeMs: last } : {}),
  }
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
    return rowOf(home, 'claude-code', file.sessionId, {
      // Once its list of sessions was opened Claude Code has moved this one into the background: whatever the window shows from then on is another.
      pid: file.parkedJobId === undefined ? file.pid : undefined, works: () => file.cwd,
      name: String(file.name ?? basename(String(file.cwd ?? file.sessionId))), state: stateOf(file, runs(file), log.stands), log, tells: claudeCodeTells, at: file.statusUpdatedAt,
    })
  })
}

const antigravity = (home, ...parts) => join(home, '.gemini', 'antigravity-cli', ...parts)
export function antigravityLog(home, id) {
  const path = antigravity(home, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
  return existsSync(path) ? path : undefined
}
/** An answer that calls no tool ends the turn, and so does a stop by the person. After anything else the model has the next word. */
const antigravityTells = ({ type, status, created_at: at, content, tool_calls: calls }) => {
  const asks = Array.isArray(calls) ? calls.map(call => call?.name) : []
  return {
    at: Date.parse(at), begins: type === 'USER_INPUT', text: type === 'PLANNER_RESPONSE' && typeof content === 'string' ? content.trim() : '',
    stands: status === 'CANCELED' ? 'idle' : type === 'ERROR_MESSAGE' ? 'error' : type !== 'PLANNER_RESPONSE' ? 'working' : asks.includes('ask_question') ? 'dialog' : asks.length > 0 ? 'working' : 'idle',
  }
}
/** It tries again by itself after an error, mostly within seconds: an error that is still the last word after this long is the end. */
const TRIES_AGAIN_MS = 2 * 60_000
/** It ends with an error of its own when one of the files is held by nobody, and tells the rest. Where there is no `lsof` nobody can tell which are open. */
const lsof = (...args) => { const { error, stdout } = spawnSync('lsof', args, { encoding: 'utf8' }); if (error !== undefined) throw error; return stdout.split('\n') }
/** The folder a process runs in. */
const cwdOf = pid => lsof('-a', '-d', 'cwd', '-p', pid, '-F', 'n').find(line => line.startsWith('n'))?.slice(1)
/** The title stored in Antigravity's annotation file (`title: "…"`), or undefined when absent. */
export function antigravityTitle(home, id) {
  const path = antigravity(home, 'annotations', `${id}.pbtxt`)
  if (!existsSync(path)) return undefined
  try {
    const title = /^title:\s*("(?:[^"\\]|\\.)*")/m.exec(readFileSync(path, 'utf8'))?.[1]
    const name = title === undefined ? undefined : (json(title) ?? title.slice(1, -1)).replace(/\s+/g, ' ').trim()
    return name || undefined
  } catch { return undefined }
}
/** The title is in a file of its own, as `title: "…"`. Without one the folder the program runs in stands for it. */
function antigravityName(home, id, pid) {
  return antigravityTitle(home, id) || basename(cwdOf(pid) ?? id)
}
/** How long the log of a conversation was when its window showed that a turn was over of which the log tells nothing: one stopped before anything was answered. */
const overAt = new Map()
export const turnIsOver = (id, length) => { overAt.set(id, length) }
/** The conversations that are open in Antigravity's CLI; without those started in a folder named in `skip`. */
export function antigravitySessions(home, skip = []) {
  const dir = antigravity(home, 'presence'), locks = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.lock')) : []
  const held = new Map()
  let pid
  for (const line of locks.length === 0 ? [] : lsof('-F', 'pn', '--', ...locks.map(name => join(dir, name)))) {
    if (line.startsWith('p')) pid = line.slice(1)
    else if (line.startsWith('n')) held.set(basename(line, '.lock'), pid)
  }
  return [...held].filter(([, by]) => skip.length === 0 || !startedIn(cwdOf(by), skip)).map(([id, by]) => {
    const log = endOf(antigravityLog(home, id), antigravityTells), over = overAt.has(id) && log.path !== undefined && statSync(log.path).size === overAt.get(id)
    const stands = over ? 'idle' : log.stands === 'error' && Date.now() - log.at < TRIES_AGAIN_MS ? 'working' : log.stands ?? 'idle'
    const state = stands === 'dialog' || stands === 'error' ? { state: 'stopped', why: stands } : { state: stands, ...(stands === 'working' ? { since: log.began } : {}) }
    return rowOf(home, 'antigravity', id, { pid: Number(by), works: () => cwdOf(by), name: antigravityName(home, id, by), state, log, tells: antigravityTells })
  })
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

/** Unified registry of reportable harnesses: discovery, shell id, native delivery opt-in, queue timing (`until`), and what can be done in a window with the turn it is in (`ways`). */
export const HARNESSES = {
  'claude-code': { byDefault: true, sendTo: ['win32'], untilQueued: 'step', ways: { steer: true, queue: true, stop: true, recall: true }, sessions: claudeCodeSessions, log: claudeCodeLog, tells: claudeCodeTells, shell: 'CLAUDE_CODE_SESSION_ID' },
  antigravity: { byDefault: true, untilQueued: 'turn', ways: { steer: true, queue: true, stop: true, recall: true }, sessions: antigravitySessions, log: antigravityLog, tells: antigravityTells, shell: 'ANTIGRAVITY_CONVERSATION_ID' },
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
