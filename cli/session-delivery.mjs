/**
 * Native delivery to existing sessions. Codex uses its queue and shared server on Windows and macOS. Windows also has
 * Claude Code's console or inbox, and Pi Web's loopback API.
 * Only the local scanner supplies targets; the host can name a reported id, never a path, process, executable, URL, or argument.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { codexTurn, regularFile } from '../lib/reported-chats.js'
import { chatReader } from '../lib/session-chat-log.js'
import { askCodex, askCodexStdio } from './codex-server.mjs'
import { canSendTo, HARNESSES } from './report.mjs'
import { since, until } from './say.mjs'
import { withConsole } from './windows-console.mjs'
import { runLocal, windowsSession } from './windows-session.mjs'

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const closed = { code: 'window', why: 'closed', untouched: true }
const dialog = { code: 'window', why: 'dialog', untouched: true }
const unknown = { code: 'window', why: 'unsent' }
/** The same as an answer to a stop. */
const gone = { ok: false, code: 'window', why: 'closed' }
/** Pictures come back with the words that waited behind a compaction. */
const BACK_MOST = 64 * 1024 * 1024
const waiting = row => row.why === 'dialog' || row.why === 'exited' || row.state === 'lost'

function regular(dir, file) {
  const stat = regularFile(dir, file)
  if (!stat) throw Error('invalid local file')
  return stat
}

/** What Claude Code itself wrote down of the process that runs this very session, when it is one a person speaks with. */
function registered(home, row) {
  const { pid } = row, id = row.id.slice('claude-code:'.length)
  if (!Number.isSafeInteger(pid) || pid <= 0 || !UUID.test(id)) return
  const registration = join(home, '.claude', 'sessions', pid + '.json')
  if (regular(home, registration).size > 128 * 1024) return
  const file = JSON.parse(readFileSync(registration, 'utf8'))
  if (file.pid !== pid || file.sessionId !== id || file.kind !== 'interactive' || file.parkedJobId !== undefined || !/^\d{15,20}$/.test(file.procStart)) return
  process.kill(pid, 0)
  return { id, pid, start: file.procStart, registration, file }
}
/** Those that run in a terminal of their own whose window can be typed into: what is said there is their user's own. The app and the editors have no such window. */
async function windowsOf(home, rows) {
  const found = rows.flatMap(row => { try { const its = registered(home, row); return its?.file.entrypoint === 'cli' ? [[row.id, { pid: its.pid, start: its.start }]] : [] } catch { return [] } })
  const open = new Set(await withConsole(found.map(([, its]) => its)))
  return new Map(found.filter(([, its]) => open.has(its)))
}

/** Locate and verify a running Claude Code process's local peer inbox registration on Windows. */
function inbox(home, row) {
  const { file, ...its } = registered(home, row) ?? {}, dir = join(home, '.claude', 'sessions')
  if (file === undefined || file.peerProtocol !== 1 || !/^\\\\\.\\pipe\\LOCAL\\cc-msg-[a-f0-9]{32}$/.test(file.messagingSocketPath)) return
  const keys = readdirSync(dir).filter(n => n.startsWith(its.pid + '.') && /^\d+\.[a-f0-9]{64}\.key$/.test(n))
  if (keys.length !== 1) return
  const key = join(dir, keys[0])
  if (regular(home, key).size > 16 * 1024) return
  return { ...its, pipe: file.messagingSocketPath.slice('\\\\.\\pipe\\'.length), key }
}

async function toClaude(home, reader, skip, row, target, text, helpers, current) {
  const now = reader.sessions(home, skip).find(r => r.id === row.id)
  if (!now || now.pid !== row.pid || !current()) return closed
  if (waiting(now)) return dialog
  const checked = inbox(home, now)
  if (!checked || checked.start !== target.start || checked.pipe !== target.pipe) return closed
  const path = reader.log(home, target.id)
  if (!path) return closed
  const from = regular(home, path).size
  helpers.begun(from, now)
  const sent = await windowsSession('inbox', { ...checked, text }, 5500)
  if (sent !== 'wrote') return sent === undefined ? unknown : { code: 'window', why: 'closed', untouched: true }
  const untilQueued = HARNESSES['claude-code'].untilQueued
  const deadline = Date.now() + 5200
  do {
    await pause(120)
    if (regular(home, path).size < from) return unknown
    for (const entry of helpers.since(path, from)) {
      if (entry.sessionId !== undefined && entry.sessionId !== target.id) continue
      // A window that does not ask before it acts holds back what comes from elsewhere until somebody lets it in there.
      if (entry.type === 'system' && String(entry.content).startsWith('Held peer message')) return { delivered: 'queued', until: 'click' }
      if (entry.type === 'queue-operation' && entry.operation === 'enqueue' && entry.content === text) {
        return { delivered: 'queued', ...(untilQueued ? { until: untilQueued } : {}) }
      }
      const content = entry.message?.content
      if (entry.type === 'user' && entry.origin?.kind === 'peer' && typeof content === 'string' &&
          (content === text || content.startsWith('Another Claude session sent a message:\n' + text + '\n\n'))) return { delivered: 'steered' }
    }
  } while (Date.now() < deadline)
  return unknown
}

let checkedBinary
async function codexBinary() {
  const file = process.env.A2A_CODEX_BIN, mac = process.platform === 'darwin'
  if (!file || !isAbsolute(file) || (mac ? basename(file) !== 'codex' : basename(file).toLowerCase() !== 'codex.exe')) return
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) return
  if (mac && (![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o022) || !(stat.mode & 0o111))) return
  if (checkedBinary?.path === file && checkedBinary.mtime === stat.mtimeMs && checkedBinary.ino === stat.ino) return file
  const help = await runLocal(file, ['queue', '--help'], 5000)
  if (!help?.includes('--thread') || !help.includes('--message') || !help.includes('--resume')) return
  checkedBinary = { path: file, mtime: stat.mtimeMs, ino: stat.ino }
  return file
}

const codexEnv = home => ({ ...process.env, CODEX_HOME: join(home, '.codex') })
/** On a Mac the reporter may start before sign-in. Recheck at delivery, even if a browser has already been approved. */
const codexReady = async (file, home) => process.platform !== 'darwin' ||
  await runLocal(file, ['login', 'status'], 4500, '', codexEnv(home)) !== undefined

/** Locate a verified local `codex` binary (via `A2A_CODEX_BIN`, sharing `codexBinary()`'s path/owner/mode/inode checks). */
export async function codexRenameBinary(home) {
  const file = await codexBinary()
  if (!file) return undefined
  if (home !== undefined && !await codexReady(file, home)) return undefined
  return file
}

/** Rename a Codex thread via a short-lived `codex app-server` over stdio (`thread/name/set`). Raw Codex error text is never returned. */
export async function renameCodex(home, reader, file, id, name, { ask = askCodexStdio } = {}) {
  if (!file) return { ok: false, code: 'window', why: 'off' }
  if (!await codexReady(file, home)) return { ok: false, code: 'window', why: 'closed' }
  if (!reader?.log(home, id)) return { ok: false, code: 'unknown-session' }
  const out = await ask(file, codexEnv(home), 'thread/name/set', { threadId: id, name }, 10_000)
  if (out?.result !== undefined) return { ok: true, name, shows: 'reopen' }
  if (out?.sent === true) {
    try {
      const [now] = await reader.sessions(home, [], id)
      if (now?.name === name) return { ok: true, name, shows: 'reopen' }
    } catch { /* fall through to unconfirmed */ }
    return { ok: false, code: 'rename-unconfirmed' }
  }
  return { ok: false, code: 'failed' }
}
const codexSays = chatReader('codex')
/** The sessions each reporter's Codex has open in the server its windows share, as it said last. */
const shared = new WeakMap()
/** While one of them works it is asked again with each report; at rest there is no turn to put words into, and the last answer does for a while. */
async function inServer(home, reader, file, works) {
  const last = shared.get(reader)
  if (last !== undefined && Date.now() - last.at < (works ? 15_000 : 600_000)) return last.ids
  const { data } = (await askCodex(file, codexEnv(home), 'thread/loaded/list', {}, 3_000))?.result ?? {}, ids = new Set(data)
  shared.set(reader, { at: Date.now(), ids })
  return ids
}
/** A turn that was stopped leaves Codex's line of waiting words alone, also what comes in after it, until it is told to go on. It says no when nothing waits or a turn has begun. */
const goOn = async (home, file, id) => (await askCodex(file, codexEnv(home), 'thread/queue/start', { threadId: id }, 2_500))?.result !== undefined

/** Ask Codex's shared daemon first; if no daemon is running (--no-daemon / desktop app), fall back to short-lived stdio app-server sharing the same SQLite queue store. */
async function codexQueueAsk(file, home, method, params, ms) {
  const env = codexEnv(home)
  const viaProxy = await askCodex(file, env, method, params, ms)
  if (viaProxy !== undefined) return viaProxy
  return await askCodexStdio(file, env, method, params, ms)
}

/** What waits in Codex' own line for a thread, in order (with or without the shared daemon): all of it as `{ id, key, text }`, `key` the number whoever put it there gave it; or undefined where not all can be told. */
async function codexLine(home, file, id, ask = codexQueueAsk) {
  const all = []
  for (let page = 0, cursor; page < 20; page++) {
    const { data, nextCursor } = (await ask(file, home, 'thread/queue/list', { threadId: id, ...(cursor !== undefined ? { cursor } : {}), limit: 50 }, 5_000))?.result ?? {}
    if (!Array.isArray(data)) return undefined
    for (const item of data) if (typeof item?.id === 'string') all.push({ id: item.id, key: item.clientUserMessageId, text: (Array.isArray(item.input) ? item.input : []).map(part => part?.text ?? '').join('') })
    if (typeof nextCursor !== 'string' || nextCursor === '') return all
    cursor = nextCursor
  }
  return undefined
}
/** The ids of it. */
export const listCodexQueue = async (home, file, id, { ask } = {}) => (await codexLine(home, file, id, ask))?.map(one => one.id)
/** @returns the number that words have there now; undefined when nobody knows whether they arrived. */
async function putInLine(home, file, id, text) {
  const out = await runLocal(file, ['queue', '--thread', id, '--message=' + text, '--resume'], 10500, '', codexEnv(home))
  const receipt = /^Queued message ([\da-f-]+) for thread ([\da-f-]+)\.$/i.exec(out ?? '')
  return receipt && UUID.test(receipt[1]) && receipt[2] === id ? receipt[1] : undefined
}
/** That line for what has waited for a step in vain (`codex-step.mjs`): the program is looked for anew each time, as for any other words. */
export const codexOwnLine = home => ({
  /** Puts words there under a number of ours, by which that line and then the session's log have them. @returns their number there as `{ id }`; `{}` when nobody knows whether they arrived; undefined when they did not. */
  async put(id, text, key) {
    const file = await codexBinary()
    if (file === undefined || !await codexReady(file, home)) return undefined
    const out = await codexQueueAsk(file, home, 'thread/queue/add', { threadId: id, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId: key }, 8_000), at = out?.result?.queuedSubmission?.id
    if (typeof at !== 'string') return out === undefined || out.refused !== undefined ? undefined : {}
    const start = () => askCodex(file, codexEnv(home), 'thread/queue/start', { threadId: id }, 2_500), told = await start()
    // A server that its windows share takes up the line only of a session it has open, and of one that was stopped only when it is told to.
    if (/^resume the thread/.test(told?.refused ?? '')) { await askCodex(file, codexEnv(home), 'thread/resume', { threadId: id, excludeTurns: true }, 8_000); await start() }
    return { id: at }
  },
  async list(id) { const file = await codexBinary(); return file === undefined ? undefined : await codexLine(home, file, id) },
})

/** Atomically remove one queued submission from Codex by its exact `queuedSubmissionId` (never by text). */
export async function recallCodex(home, reader, file, id, queueId, valid, { ask = codexQueueAsk } = {}) {
  if (await codexBinary() !== file || !await codexReady(file, home) || !valid()) return { ok: false, code: 'no-recall', why: 'no-server' }
  if (!reader.log(home, id)) return { ok: false, code: 'unknown-session' }
  const out = await ask(file, home, 'thread/queue/delete', { threadId: id, queuedSubmissionId: queueId }, 6_000)
  if (out?.result !== undefined && typeof out.result.deleted === 'boolean') {
    return { ok: true, recalled: out.result.deleted }
  }
  if (out?.sent === true) return { ok: false, code: 'recall-unconfirmed' }
  return { ok: false, code: 'no-recall', why: 'no-server' }
}

async function toCodex(home, reader, file, row, id, text, valid, helpers, steps) {
  if (await codexBinary() !== file || !await codexReady(file, home) || !valid()) return closed
  const path = reader.log(home, id)
  if (!path) return closed
  const from = regular(join(home, '.codex'), path).size, [now] = await reader.sessions(home, [], id), works = now?.state === 'working'
  if (!now || waiting(now) || !valid()) return closed
  const isRead = ms => until(() => helpers.since(path, from).some(row => { const { role, text: said } = codexSays(row); return role === 'user' && said === text }), ms)
  helpers.begun(from, row)
  const turn = helpers.mode === 'steer' ? codexTurn(path) : undefined
  if (turn !== undefined) {
    const told = await askCodex(file, codexEnv(home), 'turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text, text_elements: [] }] }, 4_000)
    // What it answers something is being written meanwhile; what runs a command reads it at once.
    if (told?.result !== undefined) return await isRead(3_000) ? { delivered: 'steered' } : { delivered: 'queued', until: 'step' }
    if (told?.sent) return unknown
    // No such server, or it has not got the session or that turn: nothing of the words is there. A hook takes them along after the next tool, or they wait for the end of the turn.
    if (steps !== undefined) {
      const key = steps.newKey()
      helpers.queued?.(key)
      steps.lay(id, key, text, from, helpers.agent === true)
      if (await isRead(3_000)) return { delivered: 'steered' }
      return { delivered: 'queued', ...(steps.waiting(id).includes(key) ? { until: 'step' } : {}) }
    }
  }
  const queued = await putInLine(home, file, id, text)
  if (queued === undefined) return unknown
  helpers.queued?.(queued)
  if (works) return { delivered: 'queued', until: 'turn' }
  // At rest it takes up its line within ten seconds, unless no window or app of Codex has it open.
  await goOn(home, file, id)
  return await isRead(1_500) ? { delivered: 'steered' } : { delivered: 'queued' }
}

async function stopCodex(home, reader, file, id, valid) {
  if (await codexBinary() !== file || !await codexReady(file, home) || !valid()) return gone
  const path = reader.log(home, id)
  if (!path) return gone
  const turn = codexTurn(path)
  if (turn === undefined) return { ok: true, stopped: false }
  const told = await askCodex(file, codexEnv(home), 'turn/interrupt', { threadId: id, turnId: turn.id }, 5_000), isOver = () => codexTurn(path)?.id !== turn.id
  if (told === undefined || (told.refused !== undefined && !isOver())) return { ok: false, code: 'no-stop', why: 'no-server' }
  if (!await until(isOver, 5_000)) return { ok: false, code: 'stop-unconfirmed' }
  // The command it ran goes on beside the talk, as after Escape in its window.
  return { ok: true, stopped: true, ...(turn.runs ? { command: 'goes-on' } : {}), ...(await goOn(home, file, id) ? { resumed: true } : {}) }
}

/** Verify that Pi Web's registered Next.js process owns the listening loopback port. */
async function piEndpoint(server) {
  if (!server) return false
  if (process.platform === 'darwin') {
    const uidArgs = typeof process.getuid === 'function' ? ['-u', String(process.getuid())] : []
    const listing = await runLocal('/usr/sbin/lsof', ['-nP', '-a', ...uidArgs, '-p', String(server.nextPid), '-iTCP:' + String(server.port), '-sTCP:LISTEN', '-F', 'pn'], 1900)
    if (!listing) return false
    let pidMatch = false
    for (const line of listing.split(/\r?\n/)) {
      if (line.startsWith('p')) pidMatch = line.slice(1) === String(server.nextPid)
      else if (pidMatch && line.startsWith('n')) {
        if (line.slice(1) === '127.0.0.1:' + server.port) return true
      }
    }
    return false
  }
  if (process.platform !== 'win32') return false
  const listing = await runLocal(join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP'], 1900)
  return !!listing?.split(/\r?\n/).some(line => {
    const [type, address, peer, state, pid] = line.trim().split(/\s+/)
    return type === 'TCP' && address === '127.0.0.1:' + server.port && peer === '0.0.0.0:0' && state === 'LISTENING' && pid === String(server.nextPid)
  })
}

async function piRequest(server, path, prompt, most = 512 * 1024, method = prompt ? 'POST' : 'GET', ms = !prompt ? 1450 : prompt.images?.length > 0 ? 20_000 : 7600) {
  const origin = 'http://127.0.0.1:' + server.port
  const res = await fetch(origin + '/api/' + path, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(ms),
    ...(prompt ? { method, headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(prompt) } : {}),
  })
  if (!res.body || !res.headers.get('content-type')?.includes('application/json')) { await res.body?.cancel(); return method === 'PATCH' ? { status: res.status } : undefined }
  const chunks = []
  let bytes = 0
  for await (const chunk of res.body) {
    bytes += chunk.length
    if (bytes > most) return
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return res.ok ? body : body?.accepted === false ? { accepted: false } : method === 'PATCH' ? { status: res.status } : undefined
}

/** Verify that Pi Web's loopback server is currently reachable for renaming. */
export async function piRenameAvailable(home, reader) {
  const server = reader?.piServer(home)
  if (!server) return undefined
  if ((process.platform === 'win32' || process.platform === 'darwin') && !await piEndpoint(server)) return undefined
  return server
}

/** Rename a Pi Web session via `PATCH /api/sessions/<id> { name }` on the verified loopback server. */
export async function renamePi(home, reader, id, name) {
  const server = await piRenameAvailable(home, reader)
  if (!server) return { ok: false, code: 'window', why: 'closed' }
  if (!reader.log(home, id)) return { ok: false, code: 'unknown-session' }
  try {
    const out = await piRequest(server, 'sessions/' + id, { name }, 512 * 1024, 'PATCH')
    if (out?.ok === true) return { ok: true, name, shows: 'now' }
    if (out?.status === 404) return { ok: false, code: 'unknown-session' }
    return { ok: false, code: 'failed' }
  } catch {
    return { ok: false, code: 'window', why: 'closed' }
  }
}

/** How the session stands in that very server, right before something is done there: whether it `works`, its log and how long that is. Or what stands in the way. */
async function piStands(home, reader, server, id, valid) {
  if (!await piEndpoint(server)) return { not: closed }
  const status = await piRequest(server, 'agent/running')
  if (!Array.isArray(status?.runningSessionIds)) return { not: closed }
  if (status.awaitingInputSessionIds?.includes(id)) return { not: dialog }
  const state = await piRequest(server, 'sessions/' + id + '/state?systemPrompt=0')
  const path = reader.log(home, id)
  if (!path || typeof state?.running !== 'boolean' || (state.running && (state.state?.sessionId !== id ||
      state.state.sessionFile !== path))) return { not: closed }
  const target = reader.piServer(home)
  if (target?.pid !== server.pid || target.nextPid !== server.nextPid || target.port !== server.port || !valid()) return { not: closed }
  return { path, from: regular(join(home, '.pi', 'agent'), path).size, works: Boolean(state.state?.isStreaming || state.state?.isPromptRunning) }
}

async function toPi(home, reader, server, row, id, text, valid, helpers) {
  const { not, from, works } = await piStands(home, reader, server, id, valid)
  if (not !== undefined) return not
  if (helpers.ifIdle && works) return { code: 'busy', untouched: true }
  const pictures = []
  if (Array.isArray(helpers.images)) {
    for (const one of helpers.images) {
      if (typeof one?.data !== 'string' || typeof one?.mimeType !== 'string') return { code: 'image-lost', untouched: true }
      pictures.push({ type: 'image', data: one.data, mimeType: one.mimeType })
    }
  }
  helpers.begun(from, row)
  const steer = helpers.mode === 'steer'
  // Pi Web loads a session first that is not loaded, and answers after that. For words that waited here nobody is waiting: they may take longer.
  const response = await piRequest(server, 'agent/' + id, { type: 'prompt', message: text, streamingBehavior: steer ? 'steer' : 'followUp', ...(pictures.length > 0 ? { images: pictures } : {}) }, undefined, undefined, helpers.ifIdle ? 20_000 : undefined)
  if (response?.accepted === false || response?.data?.accepted === false) return { code: 'failed', untouched: true }
  if (response?.success !== true) return unknown
  return response.data?.queued || works ? { delivered: 'queued', until: steer ? 'step' : HARNESSES['pi-web'].untilQueued } : { delivered: 'steered' }
}

async function stopPi(home, reader, server, id, valid) {
  const { not, path, from, works } = await piStands(home, reader, server, id, valid)
  if (not !== undefined) return { ok: false, code: not.code, why: not.why }
  if (!works) return { ok: true, stopped: false }
  const told = await piRequest(server, 'agent/' + id, { type: 'abort' }, BACK_MOST).catch(() => undefined)
  // What waited there comes back with the answer and is nowhere else then. It is said again, each the way it was said before.
  const { steering, followUp, images } = told?.data ?? {}, texts = words => (Array.isArray(words) ? words : []).filter(one => typeof one === 'string')
  const waited = [...texts(steering).map(message => ({ message, streamingBehavior: 'steer' })), ...texts(followUp).map(message => ({ message, streamingBehavior: 'followUp' }))]
  let resumed = false
  for (const [n, words] of waited.entries()) {
    const pictures = n === 0 && Array.isArray(images) ? { images: images.filter(one => typeof one?.data === 'string').map(({ data, mimeType }) => ({ type: 'image', data, mimeType })) } : {}
    const again = () => piRequest(server, 'agent/' + id, { type: 'prompt', ...words, ...pictures }).then(said => said?.success === true, () => false)
    if (await until(again, 1_500, 500)) resumed = true; else console.error(`${new Date().toISOString()} pi-web:${id} was stopped, and did not take back ${String(waited.length - n)} of the words that waited`)
  }
  const says = is => since(path, from).some(({ message }) => message !== undefined && is(message))
  if (!await until(() => says(({ stopReason }) => stopReason === 'aborted'), 5_000)) return { ok: false, code: 'stop-unconfirmed' }
  const ended = says(({ role, content }) => role === 'toolResult' && JSON.stringify(content).includes('Command aborted'))
  return { ok: true, stopped: true, ...(ended ? { command: 'ended' } : {}), ...(resumed ? { resumed } : {}) }
}

/**
 * Prepare the private delivery table before publishing capabilities; unavailable clients stay readable. Each way in takes words, and has what can be done with the turn
 * the session is in (`ways`) and what ends it (`stop`), where something does. One with `console` is no such way: that is the process whose window is typed into.
 */
export async function nativeRoutes(kind, rows, { home, reader, skip, typing = () => true, current, steps }) {
  const routes = new Map()
  if (!rows.length || !canSendTo(kind)) return routes
  const server = kind === 'pi-web' ? reader.piServer(home) : undefined
  if (kind === 'pi-web' && !await piEndpoint(server)) return routes
  if (kind === 'codex' && !typing()) return routes
  const file = kind === 'codex' ? await codexBinary() : undefined
  if (kind === 'codex' && !file) throw new Error('no program of Codex to hand words to')
  if (file && !await codexReady(file, home)) return routes
  const windows = kind === 'claude-code' && typing() ? await windowsOf(home, rows) : undefined
  const there = kind === 'codex' ? await inServer(home, reader, file, rows.some(row => row.state === 'working')).catch(() => new Set()) : undefined
  const hook = kind === 'codex' && await steps?.hooked(file).catch(() => false) === true ? steps : undefined
  for (const row of rows) {
    const id = row.id.slice(kind.length + 1)
    if (windows?.has(row.id)) { routes.set(row.id, { console: windows.get(row.id), ways: HARNESSES[kind].ways }); continue }
    if (row.harness !== kind || row.id !== kind + ':' + id || !UUID.test(id) || waiting(row)) continue
    try {
      const path = kind === 'claude-code' ? reader.log(home, id) : reader.reportedPath(home, id)
      if (!path) continue
      const valid = () => current(row.id) && reader.log(home, id) === path
      if (kind === 'claude-code') {
        const target = inbox(home, row)
        if (target) routes.set(row.id, Object.assign((text, helpers) => toClaude(home, reader, skip, row, target, text, helpers, valid), { ways: { steer: true, stop: 'no-entry', recall: 'no-entry' } }))
      } else if (kind === 'codex') {
        const can = there.has(id) || 'no-server'
        const send = (text, helpers) => toCodex(home, reader, file, row, id, text, valid, helpers, hook)
        routes.set(row.id, Object.assign(send, {
          ways: { steer: hook !== undefined || can, queue: true, stop: can, recall: true },
          stop: () => stopCodex(home, reader, file, id, valid),
          // What lies for the hook goes in before what waits for the turn's end.
          listQueue: async () => { const own = steps?.waiting(id) ?? [], its = await listCodexQueue(home, file, id); return its && [...own, ...its] },
          recall: async said => {
            const own = steps === undefined ? { queueId: said } : await steps.recall(said)
            if (own === undefined) return { ok: false, code: 'recall-unconfirmed' }
            return typeof own === 'boolean' ? { ok: true, recalled: own } : await recallCodex(home, reader, file, id, own.queueId, valid)
          },
        }))
      } else if (kind === 'pi-web') {
        routes.set(row.id, Object.assign((text, helpers) => toPi(home, reader, server, row, id, text, valid, helpers), { ways: { steer: true, queue: true, stop: true, recall: true }, images: true, stop: () => stopPi(home, reader, server, id, valid) }))
      }
    } catch { /* this row stays readable */ }
  }
  return routes
}
