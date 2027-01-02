/**
 * Opt-in indexed session readers (Codex and Pi Web) for `a2a-net user report`.
 * Only local verified files are read; neither the host nor any browser names a path.
 * Only a session in the latest report can be opened, and its identity and location are rechecked on each read.
 */
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { chatReader, codexQuestion, type ChatEntry, type ChatKind } from './session-chat-log.ts'
import { plainLinesBack } from './session-events-page.ts'
import { questionLine, questionsFrom } from './owner-asks.ts'
import type { OwnerMatter, ReportedSession } from './machine-reports.ts'

type Fields = Record<string, unknown>
const object = (value: unknown): Fields => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
const parse = (text: string): Fields => { try { return object(JSON.parse(text)) } catch { return {} } }
const nameOf = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const clip = (text: string, n: number): string => [...text.slice(0, 2 * n)].slice(0, n).join('')
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const ROWS = 32, INDEX_BYTES = 16 * 1024 * 1024, TAIL_BYTES = 4 * 1024 * 1024, KEY_MOST = 200, MATTERS_MOST = 16

interface Candidate { id: string; path: string; name: string; modified: number; active?: boolean }
export interface PiServer { readonly pid: number; readonly nextPid: number; readonly port: number }
interface Live { running: Set<string>; waiting: Set<string>; servers: PiServer[] }

export interface IndexedChatReader {
  sessions(home: string, skip?: string[], only?: string): Promise<ReportedSession[]>
  /** Snapshot path from the latest report; delivery still rechecks log() against the current index. */
  reportedPath(home: string, id: string): string | undefined
  log(home: string, id: string): string | undefined
  /** The folder a reported session works in. */
  folder(id: string): string | undefined
  /** What a reported session of Codex asks its user without waiting for it. */
  asks(id: string): CodexAsks | undefined
  /** Whether a reported session asks something that its last row did not tell, or no longer asks what it told. */
  news(): boolean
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

const codex = chatReader('codex')
const short = (matters: readonly OwnerMatter[]): string => JSON.stringify(matters.map(({ key, questions }) => [key, questions!.length]))
/**
 * What Codex asked in one log and nobody has answered. It works on meanwhile and may ask again, so a question is over when it was answered, or when its user has
 * said something else since. A log is only ever written on to: what was read of it once is not read again.
 */
export class CodexAsks {
  private end = 0
  private told = ''
  /** By the call that asks: the questions the log has no answer to, whether they stand before the user yet, and which were answered or passed over from here. */
  private readonly open = new Map<string, { matter: OwnerMatter; shown: boolean; readonly over: Set<string> }>()

  constructor(private readonly root: string, readonly path: string) {}

  /** What can be answered now. */
  now(): readonly OwnerMatter[] {
    this.read()
    return [...this.open.values()].flatMap(({ matter, shown, over }) => {
      const questions = matter.questions!.filter(({ id }) => shown && !over.has(id))
      return questions.length === 0 ? [] : [{ ...matter, what: questionLine(questions), questions }]
    }).slice(-MATTERS_MOST)
  }

  /** The same, for the row of its session. */
  tell(): readonly OwnerMatter[] { const now = this.now(); this.told = short(now); return now }
  news(): boolean { return short(this.now()) !== this.told }

  /** Questions of a call were answered or passed over from here, or (`false`) were not after all. The log tells of an answer when it is taken up, and never of one passed over. */
  over(key: string, ids: readonly string[], are = true): void {
    const over = this.open.get(key)?.over
    for (const id of ids) if (are) over?.add(id); else over?.delete(id)
  }

  private read(): void {
    try {
      const { size } = lstatSync(this.path)
      if (size === this.end || !regularFile(this.root, this.path)) return
      if (size < this.end || size - this.end > TAIL_BYTES) { this.open.clear(); this.end = Math.max(0, size - TAIL_BYTES) }
      const file = openSync(this.path, 'r')
      try {
        const bytes = Buffer.allocUnsafe(size - this.end), got = readSync(file, bytes, 0, bytes.length, this.end), whole = bytes.subarray(0, got).lastIndexOf(10) + 1
        // Only these rows say something of a question; what other calls gave back is not taken apart.
        for (const line of bytes.toString('utf8', 0, whole).split('\n')) if (/"(?:UserMessage|user_message|request_user_input_async)"|\{\\"accepted\\":true\}/.test(line)) this.take(codex(parse(line)))
        this.end += whole
      } finally { closeSync(file) }
    } catch { /* gone, or not to be read now */ }
  }

  private take({ at, role, asks, accepted, replied }: ChatEntry): void {
    if (asks !== undefined) {
      const questions = questionsFrom(asks.questions.map(({ title, options }, n) => ({ id: String(n), question: title, ...(Array.isArray(options) ? { options: options.map(label => ({ label })) } : {}) })) as Parameters<typeof questionsFrom>[0])
      const what = questionLine(questions ?? [])
      if (at !== undefined && questions !== undefined && what !== '' && asks.call.trim() !== '' && asks.call.length <= KEY_MOST) this.open.set(asks.call, { matter: { what, since: at, key: asks.call, questions }, shown: false, over: new Set() })
    } else if (accepted !== undefined) {
      const one = this.open.get(accepted)
      if (one !== undefined) one.shown = true
    } else if (replied !== undefined) {
      for (const [call, one] of this.open) one.matter = { ...one.matter, questions: one.matter.questions!.filter(({ id }) => !replied.includes(call) && !replied.includes(codexQuestion(call, Number(id)))) }
    } else if (role === 'user') this.open.clear()
  }
}

/**
 * The turn Codex is in, as the end of its log tells it: its number, and whether a command `runs` in it. Undefined when it is in none. What a turn began beside the talk
 * may end long after it: its row stands in a later turn then and has the number of the earlier one. One that began further back than is read here shows by its other rows;
 * where none of those tells it either, it is the one with the number `known`, if that is given.
 */
export function codexTurn(path: string, known?: string): { readonly id: string; readonly runs: boolean } | undefined {
  const done = new Set<unknown>()
  let last: string | undefined, runs = false
  for (const { text } of plainLinesBack(path, undefined, TAIL_BYTES)) {
    if (!text.includes('"turn_id"') && !text.includes('"call_id"')) continue
    const { type, payload } = parse(text), { type: what, turn_id: turn, call_id: call, name, input, output } = object(payload)
    if (type === 'response_item' && output !== undefined) done.add(call)
    else if (type === 'response_item' && !done.has(call) && (/^(shell|shell_command|exec_command)$/.test(String(name)) || (name === 'exec' && /\btools\.exec_command\(/.test(String(input))))) runs = true
    if (typeof turn !== 'string') continue
    if (/^(task|turn)_(complete|aborted)$/.test(String(what))) return undefined
    if (/^(task|turn)_started$/.test(String(what))) return { id: turn, runs }
    if (what !== 'item_completed') last ??= turn
  }
  if (last === undefined && known !== undefined && lstatSync(path).size > TAIL_BYTES) last = known
  return last === undefined ? undefined : { id: last, runs }
}

function summary(kind: ChatKind, file: Candidate, meta: Fields, waits: readonly OwnerMatter[], live?: Live): ReportedSession {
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
    ...(why ? { why } : {}), ...(state === 'working' && since ? { since } : {}), ...(waits.length > 0 ? { waiting: waits } : {}), ...(said ? { said } : {}),
    mtimeMs: Math.max(Math.trunc(file.modified), latest?.at ?? 0, said?.at ?? 0),
  }
}

export function indexedReader(kind: ChatKind, startedIn: (cwd: string, names: string[]) => boolean): IndexedChatReader {
  const allowed = (meta: Fields, skip: string[]): boolean => !skip.length || (typeof meta.cwd === 'string' && !!meta.cwd.trim() && !startedIn(meta.cwd, skip))
  const rootOf = (home: string): string => kind === 'codex' ? join(home, '.codex') : join(home, '.pi', 'agent')
  const candidates = kind === 'codex' ? codexFiles : piFiles
  let reported = new Map<string, Candidate & { readonly asks: CodexAsks | undefined; readonly folder: string }>(), excluded: string[] = []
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
      const next: typeof reported = new Map(), result: ReportedSession[] = []
      for (const f of files.sort((a, b) => active(b) - active(a) || b.modified - a.modified)) {
        if (duplicate.has(f.id)) continue
        try {
          const meta = verified(root, kind, f)
          if (!meta || !allowed(meta, skip)) continue
          const known = reported.get(f.id), asks = kind !== 'codex' || only !== undefined ? undefined : known?.path === f.path ? known.asks : new CodexAsks(root, f.path)
          result.push(summary(kind, f, meta, asks?.tell() ?? [], live))
          next.set(f.id, { ...f, asks, folder: nameOf(meta.cwd) })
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
    folder: id => reported.get(id)?.folder,
    asks: id => reported.get(id)?.asks,
    news: () => [...reported.values()].some(({ asks }) => asks?.news()),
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
