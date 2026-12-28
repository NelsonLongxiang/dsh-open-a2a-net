/**
 * Optional Windows native delivery for existing sessions (Claude Code inbox, Codex queue, Pi Web loopback API).
 * Only the local scanner supplies targets; the host can name a reported id, never a path, process, executable, URL, or argument.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { regularFile } from '../lib/reported-chats.js'
import { HARNESSES } from './report.mjs'
import { runLocal, windowsSession } from './windows-session.mjs'

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const closed = { code: 'window', why: 'closed', untouched: true }
const dialog = { code: 'window', why: 'dialog', untouched: true }
const unknown = { code: 'window', why: 'unsent' }
const waiting = row => row.why === 'dialog' || row.why === 'exited' || row.state === 'lost'

function regular(dir, file) {
  const stat = regularFile(dir, file)
  if (!stat) throw Error('invalid local file')
  return stat
}

/** Locate and verify a running Claude Code process's local peer inbox registration on Windows. */
function inbox(home, row) {
  const { pid } = row, id = row.id.slice('claude-code:'.length)
  if (!Number.isSafeInteger(pid) || pid <= 0 || !UUID.test(id)) return
  const dir = join(home, '.claude', 'sessions'), registration = join(dir, pid + '.json')
  if (regular(home, registration).size > 128 * 1024) return
  const file = JSON.parse(readFileSync(registration, 'utf8'))
  if (file.pid !== pid || file.sessionId !== id || file.kind !== 'interactive' || file.peerProtocol !== 1 ||
      file.parkedJobId !== undefined || !/^\d{15,20}$/.test(file.procStart) || !/^\\\\\.\\pipe\\LOCAL\\cc-msg-[a-f0-9]{32}$/.test(file.messagingSocketPath)) return
  const keys = readdirSync(dir).filter(n => n.startsWith(pid + '.') && /^\d+\.[a-f0-9]{64}\.key$/.test(n))
  if (keys.length !== 1) return
  const key = join(dir, keys[0])
  if (regular(home, key).size > 16 * 1024) return
  process.kill(pid, 0)
  return { id, pid, start: file.procStart, pipe: file.messagingSocketPath.slice('\\\\.\\pipe\\'.length), registration, key }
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
  const file = process.env.A2A_CODEX_BIN
  if (!file || !isAbsolute(file) || basename(file).toLowerCase() !== 'codex.exe') return
  const stat = lstatSync(file)
  if (!stat.isFile()) return
  if (checkedBinary?.path === file && checkedBinary.mtime === stat.mtimeMs) return file
  const help = await runLocal(file, ['queue', '--help'], 5000)
  if (!help?.includes('--thread') || !help.includes('--message') || !help.includes('--resume')) return
  checkedBinary = { path: file, mtime: stat.mtimeMs }
  return file
}

async function toCodex(home, reader, file, row, id, text, valid, helpers) {
  if (await codexBinary() !== file || !valid()) return closed
  const path = reader.log(home, id)
  if (!path) return closed
  const from = regular(join(home, '.codex'), path).size, [now] = await reader.sessions(home, [], id)
  helpers.begun(from, row)
  const out = await runLocal(file, ['queue', '--thread', id, '--message=' + text, '--resume'], 10500, '', {
    ...process.env, CODEX_HOME: join(home, '.codex'),
  })
  const receipt = /^Queued message ([\da-f-]+) for thread ([\da-f-]+)\.$/i.exec(out ?? '')
  // At work it takes up its line when the turn is over. At rest it does so within ten seconds, unless no window or app of Codex has it open.
  return receipt && UUID.test(receipt[1]) && receipt[2] === id ? { delivered: 'queued', ...(now?.state === 'working' ? { until: 'turn' } : {}) } : unknown
}

/** Verify that Pi Web's registered Next.js process owns the listening loopback port. */
async function piEndpoint(server) {
  if (!server) return false
  const listing = await runLocal(join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP'], 1900)
  return !!listing?.split(/\r?\n/).some(line => {
    const [type, address, peer, state, pid] = line.trim().split(/\s+/)
    return type === 'TCP' && address === '127.0.0.1:' + server.port && peer === '0.0.0.0:0' && state === 'LISTENING' && pid === String(server.nextPid)
  })
}

async function piRequest(server, path, prompt) {
  const origin = 'http://127.0.0.1:' + server.port
  const res = await fetch(origin + '/api/' + path, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(prompt ? 7600 : 1450),
    ...(prompt ? { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(prompt) } : {}),
  })
  if (!res.body || !res.headers.get('content-type')?.includes('application/json')) { await res.body?.cancel(); return }
  const chunks = []
  let bytes = 0
  for await (const chunk of res.body) {
    bytes += chunk.length
    if (bytes > 512 * 1024) return
    chunks.push(chunk)
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return res.ok ? body : body?.accepted === false ? { accepted: false } : undefined
}

async function toPi(home, reader, server, row, id, text, valid, helpers) {
  if (!await piEndpoint(server)) return closed
  const status = await piRequest(server, 'agent/running')
  if (!Array.isArray(status?.runningSessionIds)) return closed
  if (status.awaitingInputSessionIds?.includes(id)) return dialog
  const state = await piRequest(server, 'sessions/' + id + '/state?systemPrompt=0')
  const path = reader.log(home, id)
  if (!path || typeof state?.running !== 'boolean' || (state.running && (state.state?.sessionId !== id ||
      state.state.sessionFile !== path))) return closed
  const target = reader.piServer(home)
  if (target?.pid !== server.pid || target.nextPid !== server.nextPid || target.port !== server.port || !valid()) return closed
  const from = regular(join(home, '.pi', 'agent'), path).size
  helpers.begun(from, row)
  const response = await piRequest(server, 'agent/' + id, { type: 'prompt', message: text, streamingBehavior: 'followUp' })
  if (response?.accepted === false || response?.data?.accepted === false) return { code: 'failed', untouched: true }
  if (response?.success !== true) return unknown
  const queued = Boolean(response.data?.queued || state.state?.isStreaming || state.state?.isPromptRunning)
  const untilQueued = HARNESSES['pi-web'].untilQueued
  return queued ? { delivered: 'queued', ...(untilQueued ? { until: untilQueued } : {}) } : { delivered: 'steered' }
}

/** Prepare the private delivery table before publishing capabilities; unavailable clients stay readable. */
export async function nativeRoutes(kind, rows, { home, reader, skip, current }) {
  const routes = new Map()
  if (process.platform !== 'win32' || !rows.length) return routes
  const server = kind === 'pi-web' ? reader.piServer(home) : undefined
  if (kind === 'pi-web' && !await piEndpoint(server)) return routes
  const file = kind === 'codex' ? await codexBinary() : undefined
  if (kind === 'codex' && !file) throw new Error('no program of Codex to hand words to')
  for (const row of rows) {
    const id = row.id.slice(kind.length + 1)
    if (row.harness !== kind || row.id !== kind + ':' + id || !UUID.test(id) || waiting(row)) continue
    try {
      const path = kind === 'claude-code' ? reader.log(home, id) : reader.reportedPath(home, id)
      if (!path) continue
      const valid = () => current(row.id) && reader.log(home, id) === path
      if (kind === 'claude-code') {
        const target = inbox(home, row)
        if (target) routes.set(row.id, (text, helpers) => toClaude(home, reader, skip, row, target, text, helpers, valid))
      } else if (kind === 'codex') {
        routes.set(row.id, (text, helpers) => toCodex(home, reader, file, row, id, text, valid, helpers))
      } else if (kind === 'pi-web') {
        routes.set(row.id, (text, helpers) => toPi(home, reader, server, row, id, text, valid, helpers))
      }
    } catch { /* this row stays readable */ }
  }
  return routes
}
