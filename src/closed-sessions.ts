/**
 * Read-only discovery, metadata lookup, and open-window checks for closed Claude Code and Antigravity sessions.
 * Never modifies owner settings, logins, hooks, or session files.
 * @module @nelsonlongxiang/dsh-open-a2a-net/closed-sessions
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, join, posix, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export interface ClosedSession {
  /** `<harness>:<native session id>`. */
  readonly id: string
  readonly name: string
  readonly folder: string
  /** Last activity / speech timestamp in epoch milliseconds. */
  readonly at: number
}

export interface ClosedSessionMeta {
  readonly folder: string
  readonly name: string
  readonly at: number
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
}

export const CLOSED_SESSIONS_MAX = 30
const RAW_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/
const REPORTED_ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9._:-]{1,128}$/
const START_SHAPE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/
const HEAD_BYTES = 128 * 1024
const TAIL_BYTES = 64 * 1024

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
  const { error, stdout } = spawnSync('lsof', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (error !== undefined) return { ok: false, lines: [] }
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

function readClaudeHead(filePath: string): { readonly cwd?: string; readonly name?: string } {
  let fd: number | undefined
  try {
    const { size } = statSync(filePath)
    if (size <= 0) return {}
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(Math.min(size, HEAD_BYTES))
    readSync(fd, buf, 0, buf.length, 0)
    let cwd: string | undefined, title: string | undefined, firstUser: string | undefined
    for (const line of buf.toString('utf8').split('\n')) {
      const row = parseJson(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const r = row as Record<string, unknown>
      if (cwd === undefined && typeof r.cwd === 'string' && r.cwd.length > 0) cwd = r.cwd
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
    return { ...(cwd !== undefined ? { cwd } : {}), ...((title ?? firstUser) !== undefined ? { name: title ?? firstUser } : {}) }
  } catch { return {} } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

/** When it was last at work and the name it was given last: Claude Code writes both again near the end of its log. */
function readClaudeTail(filePath: string): { readonly at: number; readonly name?: string } {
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
    let latest = 0, given: string | undefined, made: string | undefined
    for (const line of lines) {
      const row = parseJson(line)
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const { timestamp, type, customTitle, aiTitle } = row as Record<string, unknown>
      const at = parseTimestampMs(timestamp)
      if (at > latest) latest = at
      if (type === 'custom-title') given ??= cleanLine(customTitle) || undefined
      if (type === 'ai-title') made ??= cleanLine(aiTitle) || undefined
    }
    const name = given ?? made
    return { at: latest, ...(name !== undefined ? { name } : {}) }
  } catch { return { at: 0 } } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

function claudeMetaOf(filePath: string, rawId: string, folder: string, mtimeMs: number, headName?: string): ClosedSessionMeta {
  const tail = readClaudeTail(filePath)
  const at = Math.max(Math.trunc(mtimeMs), tail.at) || Date.now()
  const name = cut(cleanLine(tail.name || headName || basename(folder) || rawId), 200) || rawId
  return { folder, name, at }
}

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
      const filePath = claudeLogPath(home, rawId)
      if (filePath === undefined) return undefined
      const head = readClaudeHead(filePath)
      if (typeof head.cwd !== 'string' || head.cwd.length === 0) return undefined
      let mtimeMs = 0
      try { mtimeMs = Math.trunc(statSync(filePath).mtimeMs) } catch { return undefined }
      const folder = validateFolder ? validateFolder(head.cwd) ?? head.cwd : head.cwd
      return claudeMetaOf(filePath, rawId, folder, mtimeMs, head.name)
    }
    if (harness === 'antigravity') {
      const agyDir = join(home, '.gemini', 'antigravity-cli')
      const dbPath = join(agyDir, 'conversation_summaries.db')
      const convFile = agyConvFile(agyDir, rawId)
      if (!existsSync(dbPath) || convFile === undefined) return undefined
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: unknown }>).map(c => String(c.name)))
        if (!cols.has('conversation_id')) return undefined
        const wanted = ['conversation_id', 'title', 'last_modified_time', 'last_user_input_time', 'workspace_uris', 'non_top_level', 'parent_conversation_id', 'nesting_depth'].filter(c => cols.has(c))
        const row = db.prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries WHERE conversation_id = ?`).get(rawId) as Record<string, unknown> | undefined
        if (!row) return undefined
        if (Number(row.non_top_level) === 1 || Number(row.nesting_depth) > 0) return undefined
        if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim() !== '') return undefined
        const wsPaths = parseWorkspacePaths(row.workspace_uris)
        if (wsPaths.length === 0) return undefined
        let folder: string | undefined
        if (validateFolder) {
          for (const p of wsPaths) { const real = validateFolder(p); if (real !== undefined) { folder = real; break } }
        }
        folder ??= wsPaths[0]!
        let convMtime = 0
        try { convMtime = Math.trunc(statSync(convFile).mtimeMs) } catch { /* ignore */ }
        const at = Math.max(parseTimestampMs(row.last_user_input_time), parseTimestampMs(row.last_modified_time), convMtime) || Date.now()
        const name = cut(cleanLine(row.title || basename(folder) || rawId), 200) || rawId
        return { folder, name, at }
      } catch { return undefined } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }
    return undefined
  }

  function list(home: string, opts: ClosedListOptions): ClosedSession[] {
    const harnesses = new Set(opts.harnesses)
    const held = opts.heldIds ?? new Set<string>()
    const out: ClosedSession[] = []

    if (harnesses.has('claude-code')) {
      const projectsDir = join(home, '.claude', 'projects'), open = liveClaudeIds(home, opts.ignorePids)
      if (open !== undefined && existsSync(projectsDir)) {
        const files: Array<{ rawId: string; filePath: string; mtimeMs: number }> = []
        let projEntries: import('node:fs').Dirent[] = []
        try { projEntries = readdirSync(projectsDir, { withFileTypes: true }) } catch { /* unreadable */ }
        for (const dir of projEntries) {
          if (!dir.isDirectory()) continue
          const pdir = join(projectsDir, dir.name)
          let names: string[]
          try { names = readdirSync(pdir) } catch { continue }
          for (const fn of names) {
            if (!fn.endsWith('.jsonl') || fn.startsWith('agent-')) continue
            const rawId = fn.slice(0, -6)
            if (!safeRawId(rawId) || open.has(rawId) || held.has(`claude-code:${rawId}`)) continue
            const filePath = join(pdir, fn)
            try {
              const st = statSync(filePath)
              if (st.isFile() && st.size > 0) files.push({ rawId, filePath, mtimeMs: Math.trunc(st.mtimeMs) })
            } catch { /* vanished */ }
          }
        }
        files.sort((a, b) => b.mtimeMs - a.mtimeMs)
        let added = 0
        for (const item of files.slice(0, 120)) {
          const head = readClaudeHead(item.filePath)
          if (typeof head.cwd !== 'string') continue
          const folder = opts.validateFolder(head.cwd)
          if (folder === undefined) continue
          const meta = claudeMetaOf(item.filePath, item.rawId, folder, item.mtimeMs, head.name)
          out.push({ id: `claude-code:${item.rawId}`, name: meta.name, folder: meta.folder, at: meta.at })
          if (++added >= CLOSED_SESSIONS_MAX) break
        }
      }
    }

    if (harnesses.has('antigravity')) {
      const agyDir = join(home, '.gemini', 'antigravity-cli')
      const dbPath = join(agyDir, 'conversation_summaries.db')
      if (existsSync(dbPath)) {
        const open = liveAgyIds(home, opts.ignorePids)
        if (open !== undefined) {
          let db: DatabaseSync | undefined
          let rows: Array<Record<string, unknown>> = []
          try {
            db = new DatabaseSync(dbPath, { readOnly: true })
            const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: unknown }>).map(c => String(c.name)))
            if (cols.has('conversation_id')) {
              const wanted = ['conversation_id', 'title', 'last_modified_time', 'last_user_input_time', 'workspace_uris', 'non_top_level', 'parent_conversation_id', 'nesting_depth'].filter(c => cols.has(c))
              const order = cols.has('last_modified_time') ? 'ORDER BY last_modified_time DESC' : ''
              rows = db.prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries ${order} LIMIT 120`).all() as Array<Record<string, unknown>>
            }
          } catch { rows = [] } finally {
            try { db?.close() } catch { /* ignore */ }
          }
          let added = 0
          for (const row of rows) {
            const rawId = typeof row.conversation_id === 'string' ? row.conversation_id : ''
            if (!safeRawId(rawId) || open.has(rawId) || held.has(`antigravity:${rawId}`)) continue
            if (Number(row.non_top_level) === 1 || Number(row.nesting_depth) > 0) continue
            if (typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim() !== '') continue
            const convFile = agyConvFile(agyDir, rawId)
            if (convFile === undefined) continue
            const wsPaths = parseWorkspacePaths(row.workspace_uris)
            let folder: string | undefined
            for (const p of wsPaths) {
              const inside = opts.validateFolder(p)
              if (inside !== undefined) { folder = inside; break }
            }
            if (folder === undefined) continue
            let convMtime = 0
            try { convMtime = Math.trunc(statSync(convFile).mtimeMs) } catch { /* ignore */ }
            const at = Math.max(parseTimestampMs(row.last_user_input_time), parseTimestampMs(row.last_modified_time), convMtime) || Date.now()
            const name = cut(cleanLine(row.title || basename(folder) || rawId), 200) || rawId
            out.push({ id: `antigravity:${rawId}`, name, folder, at })
            if (++added >= CLOSED_SESSIONS_MAX) break
          }
        }
      }
    }

    out.sort((a, b) => b.at - a.at)
    return out.slice(0, CLOSED_SESSIONS_MAX)
  }

  return { openIds, lookup, list }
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
    out.push({ id, name, folder, at })
  }
  out.sort((a, b) => b.at - a.at)
  return out.slice(0, CLOSED_SESSIONS_MAX)
}
