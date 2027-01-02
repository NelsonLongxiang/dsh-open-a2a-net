/**
 * Read-only discovery, metadata lookup, and open-window checks for closed Claude Code and Antigravity sessions.
 * Never modifies owner settings, logins, hooks, or session files.
 * @module @nelsonlongxiang/dsh-open-a2a-net/closed-sessions
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, join, posix, win32 } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { asksNobody } from './permission-mode.ts'

export interface ClosedSession {
  /** `<harness>:<native session id>`. */
  readonly id: string
  readonly name: string
  readonly folder: string
  /** Last activity / speech timestamp in epoch milliseconds. */
  readonly at: number
  /** Nobody was asked before a step when a person had it last in its own window. */
  readonly skipped?: true
}

export interface ClosedWindowOptions {
  /** The ones that are open, or run in no window, as the caller has just seen them. */
  readonly open: ReadonlySet<string>
  /** Only what moved after this moment. */
  readonly since: number
  /** Whether what was started in a folder is left out. */
  readonly leaves: (folder: string) => boolean
}

export interface ClosedSessionMeta {
  readonly folder: string
  readonly name: string
  readonly at: number
  readonly skipped?: true
}

export interface ClosedListOptions {
  readonly harnesses: readonly string[]
  readonly validateFolder: (folder: string) => string | undefined
  readonly heldIds?: ReadonlySet<string>
  readonly ignorePids?: ReadonlySet<number>
}

export interface ClosedSessionProbe {
  /** The sessions that programs of this harness have open on this machine, by their own ids; undefined when that cannot be told. */
  openIds(home: string, harness: string, ignorePids?: ReadonlySet<number>): ReadonlySet<string> | undefined
  /** Read real folder/name/at from disk for one native session (never trusts caller-supplied folder). */
  lookup(home: string, harness: string, rawId: string, validateFolder?: (folder: string) => string | undefined): ClosedSessionMeta | undefined
  /** List up to 30 most recent closed sessions strictly inside allowed folders, newest first. */
  list(home: string, opts: ClosedListOptions): ClosedSession[]
  /** The sessions a person had in a window of this harness that is closed now, newest first, and whether there is more to read, with the next look; undefined when it cannot be told which are open. */
  windows(home: string, harness: string, opts: ClosedWindowOptions): { readonly sessions: ClosedSession[]; readonly more: boolean } | undefined
}

export const CLOSED_SESSIONS_MAX = 30
const RAW_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/
const REPORTED_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9._:-]{1,128}$/
const START_SHAPE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/
const HEAD_BYTES = 128 * 1024
const TAIL_BYTES = 64 * 1024
/** So many logs that are not known yet are read for one look at what is closed, the newest first; those further back with the next. */
const READ_AT_ONCE = 1000
/** A file of Claude Code's that cannot be read this soon after it was written is being written. */
const WRITTEN_MS = 60_000
/** What a program started, and no person: `claude -p` and the Agent SDK. */
const ofProgram = (by: string | undefined): boolean => by?.startsWith('sdk-') === true

const cleanLine = (text: unknown): string => String(text ?? '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
const cut = (text: string, most: number): string => [...text].slice(0, most).join('')
const parseJson = (text: string): unknown => { try { return JSON.parse(text) ?? undefined } catch { return undefined } }

export function safeRawId(rawId: string): boolean {
  return RAW_ID_SHAPE.test(rawId) && rawId !== '.' && !rawId.includes('..') && !rawId.includes('/') && !rawId.includes('\\')
}

function parseTimestampMs(raw: unknown, fallback = 0): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw)
  if (typeof raw === 'string' && raw.trim() !== '') {
    const num = Number(raw)
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num)
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed)
  }
  return Math.trunc(fallback || 0)
}

/** Every process with its group and when it began, as Claude Code notes it. */
export interface RunningProcess { readonly group: number; readonly start: string }
function defaultProcesses(): Map<number, RunningProcess> | undefined {
  if (process.platform === 'win32') return undefined
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,lstart='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } })
    return new Map(out.split('\n').map(l => l.trim().split(/\s+/)).filter(w => w.length > 2).map(([pid, group, ...rest]) => [Number(pid), { group: Number(group), start: rest.join(' ') }]))
  } catch { return undefined }
}

function defaultLsof(...args: string[]): { readonly ok: boolean; readonly lines: readonly string[] } {
  const { error, signal, stdout } = spawnSync('lsof', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (error !== undefined || signal !== null) return { ok: false, lines: [] }
  return { ok: true, lines: String(stdout ?? '').split('\n') }
}

function claudeLogPath(home: string, rawId: string): string | undefined {
  if (!safeRawId(rawId)) return undefined
  const base = join(home, '.claude', 'projects')
  if (!existsSync(base)) return undefined
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const p = join(base, entry.name, `${rawId}.jsonl`)
      if (existsSync(p)) return p
    }
  } catch { /* unreadable */ }
  return undefined
}

function readClaudeHead(filePath: string): { readonly cwd?: string; readonly name?: string; readonly by?: string } {
  let fd: number | undefined
  try {
    const { size } = statSync(filePath)
    if (size <= 0) return {}
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(Math.min(size, HEAD_BYTES))
    readSync(fd, buf, 0, buf.length, 0)
    let cwd: string | undefined, title: string | undefined, firstUser: string | undefined, by: string | undefined
    for (const line of buf.toString('utf8').split('\n')) {
      const row = parseJson(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const r = row as Record<string, unknown>
      if (cwd === undefined && typeof r.cwd === 'string' && r.cwd.length > 0) cwd = r.cwd
      if (typeof r.entrypoint === 'string') by ??= r.entrypoint
      if (title === undefined && typeof r.customTitle === 'string' && r.customTitle.trim() !== '') title = r.customTitle.trim()
      if (title === undefined && r.type === 'summary' && typeof r.summary === 'string' && r.summary.trim() !== '') title = r.summary.trim()
      if (firstUser === undefined && r.type === 'user' && r.isSidechain !== true && r.isMeta !== true) {
        const msg = r.message && typeof r.message === 'object' ? (r.message as Record<string, unknown>).content : undefined
        const text = typeof msg === 'string'
          ? msg
          : Array.isArray(msg) ? msg.flatMap(p => p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && typeof (p as { text?: unknown }).text === 'string' ? [(p as { text: string }).text] : []).join(' ') : ''
        const cleaned = cleanLine(text)
        if (cleaned !== '' && !cleaned.startsWith('<')) firstUser = cut(cleaned, 80)
      }
      if (cwd !== undefined && (title !== undefined || firstUser !== undefined)) break
    }
    return { ...(cwd !== undefined ? { cwd } : {}), ...(by !== undefined ? { by } : {}), ...((title ?? firstUser) !== undefined ? { name: title ?? firstUser } : {}) }
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

/** When it was last at work, the name it was given last, where it was run last, and in what: Claude Code writes all of it again near the end of its log. */
function readClaudeTail(filePath: string): { readonly at: number; readonly name?: string; readonly cwd?: string; readonly by?: string; readonly skipped?: true } {
  let fd: number | undefined
  try {
    const { size } = statSync(filePath)
    if (size <= 0) return { at: 0 }
    fd = openSync(filePath, 'r')
    const from = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - from)
    readSync(fd, buf, 0, buf.length, from)
    const lines = buf.toString('utf8').split('\n').reverse()
    if (from > 0) lines.pop()
    let latest = 0, given: string | undefined, made: string | undefined, cwd: string | undefined, by: string | undefined
    for (const line of lines) {
      const row = parseJson(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const { timestamp, type, customTitle, aiTitle, cwd: where, entrypoint } = row as Record<string, unknown>
      const at = parseTimestampMs(timestamp)
      if (at > latest) latest = at
      if (type === 'custom-title') given ??= cleanLine(customTitle) || undefined
      if (type === 'ai-title') made ??= cleanLine(aiTitle) || undefined
      if (typeof where === 'string' && where !== '') cwd ??= where
      // Only a window writes the first of these, also when nothing was said in it. What a program did after a person leaves it theirs.
      const sign = type === 'permission-mode' ? 'cli' : entrypoint
      if (typeof sign === 'string' && (by === undefined || ofProgram(by))) by = sign
    }
    const name = given ?? made
    return { at: latest, ...(name !== undefined ? { name } : {}), ...(cwd !== undefined ? { cwd } : {}), ...(by !== undefined ? { by } : {}), ...(asksNobody(filePath) ? { skipped: true as const } : {}) }
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

/** What the log of a session tells. When it was last at work is in its rows: the file itself is written again when the window is closed, or copied. */
interface ClaudeLog { readonly folder?: string; readonly name?: string; readonly at: number; /** In what a person had it last, `cli` is a window; else the program that ran it. */ readonly by?: string; readonly skipped?: true }
/** Undefined when it cannot be read. */
function readClaudeLog(filePath: string, mtimeMs: number): ClaudeLog | undefined {
  let tail: ReturnType<typeof readClaudeTail>, head: ReturnType<typeof readClaudeHead>
  try { tail = readClaudeTail(filePath); head = readClaudeHead(filePath) } catch { return undefined }
  // A person's session stays that when a program ran it last (`claude -p --resume`, or going on with it from the owner's page).
  const folder = head.cwd ?? tail.cwd, by = ofProgram(tail.by) && head.by === 'cli' ? head.by : tail.by ?? head.by, name = tail.name ?? head.name
  return { at: tail.at || Math.trunc(mtimeMs), ...(folder !== undefined ? { folder } : {}), ...(name !== undefined ? { name } : {}), ...(by !== undefined ? { by } : {}), ...(tail.skipped ? { skipped: true } : {}) }
}
const nameOf = (name: unknown, folder: string, rawId: string): string => cut(cleanLine(name || basename(folder) || rawId), 200) || rawId

function parseWorkspacePaths(rawUris: unknown): string[] {
  if (typeof rawUris !== 'string' || rawUris.trim() === '') return []
  const parsed = parseJson(rawUris)
  const list = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : []
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string' || item === '') continue
    if (item.startsWith('file://')) {
      try { out.push(fileURLToPath(item)) } catch { /* malformed URI */ }
    } else if (posix.isAbsolute(item) || win32.isAbsolute(item)) {
      out.push(item)
    }
  }
  return out
}

interface AgyConversation { readonly rawId: string; readonly title: unknown; readonly paths: readonly string[]; readonly at: number }
/**
 * Antigravity's own list of its conversations, or one of them: only those a person began, the newest first; undefined when it cannot be read. Its folder is left as it is:
 * while no program of Antigravity's has the list open the files beside it are missing, and SQLite would make them.
 */
function agyConversations(agyDir: string, only?: string): AgyConversation[] | undefined {
  const path = join(agyDir, 'conversation_summaries.db')
  if (!existsSync(path)) return []
  let db: DatabaseSync | undefined
  try {
    const sqlite = process.getBuiltinModule('node:sqlite')
    db = new sqlite.DatabaseSync(existsSync(`${path}-wal`) && existsSync(`${path}-shm`) ? path : `${pathToFileURL(path).href}?immutable=1`, { readOnly: true })
    const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: unknown }>).map(c => String(c.name)))
    if (!cols.has('conversation_id')) return []
    const wanted = ['conversation_id', 'title', 'last_modified_time', 'last_user_input_time', 'workspace_uris'].filter(c => cols.has(c))
    const top = [...['non_top_level', 'nesting_depth'].filter(c => cols.has(c)).map(c => `COALESCE(${c}, 0) = 0`), ...(cols.has('parent_conversation_id') ? ["TRIM(COALESCE(parent_conversation_id, '')) = ''"] : []), ...(only === undefined ? [] : ['conversation_id = ?'])]
    const rows = db.prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries ${top.length > 0 ? `WHERE ${top.join(' AND ')}` : ''} ${cols.has('last_modified_time') ? 'ORDER BY last_modified_time DESC' : ''} LIMIT ${String(READ_AT_ONCE)}`).all(...(only === undefined ? [] : [only]))
    return rows.flatMap(row => {
      const rawId = String(row.conversation_id), file = safeRawId(rawId) ? agyConvFile(agyDir, rawId) : undefined
      if (file === undefined) return []
      const at = Math.max(parseTimestampMs(row.last_user_input_time), parseTimestampMs(row.last_modified_time)) || Math.trunc(statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) || Date.now()
      return [{ rawId, title: row.title, paths: parseWorkspacePaths(row.workspace_uris), at }]
    })
  } catch { return undefined } finally { try { db?.close() } catch { /* ignore */ } }
}

function agyConvFile(agyDir: string, rawId: string): string | undefined {
  const db = join(agyDir, 'conversations', `${rawId}.db`)
  if (existsSync(db)) return db
  const pb = join(agyDir, 'conversations', `${rawId}.pb`)
  return existsSync(pb) ? pb : undefined
}

/** The sessions whose lock some program holds: not one of ours, nor one that runs in the group of one of ours. */
function parseLsofLocks(lines: readonly string[], ignorePids?: ReadonlySet<number>): Set<string> {
  const openIds = new Set<string>()
  let ours = true
  for (const line of lines) {
    const what = line.slice(1)
    if (line.startsWith('p')) ours = ignorePids?.has(Number(what)) === true
    else if (line.startsWith('g')) ours ||= ignorePids?.has(Number(what)) === true
    else if (line.startsWith('n') && !ours) openIds.add(basename(what, '.lock'))
  }
  return openIds
}

export interface ProbeDeps {
  readonly processes?: () => Map<number, RunningProcess> | undefined
  readonly lsof?: (...args: string[]) => { readonly ok: boolean; readonly lines: readonly string[] }
}

/** Build a closed-session probe (injectable `ps` / `lsof` for unit tests). */
export function createClosedSessionProbe(deps: ProbeDeps = {}): ClosedSessionProbe {
  const running = deps.processes ?? defaultProcesses
  const runLsof = deps.lsof ?? defaultLsof

  function liveClaudeIds(home: string, ignorePids?: ReadonlySet<number>): Set<string> | undefined {
    const dir = join(home, '.claude', 'sessions')
    const live = new Set<string>()
    if (!existsSync(dir)) return live
    let names: string[]
    try { names = readdirSync(dir).filter(n => n.endsWith('.json')) } catch { return undefined }
    if (names.length === 0) return live
    const all = running()
    // By a session's file alone nobody can tell a window from a program of ours.
    if (all === undefined) return undefined
    for (const name of names) {
      let file: Record<string, unknown> | undefined
      try { const v = parseJson(readFileSync(join(dir, name), 'utf8')); file = v && typeof v === 'object' ? v as Record<string, unknown> : undefined } catch { continue }
      if (typeof file?.sessionId !== 'string' || !Number.isSafeInteger(file.pid)) continue
      const pid = file.pid as number, found = all.get(pid)
      // The program over ACP runs the harness's own below it, which writes such a file as well: what is in the group of a process of ours is ours.
      if (found === undefined || ignorePids?.has(pid) || ignorePids?.has(found.group)) continue
      const start = String(file.procStart ?? '').trim().split(/\s+/).join(' ')
      if (!START_SHAPE.test(start) || found.start === start) live.add(file.sessionId)
    }
    return live
  }

  function liveAgyIds(home: string, ignorePids?: ReadonlySet<number>): Set<string> | undefined {
    const presenceDir = join(home, '.gemini', 'antigravity-cli', 'presence')
    if (!existsSync(presenceDir)) return new Set()
    let locks: string[]
    try { locks = readdirSync(presenceDir).filter(n => n.endsWith('.lock')).map(n => join(presenceDir, n)) } catch { return undefined }
    if (locks.length === 0) return new Set()
    const res = runLsof('-F', 'pgn', '--', ...locks)
    return res.ok ? parseLsofLocks(res.lines, ignorePids) : undefined
  }

  function openIds(home: string, harness: string, ignorePids?: ReadonlySet<number>): ReadonlySet<string> | undefined {
    return harness === 'claude-code' ? liveClaudeIds(home, ignorePids) : harness === 'antigravity' ? liveAgyIds(home, ignorePids) : undefined
  }

  function lookup(home: string, harness: string, rawId: string, validateFolder?: (folder: string) => string | undefined): ClosedSessionMeta | undefined {
    if (!safeRawId(rawId)) return undefined
    if (harness === 'claude-code') {
      const filePath = claudeLogPath(home, rawId), stat = filePath === undefined ? undefined : statSync(filePath, { throwIfNoEntry: false })
      if (filePath === undefined || stat === undefined) return undefined
      const log = readClaudeLog(filePath, stat.mtimeMs)
      if (log?.folder === undefined) return undefined
      const folder = validateFolder?.(log.folder) ?? log.folder
      return { folder, name: nameOf(log.name, folder, rawId), at: log.at, ...(log.skipped ? { skipped: true } : {}) }
    }
    if (harness === 'antigravity') {
      const found = agyConversations(join(home, '.gemini', 'antigravity-cli'), rawId)?.[0]
      if (found === undefined || found.paths.length === 0) return undefined
      const folder = found.paths.map(p => validateFolder?.(p)).find(p => p !== undefined) ?? found.paths[0]!
      return { folder, name: nameOf(found.title, folder, rawId), at: found.at }
    }
    return undefined
  }

  /** What the logs told, for as long as their files stay as they are. */
  const told = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly log: ClaudeLog }>()
  /** The logs of Claude Code's sessions without these, the newest file first, one of each session. `more` is called when some were not read yet: they are with the next look. */
  function* claudeLogs(home: string, without: (rawId: string) => boolean, since = 0, more = (): void => { /* a list that is asked for again */ }): Generator<ClaudeLog & { readonly rawId: string }> {
    const base = join(home, '.claude', 'projects'), files = new Map<string, { path: string; size: number; mtimeMs: number }>(), there = new Set<string>()
    for (const dir of existsSync(base) ? readdirSync(base, { withFileTypes: true }) : []) {
      if (!dir.isDirectory()) continue
      try {
        for (const name of readdirSync(join(base, dir.name))) {
          const rawId = name.slice(0, -6), path = join(base, dir.name, name)
          if (!name.endsWith('.jsonl') || name.startsWith('agent-') || !safeRawId(rawId)) continue
          there.add(path)
          const stat = without(rawId) ? undefined : statSync(path, { throwIfNoEntry: false })
          if (stat?.isFile() === true && stat.size > 0 && stat.mtimeMs > Math.max(since, files.get(rawId)?.mtimeMs ?? 0)) files.set(rawId, { path, size: stat.size, mtimeMs: stat.mtimeMs })
        }
      } catch { /* a folder that cannot be read: the sessions in the others are told of */ }
    }
    for (const path of told.keys()) if (!there.has(path)) told.delete(path)
    let read = 0
    for (const [rawId, { path, size, mtimeMs }] of [...files].sort(([, a], [, b]) => b.mtimeMs - a.mtimeMs)) {
      let known = told.get(path)
      if (known?.size !== size || known.mtimeMs !== mtimeMs) {
        if (read === READ_AT_ONCE) { more(); continue }
        const log = readClaudeLog(path, mtimeMs)
        // One that cannot be read now is tried again with the next look.
        if (log === undefined) continue
        read += 1; told.set(path, known = { size, mtimeMs, log })
      }
      yield { ...known.log, rawId }
    }
  }

  function list(home: string, opts: ClosedListOptions): ClosedSession[] {
    const out: ClosedSession[] = [], held = opts.heldIds ?? new Set<string>()
    if (opts.harnesses.includes('claude-code')) {
      const open = liveClaudeIds(home, opts.ignorePids)
      let added = 0
      if (open !== undefined) try {
        for (const { rawId, folder: where, name, at, by, skipped } of claudeLogs(home, id => open.has(id) || held.has(`claude-code:${id}`))) {
          const folder = where === undefined || ofProgram(by) ? undefined : opts.validateFolder(where)
          if (folder === undefined) continue
          out.push({ id: `claude-code:${rawId}`, name: nameOf(name, folder, rawId), folder, at, ...(skipped ? { skipped } : {}) })
          if (++added >= CLOSED_SESSIONS_MAX) break
        }
      } catch { /* a folder that cannot be read: what was found stands */ }
    }
    if (opts.harnesses.includes('antigravity')) {
      const conversations = agyConversations(join(home, '.gemini', 'antigravity-cli')) ?? [], open = conversations.length === 0 ? undefined : liveAgyIds(home, opts.ignorePids)
      let added = 0
      if (open !== undefined) for (const { rawId, title, paths, at } of conversations) {
        const folder = open.has(rawId) || held.has(`antigravity:${rawId}`) ? undefined : paths.map(p => opts.validateFolder(p)).find(p => p !== undefined)
        if (folder === undefined) continue
        out.push({ id: `antigravity:${rawId}`, name: nameOf(title, folder, rawId), folder, at })
        if (++added >= CLOSED_SESSIONS_MAX) break
      }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, CLOSED_SESSIONS_MAX)
  }

  /** The ids that Claude Code keeps a file of: open, or ended without a word, and then told of as such; undefined while one is being written. */
  function filedClaudeIds(home: string): Set<string> | undefined {
    const dir = join(home, '.claude', 'sessions'), ids = new Set<string>()
    for (const name of readdirSync(dir).filter(n => n.endsWith('.json'))) {
      const stat = statSync(join(dir, name), { throwIfNoEntry: false })
      if (stat === undefined) continue
      const id = (parseJson(readFileSync(join(dir, name), 'utf8')) as { sessionId?: unknown } | undefined)?.sessionId
      if (typeof id === 'string') ids.add(id); else if (Date.now() - stat.mtimeMs < WRITTEN_MS) return undefined
    }
    return ids
  }

  function windows(home: string, harness: string, { open, since, leaves }: ClosedWindowOptions): { sessions: ClosedSession[]; more: boolean } | undefined {
    let more = false
    const out: ClosedSession[] = [], isOpen = (rawId: string): boolean => open.has(`${harness}:${rawId}`)
    const add = (rawId: string, name: unknown, folder: string, at: number, skipped?: true): void => { if (at > since) out.push({ id: `${harness}:${rawId}`, name: nameOf(name, folder, rawId), folder, at, ...(skipped ? { skipped } : {}) }) }
    try {
      if (harness === 'claude-code') {
        const filed = filedClaudeIds(home)
        if (filed === undefined) return undefined
        for (const { rawId, folder, name, at, by, skipped } of claudeLogs(home, id => isOpen(id) || filed.has(id), since, () => { more = true })) if (by === 'cli' && folder !== undefined && !leaves(folder)) add(rawId, name, folder, at, skipped)
      } else if (harness === 'antigravity') {
        const agyDir = join(home, '.gemini', 'antigravity-cli'), conversations = agyConversations(agyDir)
        if (conversations === undefined) return undefined
        for (const { rawId, title, paths, at } of conversations) {
          const log = join(agyDir, 'brain', rawId, '.system_generated', 'logs', 'transcript_full.jsonl')
          if (!isOpen(rawId) && paths.length > 0 && !paths.some(leaves) && existsSync(log)) add(rawId, title, paths[0]!, at)
        }
      }
    } catch { return undefined }
    return { sessions: out.sort((a, b) => b.at - a.at).slice(0, CLOSED_SESSIONS_MAX), more }
  }

  return { openIds, lookup, list, windows }
}

export const DEFAULT_CLOSED_PROBE: ClosedSessionProbe = createClosedSessionProbe()

/** Parse and bound `closed` from a machine report (`[{ id, name, folder, at }]`, max 30, newest first). */
export function readClosedSessions(raw: unknown): ClosedSession[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ClosedSession[] = []
  const seen = new Set<string>()
  const isAbsFolder = (v: unknown): v is string =>
    typeof v === 'string' && v.length > 0 && v.length <= 1024 && !v.includes('\0') && !/[\r\n]/.test(v) && (posix.isAbsolute(v) || win32.isAbsolute(v))
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    const id = r.id
    const name = cleanLine(r.name)
    const folder = r.folder
    const at = r.at
    if (typeof id !== 'string' || !REPORTED_ID_SHAPE.test(id) || seen.has(id)) continue
    if (name === '' || [...name].length > 200) continue
    if (!isAbsFolder(folder)) continue
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) continue
    seen.add(id)
    out.push({ id, name, folder, at, ...(r.skipped === true ? { skipped: true } : {}) })
  }
  out.sort((a, b) => b.at - a.at)
  return out.slice(0, CLOSED_SESSIONS_MAX)
}
