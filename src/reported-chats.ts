/**
 * Opt-in indexed session readers (Codex and Pi Web) for `a2a-net user report`.
 * Only local verified files are read; neither the host nor any browser names a path.
 * Only a session in the latest report can be opened, and its identity and location are rechecked on each read.
 */
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { chatReader, type ChatEntry, type ChatKind } from './session-chat-log.ts'
import { plainLinesBack } from './session-events-page.ts'
import type { ReportedSession } from './machine-reports.ts'

type Fields = Record<string, unknown>
const object = (value: unknown): Fields => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
const parse = (text: string): Fields => { try { return object(JSON.parse(text)) } catch { return {} } }
const nameOf = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const clip = (text: string, n: number): string => [...text.slice(0, 2 * n)].slice(0, n).join('')
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const ROWS = 32, INDEX_BYTES = 16 * 1024 * 1024, TAIL_BYTES = 4 * 1024 * 1024

interface Candidate { id: string; path: string; name: string; modified: number; active?: boolean }
export interface PiServer { readonly pid: number; readonly nextPid: number; readonly port: number }
interface Live { running: Set<string>; waiting: Set<string>; servers: PiServer[] }

export interface IndexedChatReader {
  sessions(home: string, skip?: string[], only?: string): Promise<ReportedSession[]>
  /** Snapshot path from the latest report; delivery still rechecks log() against the current index. */
  reportedPath(home: string, id: string): string | undefined
  log(home: string, id: string): string | undefined
  /** Local loopback server info for Pi Web, never included in the machine report. */
  piServer(home: string): PiServer | undefined
}

/** Verify that `path` is a single-link regular file strictly inside `root`, without following symlinks. */
export function regularFile(root: string, path: string): Stats | undefined {
  const rel = relative(root, path)
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..') || realpathSync.native(path) !== join(realpathSync.native(root), rel)) return undefined
  const stat = lstatSync(path)
  return stat.isFile() && stat.nlink === 1 ? stat : undefined
}

function textFile(root: string, path: string): string {
  const stat = regularFile(root, path)
  if (!stat || stat.size > INDEX_BYTES) throw Error('unreadable index')
  return readFileSync(path, 'utf8')
}

function names(path: string): string[] {
  try { return lstatSync(path).isDirectory() ? readdirSync(path) : [] } catch { return [] }
}

function header(path: string): Fields {
  const file = openSync(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(256 * 1024), n = readSync(file, buf, 0, buf.length, 0)
    const end = buf.subarray(0, n).indexOf(10)
    return parse(buf.toString('utf8', 0, end < 0 ? n : end))
  } finally { closeSync(file) }
}

/** Filter Codex rollouts against `state_5.sqlite` when present; never open a path supplied by the database. */
function currentCodexFiles(root: string, files: Candidate[]): Candidate[] {
  const state = join(root, 'state_5.sqlite')
  if (!lstatSync(state, { throwIfNoEntry: false })) {
    const newest = new Map<string, Candidate>()
    for (const file of files) {
      const previous = newest.get(file.id)
      if (!previous || basename(file.path) > basename(previous.path)) newest.set(file.id, file)
    }
    return [...newest.values()]
  }
  let db: DatabaseSync | undefined
  try {
    if (!regularFile(root, state)) throw Error('invalid codex state database')
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const path = state + suffix
      if (lstatSync(path, { throwIfNoEntry: false }) && !regularFile(root, path)) throw Error('invalid codex state database')
    }
    const sqlite = process.getBuiltinModule('node:sqlite')
    db = new sqlite.DatabaseSync(state, { readOnly: true })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const current = db.prepare('SELECT rollout_path FROM threads WHERE id = ? AND archived = 0')
    return files.filter(file => {
      const path = current.get(file.id)?.rollout_path
      return typeof path === 'string' && isAbsolute(path) && toNamespacedPath(path) === toNamespacedPath(file.path)
    })
  } finally { db?.close() }
}

/** Discover non-archived Codex sessions from `session_index.jsonl` and `thread-writer-locks/`. */
function codexFiles(root: string): Candidate[] {
  const titles = new Map<string, string>()
  try {
    for (const line of textFile(root, join(root, 'session_index.jsonl')).split('\n')) {
      const { id, thread_name: title } = parse(line)
      if (typeof id === 'string' && UUID.test(id)) titles.set(id, nameOf(title))
    }
  } catch { /* a new session may have no index yet */ }
  const locks = new Set(names(join(root, 'thread-writer-locks')).filter(n => n.endsWith('.lock')).map(n => n.slice(0, -5)))
  if (titles.size === 0 && locks.size === 0) return []
  const found: Candidate[] = []
  const scan = (dir: string, depth: number) => {
    for (const name of names(dir)) {
      const path = join(dir, name)
      if (depth < 3) {
        if ((depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(name)) scan(path, depth + 1)
        continue
      }
      const [, id, part] = /^rollout-(?:[^_]+-)?([a-f0-9-]{36})(?:_([a-f0-9-]{36}))?\.jsonl$/i.exec(name) ?? []
      if (!id || !UUID.test(id) || (part && !UUID.test(part)) || (!locks.has(id) && !titles.has(id))) continue
      try {
        const stat = regularFile(root, path)
        if (stat) found.push({ id, name: titles.get(id) ?? '', path, modified: stat.mtimeMs, active: locks.has(id) })
      } catch { /* moved to archived_sessions */ }
    }
  }
  scan(join(root, 'sessions'), 0)
  return currentCodexFiles(root, found)
}

/** Discover non-archived sessions present in Pi Web's sidebar index. */
function piFiles(root: string): Candidate[] {
  const pathIndex = join(root, 'pi-web-session-index.json')
  if (!lstatSync(pathIndex, { throwIfNoEntry: false })) return []
  let hidden: Fields = {}
  const state = join(root, 'pi-web-session-state.json')
  if (lstatSync(state, { throwIfNoEntry: false })) {
    const flags = parse(textFile(root, state))
    if (!flags.sessions || typeof flags.sessions !== 'object' || Array.isArray(flags.sessions)) return []
    hidden = object(flags.sessions)
  }
  const index = parse(textFile(root, pathIndex))
  const found: Candidate[] = []
  for (const [path, value] of Object.entries(object(index.entries))) {
    const info = object(object(value).info), id = info.id
    if (typeof id !== 'string' || !UUID.test(id) || object(hidden[id]).archivedAt || info.path !== path ||
      !isAbsolute(path) || resolve(path) !== path || dirname(dirname(path)) !== join(root, 'sessions') || !basename(path).endsWith(`_${id}.jsonl`)) continue
    try {
      const stat = regularFile(root, path)
      if (stat) found.push({ id, path, name: nameOf(info.name), modified: stat.mtimeMs })
    } catch { /* removed since Pi Web last refreshed its index */ }
  }
  return found
}

/** Poll local Pi Web loopback endpoints for currently running and awaiting-input session ids. */
async function piLive(root: string): Promise<Live | undefined> {
  const run = join(root, 'pi-web-run'), live: Live = { running: new Set(), waiting: new Set(), servers: [] }
  let reached = false
  await Promise.all(names(run).filter(n => /^\d+\.json$/.test(n)).slice(0, 4).map(async name => {
    try {
      const { pid, port, nextPid } = parse(textFile(root, join(run, name)))
      if (typeof pid !== 'number' || pid < 1 || !Number.isSafeInteger(pid) || name !== `${pid}.json` ||
          typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return
      process.kill(pid, 0)
      const res = await fetch(`http://127.0.0.1:${port}/api/agent/running`, { redirect: 'error', signal: AbortSignal.timeout(1200) })
      if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('application/json')) { await res.body?.cancel(); return }
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body) {
        size += chunk.length
        if (size > 256 * 1024) return
        chunks.push(chunk)
      }
      const { runningSessionIds, awaitingInputSessionIds } = parse(Buffer.concat(chunks).toString('utf8'))
      if (!Array.isArray(runningSessionIds)) return
      reached = true
      if (typeof nextPid === 'number' && Number.isSafeInteger(nextPid) && nextPid > 0) live.servers.push({ pid, nextPid, port })
      for (const id of runningSessionIds) if (typeof id === 'string') live.running.add(id)
      if (Array.isArray(awaitingInputSessionIds)) for (const id of awaitingInputSessionIds) if (typeof id === 'string') live.waiting.add(id)
    } catch { /* offline, older version, or requires login: the local log still works */ }
  }))
  return reached ? live : undefined
}

function verified(root: string, kind: ChatKind, file: Candidate): Fields | undefined {
  if (!regularFile(root, file.path)) return
  const first = header(file.path)
  if (kind === 'pi-web') return first.type === 'session' && first.id === file.id ? first : undefined
  const meta = object(first.payload)
  if (first.type !== 'session_meta' || meta.id !== file.id || (meta.thread_source && meta.thread_source !== 'user') ||
      (meta.source && !['vscode', 'cli', 'appServer', 'app_server'].includes(String(meta.source)))) return
  return meta
}

function summary(kind: ChatKind, file: Candidate, meta: Fields, live?: Live): ReportedSession {
  const read = chatReader(kind)
  let latest: ChatEntry | undefined, since: number | undefined, said: ReportedSession['said']
  for (const { text } of plainLinesBack(file.path, undefined, TAIL_BYTES)) {
    const entry = read(parse(text))
    if (entry.state) latest ??= entry
    if (entry.started) since ??= entry.at
    if (entry.role === 'assistant' && entry.text && entry.at) said ??= { text: clip(entry.text.trim(), 2000), at: entry.at }
    if (said && latest && (latest.state !== 'working' || since)) break
  }
  const waiting = live?.waiting.has(file.id)
  const state = waiting ? 'stopped' : live?.running.has(file.id) ? 'working'
    : live && latest?.state === 'working' ? 'idle' : latest?.state ?? 'idle'
  const why = waiting ? 'dialog' : state === 'stopped' ? latest?.why : undefined
  const name = file.name || basename(nameOf(meta.cwd)) || file.id
  return {
    id: `${kind}:${file.id}`, harness: kind, name: clip(name, 200), state,
    ...(why ? { why } : {}), ...(state === 'working' && since ? { since } : {}), ...(said ? { said } : {}),
    mtimeMs: Math.max(Math.trunc(file.modified), latest?.at ?? 0, said?.at ?? 0),
  }
}

export function indexedReader(kind: ChatKind, startedIn: (cwd: string, names: string[]) => boolean): IndexedChatReader {
  const allowed = (meta: Fields, skip: string[]): boolean => !skip.length || (typeof meta.cwd === 'string' && !!meta.cwd.trim() && !startedIn(meta.cwd, skip))
  const rootOf = (home: string): string => kind === 'codex' ? join(home, '.codex') : join(home, '.pi', 'agent')
  const candidates = kind === 'codex' ? codexFiles : piFiles
  let reported = new Map<string, Candidate>(), excluded: string[] = []
  let server: PiServer | undefined
  return {
    async sessions(home, skip = [], only) {
      const root = rootOf(home)
      const live = kind === 'pi-web' ? await piLive(root) : undefined
      const files = candidates(root).filter(f => only === undefined || f.id === only)
      const seen = new Set<string>(), duplicate = new Set<string>()
      for (const { id } of files) {
        if (seen.has(id)) duplicate.add(id)
        seen.add(id)
      }
      const active = (file: Candidate): number => Number(file.active || live?.running.has(file.id) || live?.waiting.has(file.id) || false)
      const next = new Map<string, Candidate>(), result: ReportedSession[] = []
      for (const f of files.sort((a, b) => active(b) - active(a) || b.modified - a.modified)) {
        if (duplicate.has(f.id)) continue
        try {
          const meta = verified(root, kind, f)
          if (!meta || !allowed(meta, skip)) continue
          result.push(summary(kind, f, meta, live))
          next.set(f.id, f)
          if (result.length >= ROWS) break
        } catch { /* one file cannot take the others off the list */ }
      }
      if (only === undefined) {
        reported = next
        excluded = skip
        server = live?.servers.length === 1 ? live.servers[0] : undefined
      }
      return result
    },
    reportedPath(home, id) {
      const file = reported.get(id)
      if (file?.path.startsWith(rootOf(home) + sep)) return file.path
    },
    piServer(home) {
      if (!server) return
      try {
        const root = rootOf(home), { pid, nextPid, port } = server
        const current = parse(textFile(root, join(root, 'pi-web-run', `${pid}.json`)))
        if (current.pid !== pid || current.nextPid !== nextPid || current.port !== port) return
        process.kill(pid, 0)
        process.kill(nextPid, 0)
        return { ...server }
      } catch { return undefined }
    },
    log(home, id) {
      const file = reported.get(id), root = rootOf(home)
      if (!file) return
      try {
        const matches = candidates(root).filter(f => f.id === id)
        if (matches.length !== 1 || matches[0]?.path !== file.path) return
        const meta = verified(root, kind, file)
        return meta && allowed(meta, excluded) ? file.path : undefined
      } catch { return undefined }
    },
  }
}
