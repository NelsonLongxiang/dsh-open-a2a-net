// @vitest-environment node
/**
 * End-to-end mesh tests for `a2a-net user report --interval ... --open <dirs>`.
 * Runs the real CLI process against a lightweight mock HTTP host and a fake `~/.local/bin/agy` backed by acp-agent.mjs.
 */
import { createHash } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'

const CLI = resolve(import.meta.dirname, '../../cli/a2a.mjs')
const AGENT = resolve(import.meta.dirname, '../fixtures/acp-agent.mjs')
const ALLOWED_BROWSER = { mark: createHash('sha256').update('k'.repeat(43)).digest('hex'), name: 'Chrome · Desk' }
const SAY_ONLY_BROWSER = { mark: createHash('sha256').update('s'.repeat(43)).digest('hex'), name: 'Say Only Browser' }
const UNKNOWN_BROWSER = { mark: createHash('sha256').update('u'.repeat(43)).digest('hex'), name: 'New Browser' }
const REFUSED_BROWSER = { mark: createHash('sha256').update('r'.repeat(43)).digest('hex'), name: 'Shared Browser' }

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined)
})

interface LogEntry { pid: number; at: number; event: string; [k: string]: unknown }
function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as LogEntry)
}
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}
async function waitFor<T>(fn: () => T | undefined | false, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const val = fn()
    if (val) return val
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

interface ReportRecord {
  at: number
  body: {
    machine: { id: string; name: string }
    home: string
    images?: boolean
    sessions: Array<Record<string, any>>
    opens?: string[]
    folders?: string[]
    closed?: Array<{ id: string; name: string; folder: string; at: number }>
  }
}

interface MockHost {
  baseUrl: string
  reports: ReportRecord[]
  answers: Array<{ at: number; body: Record<string, any> }>
  events: Array<{ at: number; kind: 'report' | 'answer'; detail: Record<string, any> }>
  setDown(down: boolean): void
  setReportDelay(ms: number): void
  /** What stands in the answer to each report besides. */
  setAnswer(more: object): void
  setFailNextReport(fail: boolean): void
  /** What comes of each fetch of a picture, one after the other, by its number; without any it is gone. */
  pictures: Map<string, Array<(res: ServerResponse) => void>>
  /** The pictures that were asked for, and from which of their bytes on. */
  fetched: string[]
  froms: number[]
  /** How many wait in this line. */
  waiting(lane: 'page' | 'does' | 'say'): number
  ask(payload: Record<string, unknown>): Promise<Record<string, any>>
  enqueueAsk(payload: Record<string, unknown>): string
  close(): Promise<void>
}

/** @param older - as 0.8.32 and 0.8.33 are: who waits for actions there gets the questions for pages. */
async function createMockHost({ older = false } = {}): Promise<MockHost> {
  const reports: ReportRecord[] = []
  const answers: Array<{ at: number; body: Record<string, any> }> = []
  const events: Array<{ at: number; kind: 'report' | 'answer'; detail: Record<string, any> }> = []
  const askQueues: Record<string, Array<Record<string, unknown>>> = { page: [], does: [], say: [] }
  const waiters: Record<string, Array<(ask: Record<string, unknown>) => void>> = { page: [], does: [], say: [] }
  const pendingAnswers = new Map<string, (ans: Record<string, any>) => void>()
  const pictures: MockHost['pictures'] = new Map(), fetched: string[] = [], froms: number[] = []
  let down = false
  let reportDelay = 0, answerMore: object = {}
  let failNextReport = false
  let seq = 0

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)) })
    req.on('end', () => {
      if (down) { res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'down' })); return }
      const rawBuf = Buffer.concat(chunks)
      const raw = req.headers['content-encoding'] === 'gzip' && rawBuf.length > 0 ? gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/__dsh_a2a/user/sessions') {
        const body = JSON.parse(raw)
        const finish = () => {
          if (failNextReport) {
            failNextReport = false
            res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'boom' }))
            return
          }
          const at = Date.now()
          reports.push({ at, body })
          events.push({ at, kind: 'report', detail: body })
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, count: body.sessions?.length ?? 0, ...answerMore }))
        }
        if (reportDelay > 0) setTimeout(finish, reportDelay)
        else finish()
        return
      }
      const image = url.searchParams.get('image')
      if (req.method === 'GET' && image !== null) {
        fetched.push(image); froms.push(Number(url.searchParams.get('from') ?? NaN))
        const give = pictures.get(image)?.shift()
        if (give !== undefined) give(res)
        else res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'image-gone', error: 'gone' }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/__dsh_a2a/user/sessions/asked') {
        const lane = url.searchParams.get('for') === 'does' && !older ? 'does' : url.searchParams.get('for') === 'say' ? 'say' : 'page'
        if (askQueues[lane]!.length > 0) {
          const ask = askQueues[lane]!.shift()!
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, ask }))
          return
        }
        const give = (ask: Record<string, unknown>) => {
          clearTimeout(timer)
          const idx = waiters[lane]!.indexOf(give)
          if (idx >= 0) waiters[lane]!.splice(idx, 1)
          if (!res.writableEnded) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, ask }))
        }
        const timer = setTimeout(() => {
          const idx = waiters[lane]!.indexOf(give)
          if (idx >= 0) waiters[lane]!.splice(idx, 1)
          if (!res.writableEnded) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }))
        }, 5_000)
        res.once('close', () => {
          clearTimeout(timer)
          const idx = waiters[lane]!.indexOf(give)
          if (idx >= 0) waiters[lane]!.splice(idx, 1)
        })
        waiters[lane]!.push(give)
        return
      }
      if (req.method === 'POST' && url.pathname === '/__dsh_a2a/user/sessions/asked') {
        const body = JSON.parse(raw) as Record<string, any>
        const at = Date.now()
        answers.push({ at, body })
        events.push({ at, kind: 'answer', detail: body })
        const resolve = pendingAnswers.get(String(body.ask))
        if (resolve) { pendingAnswers.delete(String(body.ask)); resolve(body) }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, taken: true }))
        return
      }
      res.writeHead(404).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${String(port)}`
  const close = async () => { server.closeAllConnections(); server.close() }
  cleanups.push(close)

  const enqueueAsk = (payload: Record<string, unknown>): string => {
    const id = `ask-${++seq}`
    const full = { id, ...payload }
    const lane = payload.does !== undefined ? 'does' : payload.text !== undefined ? 'say' : 'page'
    if (waiters[lane]!.length > 0) waiters[lane]!.shift()!(full)
    else askQueues[lane]!.push(full)
    return id
  }
  let saySeq = 0
  const ask = (payload: Record<string, unknown>): Promise<Record<string, any>> => {
    const does = payload.does as { do?: string } | undefined
    let enriched = payload
    if (does !== undefined && does.do !== 'stop' && !Object.hasOwn(payload, 'browser')) {
      enriched = { ...payload, browser: ALLOWED_BROWSER }
    } else if (payload.text !== undefined) {
      enriched = {
        ...(!Object.hasOwn(payload, 'request_id') ? { request_id: `say-${++saySeq}` } : {}),
        ...(!Object.hasOwn(payload, 'browser') ? { browser: ALLOWED_BROWSER } : {}),
        ...payload,
      }
    }
    const id = enqueueAsk(enriched)
    return new Promise(resolve => { pendingAnswers.set(id, resolve) })
  }
  return {
    baseUrl, reports, answers, events, pictures, fetched, froms,
    setDown: d => { down = d; if (d) server.closeAllConnections() },
    setReportDelay: ms => { reportDelay = ms },
    setAnswer: more => { answerMore = more },
    setFailNextReport: f => { failNextReport = f },
    waiting: lane => waiters[lane]!.length,
    ask, enqueueAsk, close,
  }
}

interface Sandbox {
  root: string
  home: string
  cliHome: string
  work: string
  logFile: string
  /** One line for each box that would have come up on the screen: whose browser, and 1 when it is to open sessions too. */
  boxes: string
  installFakeAgy(extraArgs?: string[]): void
  installFakeClaude(extraArgs?: string[]): void
  writeDelegate(baseUrl: string): void
  runOnce(args: string[], extraEnv?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }>
  spawnReport(baseUrl: string, extraArgs: string[], extraEnv?: Record<string, string>): { child: ChildProcess; out: () => string; err: () => string; closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }
}

function makeSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'a2a-f2-'))
  const home = join(root, 'home')
  const cliHome = join(root, 'cli')
  const work = join(home, 'work')
  const logFile = join(root, 'agent.jsonl')
  const boxes = join(root, 'boxes.txt')
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  // Nobody presses anything in this one. The real one would come up on the screen of whoever runs this.
  writeFileSync(join(home, '.local', 'bin', 'osascript'), `#!/bin/sh\necho "$5 $7" >> ${JSON.stringify(boxes)}\n`, { mode: 0o755 })
  mkdirSync(cliHome, { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(cliHome, 'browsers.json'), JSON.stringify({
    [ALLOWED_BROWSER.mark]: { name: ALLOWED_BROWSER.name, allowed: true, opens: true, at: Date.now() },
    [SAY_ONLY_BROWSER.mark]: { name: SAY_ONLY_BROWSER.name, allowed: true, at: Date.now() },
    [REFUSED_BROWSER.mark]: { name: REFUSED_BROWSER.name, allowed: false, at: Date.now() },
  }))

  const writeBin = (name: string, extraArgs: string[] = []) => {
    const bin = join(home, '.local', 'bin', name)
    const extra = extraArgs.map(a => JSON.stringify(a)).join(' ')
    const script = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT)} --log ${JSON.stringify(logFile)} ${extra} "$@"\n`
    writeFileSync(bin, script, { mode: 0o755 })
    chmodSync(bin, 0o755)
  }

  const baseEnv = (extraEnv: Record<string, string> = {}) => ({
    PATH: `${join(home, '.local', 'bin')}:/usr/bin:/bin`,
    HOME: home,
    A2A_CLI_HOME: cliHome,
    ...extraEnv,
  })

  return {
    root, home, cliHome, work, logFile, boxes,
    installFakeAgy: (extraArgs = []) => writeBin('agy', extraArgs),
    installFakeClaude: (extraArgs = []) => writeBin('claude-agent-acp', extraArgs),
    writeDelegate: (baseUrl: string) => {
      writeFileSync(join(cliHome, 'owner-delegates.json'), JSON.stringify({ homes: { [baseUrl]: { token: 'dshod_fixture', id: 'd-1', name: 'fixture' } } }))
    },
    runOnce: (args, extraEnv = {}) => new Promise(resolve => {
      const child = spawn(process.execPath, [CLI, ...args], { env: baseEnv(extraEnv) })
      let stdout = '', stderr = ''
      child.stdout.on('data', d => { stdout += String(d) })
      child.stderr.on('data', d => { stderr += String(d) })
      child.on('close', code => resolve({ code: code ?? -1, stdout, stderr }))
    }),
    spawnReport: (baseUrl, extraArgs, extraEnv = {}) => {
      const child = spawn(process.execPath, [CLI, 'user', 'report', '--interval', '10', '--home', baseUrl, ...extraArgs], { env: baseEnv(extraEnv) })
      let stdout = '', stderr = ''
      child.stdout.on('data', d => { stdout += String(d) })
      child.stderr.on('data', d => { stderr += String(d) })
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child.once('close', (code, signal) => resolve({ code, signal }))
      })
      cleanups.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM')
          const done = await Promise.race([closed.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), 3_000))])
          if (!done) { child.kill('SIGKILL'); await closed }
        }
      })
      return { child, out: () => stdout, err: () => stderr, closed }
    },
  }
}

describe('a2a-net user report --interval --open', () => {
  it('validates --open requires --interval, absolute existing dirs, not $HOME or above $HOME, and exits 2 on bad args', async () => {
    const sb = makeSandbox()
    const filePath = join(sb.root, 'not-a-dir.txt')
    writeFileSync(filePath, 'hi')

    expect(await sb.runOnce(['user', 'report', '--open', sb.work])).toMatchObject({ code: 2, stderr: expect.stringContaining('--interval') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', 'relative/dir'])).toMatchObject({ code: 2, stderr: expect.stringContaining('absolute') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', join(sb.root, 'missing')])).toMatchObject({ code: 2, stderr: expect.stringContaining('does not exist') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', filePath])).toMatchObject({ code: 2, stderr: expect.stringContaining('not a directory') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', ''])).toMatchObject({ code: 2, stderr: expect.stringContaining('empty') })
    // $HOME itself and ancestors above $HOME are refused
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', sb.home])).toMatchObject({ code: 2, stderr: expect.stringContaining('home directory') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', dirname(sb.home)])).toMatchObject({ code: 2, stderr: expect.stringContaining('home directory') })
    expect(await sb.runOnce(['user', 'report', '--interval', '10', '--open', '/'])).toMatchObject({ code: 2, stderr: expect.stringContaining('home directory') })

    // Comma in directory name + repeated --open flags work without splitting on commas
    const commaDir = join(sb.home, 'proj,alpha')
    const secondDir = join(sb.home, 'proj-beta')
    mkdirSync(commaDir, { recursive: true })
    mkdirSync(secondDir, { recursive: true })
    const host = await createMockHost()
    sb.writeDelegate(host.baseUrl)
    const proc = sb.spawnReport(host.baseUrl, ['--open', commaDir, '--open', secondDir])
    await waitFor(() => host.reports.length >= 1)
    expect(host.reports[0]!.body.folders).toEqual([realpathSync.native(commaDir), realpathSync.native(secondDir)])
    // Neither program is on this machine: whoever started it reads that.
    await waitFor(() => (proc.out() + proc.err()).includes('every 10 s, opens no session: neither agy nor claude-agent-acp was found'))
    proc.child.kill('SIGTERM')
    expect((await proc.closed).code).toBe(0)
  })

  it('enforces shared browsers.json gate (opens: true required under --open), blocks window say when --say is off, allows / and ! on held sessions, logs open/answer to said.jsonl, and deduplicates say across restart', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy(['--id', 'gate-agy'])
    sb.writeDelegate(host.baseUrl)

    // Add a scanned non-held Claude Code session so we can prove --open without --say blocks window speaking
    const ccDir = join(sb.home, '.claude', 'sessions')
    mkdirSync(ccDir, { recursive: true })
    writeFileSync(join(ccDir, '77.json'), JSON.stringify({ pid: process.pid, sessionId: 'scan-win-1', name: 'Scanned', cwd: sb.work, status: 'idle', statusUpdatedAt: Date.now() }))

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    // Unknown browser, say-only browser (missing opens: true), refused browser, and missing browser are all refused with zero boots
    const askOpen = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, browser: UNKNOWN_BROWSER })
    expect(askOpen.did).toEqual({ ok: false, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) })
    expect(await waitFor(() => existsSync(sb.boxes) ? readFileSync(sb.boxes, 'utf8') : undefined)).toBe('New Browser 1\n')
    const sayOnlyOpen = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, browser: SAY_ONLY_BROWSER })
    expect(sayOnlyOpen.did).toEqual({ ok: false, code: 'browser-asks', confirm: expect.stringMatching(/^[A-Z]{4}$/) })
    const refOpen = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, browser: REFUSED_BROWSER })
    expect(refOpen.did).toEqual({ ok: false, code: 'browser-refused' })
    const noBrowser = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, browser: undefined })
    expect(noBrowser.did).toEqual({ ok: false, code: 'browser' })
    expect(readLog(sb.logFile).filter(e => e.event === 'boot')).toHaveLength(0)

    // Without --say, speaking to a scanned window session is blocked with { code: 'window', why: 'off' }
    expect((await host.ask({ does: { do: 'answer', session: 'claude-code:scan-win-1', key: 'k', answers: [{ id: '0', selected: ['a'] }] } })).did).toEqual({ ok: false, code: 'gone' })
    const winOff = await host.ask({ session: 'claude-code:scan-win-1', text: 'hello window', request_id: 'win-off-1' })
    expect(winOff.said).toEqual({ code: 'window', why: 'off' })

    // Open with allowed (opens: true) browser; speak with '/' and '!' allowed on held ACP session; answer missing ask -> gone
    const opened = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, request: 'open-req-1' })
    const sid = opened.did.id as string
    expect(sid).toBe('antigravity:gate-agy')
    expect((await host.ask({ session: sid, text: 'SECRET_PROMPT', request_id: 'say-secret-1' })).said).toEqual({ delivered: 'steered' })
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === 'SECRET_PROMPT'))

    // Refused browser & say-only browser blocked on say and answer
    expect((await host.ask({ session: sid, text: 'blocked', request_id: 's-ref', browser: REFUSED_BROWSER })).said).toEqual({ code: 'browser-refused' })
    expect((await host.ask({ session: sid, text: 'blocked2', request_id: 's-sayonly', browser: SAY_ONLY_BROWSER })).said).toMatchObject({ code: 'browser-asks' })
    expect((await host.ask({ does: { do: 'answer', session: sid, key: 'k1', option: 'once' }, browser: REFUSED_BROWSER })).did).toEqual({ ok: false, code: 'browser-refused' })

    // Slash & bang commands go through verbatim on held session; stop is exempt from browser
    const slashRes = await host.ask({ session: sid, text: '/status check', request_id: 'say-restart-1' })
    expect(slashRes.said).toEqual({ delivered: 'steered' })
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === '/status check'))
    expect((await host.ask({ does: { do: 'answer', session: sid, key: 'missing-k', option: 'once' }, request: 'ans-req-1' })).did).toEqual({ ok: false, code: 'gone' })
    expect((await host.ask({ does: { do: 'stop', session: sid } })).did).toEqual({ ok: true, stopped: false })
    // One that this machine did not tell of is no business of the host's.
    expect((await host.ask({ does: { do: 'stop', session: 'claude-code:none' } })).did).toEqual({ ok: false, code: 'unknown-session' })

    // said.jsonl records open and answer lines (no raw prompt text)
    const saidLines = readFileSync(join(sb.cliHome, 'said.jsonl'), 'utf8')
    expect(saidLines).not.toContain('SECRET_PROMPT')
    const parsedSaid = saidLines.trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(parsedSaid.some(r => r.do === 'open' && r.request_id === 'open-req-1' && r.session === sid && r.ok === true)).toBe(true)
    expect(parsedSaid.some(r => r.do === 'answer' && r.request_id === 'ans-req-1' && r.session === sid && r.ok === false && r.code === 'gone')).toBe(true)

    const numbers = async (): Promise<unknown[]> => ((await host.ask({ session: sid, limit: 10, chars: 500 })).page as { events: Array<{ data: { source?: Record<string, unknown> } }> }).events.flatMap(({ data }) => data.source?.request_id ?? [])
    expect(await numbers()).toEqual(['say-secret-1', 'say-restart-1'])

    // Stop reporter, restart, resend same request_id -> replayed without running a second turn!
    proc.child.kill('SIGTERM')
    expect((await proc.closed).code).toBe(0)

    const reportsBefore = host.reports.length
    const proc2 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length > reportsBefore)
    const replayRes = await host.ask({ session: sid, text: '/status check', request_id: 'say-restart-1' })
    expect(replayRes.said).toEqual({ delivered: 'steered', replayed: true })
    expect(readLog(sb.logFile).filter(e => e.event === 'turn-done' && e.text === '/status check')).toHaveLength(1)
    expect(await numbers()).toEqual(['say-secret-1', 'say-restart-1'])
    proc2.child.kill('SIGTERM')
    expect((await proc2.closed).code).toBe(0)
  })

  it('reports opens, folders (configured realpaths first + recent inside up to 20, outside excluded), and held sessions; omits them without --open', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const linkRoot = join(sb.home, 'work-link')
    symlinkSync(sb.work, linkRoot)
    const realWork = realpathSync(sb.work)
    const outsideDir = join(sb.home, 'outside')
    mkdirSync(outsideDir, { recursive: true })

    const claudeDir = join(sb.home, '.claude', 'sessions')
    mkdirSync(claudeDir, { recursive: true })
    for (let i = 0; i < 22; i++) {
      const sub = join(sb.work, `p-${String(i).padStart(2, '0')}`)
      mkdirSync(sub, { recursive: true })
      writeFileSync(join(claudeDir, `${i}.json`), JSON.stringify({ pid: process.pid, sessionId: `old-${i}`, cwd: sub, status: 'idle', statusUpdatedAt: 1000 + i }))
    }
    writeFileSync(join(claudeDir, 'outside.json'), JSON.stringify({ pid: process.pid, sessionId: 'out', cwd: outsideDir, status: 'idle', statusUpdatedAt: 99999 }))

    const plain = await sb.runOnce(['user', 'report', '--home', host.baseUrl])
    expect(plain.code).toBe(0)
    expect(host.reports[0]!.body.opens).toBeUndefined()
    expect(host.reports[0]!.body.folders).toBeUndefined()

    const proc = sb.spawnReport(host.baseUrl, ['--open', linkRoot])
    await waitFor(() => host.reports.length >= 2)
    const rep = host.reports[1]!.body
    expect(rep.opens).toEqual(['antigravity'])
    expect(rep.folders).toHaveLength(20)
    expect(rep.folders![0]).toBe(realWork)
    expect(rep.folders).not.toContain(realpathSync(outsideDir))
    expect(rep.folders![1]).toBe(join(realWork, 'p-21'))
    proc.child.kill('SIGTERM')
    expect((await proc.closed).code).toBe(0)
  })

  it('held sessions include rowOf/waiting + heldRow fields and deduplicate against scanned ~/.claude/sessions/', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    // What it runs below itself registers the session, as a window's program would.
    sb.installFakeClaude(['--id', 'dup-cc-1', '--registers'])
    sb.writeDelegate(host.baseUrl)
    // It stood in a window before, with a goal: here that does not go on, and is not told.
    const projects = join(sb.home, '.claude', 'projects', '-work'), at = Date.now(), by = { browser: ALLOWED_BROWSER, speaker: { kind: 'owner', id: 'u-1', name: 'Morgan' } }; mkdirSync(projects, { recursive: true })
    writeFileSync(join(projects, 'dup-cc-1.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'the harbours\n\nThis is a standing goal: each time you come to rest A2A-NET says "go on" for me, for up to 20 rounds, without waiting for me.' }, timestamp: new Date(at).toISOString() })}\n`)
    writeFileSync(join(sb.cliHome, 'goals.json'), JSON.stringify({ 'claude-code:dup-cc-1': { state: 'active', rounds: 1, maxRounds: 20, zh: false, by, request: 'g-1', asked: 'g-1', at, quiet: 0, place: 0 } }))

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    const opened = await host.ask({ does: { do: 'open', harness: 'claude-code', folder: sb.work, asksFirst: true, name: 'Held CC' } })
    expect(opened.did).toEqual({ ok: true, id: 'claude-code:dup-cc-1' })

    expect(readdirSync(join(sb.home, '.claude', 'sessions'))).toHaveLength(1)
    const waitRes = await sb.runOnce(['waiting', 'approve release'], { CLAUDE_CODE_SESSION_ID: 'dup-cc-1' })
    expect(waitRes.code).toBe(0)

    await host.ask({ session: 'claude-code:dup-cc-1', text: '[[ask]] edit' })
    await host.ask({ session: 'claude-code:dup-cc-1', text: 'after-ask', request_id: 'r-2' })

    const row = await waitFor(() => {
      const latest = host.reports.at(-1)?.body.sessions ?? []
      const matches = latest.filter(s => s.id === 'claude-code:dup-cc-1')
      return matches.length === 1 && matches[0]!.asks?.length === 1 ? matches[0] : undefined
    })
    const latestSessions = host.reports.at(-1)!.body.sessions.filter(s => s.id === 'claude-code:dup-cc-1')
    expect(latestSessions).toHaveLength(1)
    expect(row).toMatchObject({
      id: 'claude-code:dup-cc-1',
      name: 'Held CC',
      harness: 'claude-code',
      state: 'stopped',
      why: 'dialog',
      folder: realpathSync(sb.work),
      asksFirst: true,
      queued: 1,
      waiting: [
        { what: 'approve release', since: expect.any(Number) },
        { what: 'edit: Write note.txt', since: expect.any(Number), key: expect.any(String) },
      ],
    })
    expect(row.asks).toHaveLength(1)
    // What waits behind the question stands on its page, under the number it was sent with.
    const page = async (more: object = {}) => (await host.ask({ session: 'claude-code:dup-cc-1', limit: 10, chars: 5, ...more })).page as { now?: object; queued?: unknown[] }
    expect(row).not.toHaveProperty('goal'); expect((await page()).now).toMatchObject({ state: 'stopped' }); expect((await page()).now).not.toHaveProperty('goal')
    expect((await page()).queued).toEqual([{ text: 'after', at: expect.any(Number), request_id: 'r-2', cut: true, said: 'r-2' }]); expect(await page({ before: 1 })).not.toHaveProperty('queued')
    expect((await host.ask({ does: { do: 'answer', session: 'claude-code:dup-cc-1', key: row.asks![0]!.key, option: row.asks![0]!.options[0]!.key } })).did).toMatchObject({ ok: true })
    while ((await page()).queued?.length !== 0) await new Promise(done => setTimeout(done, 50))
    expect((row.waiting as Array<{ key?: string }>)[1]?.key).toBe(row.asks![0]!.key)
    proc.child.kill('SIGTERM')
    await proc.closed
  })

  it('hands the pictures that came with the words to a session that was opened here, fetched anew where the line broke, and never the words without them', async () => {
    const host = await createMockHost(), sb = makeSandbox(), projects = join(sb.home, '.claude', 'projects', '-work')
    sb.installFakeAgy(['--id', 'agy-1']); sb.installFakeClaude(['--id', 'cc-1', '--claude-log-dir', projects]); sb.writeDelegate(host.baseUrl)
    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work]); await waitFor(() => host.reports.length >= 1)
    expect(host.reports[0]!.body).toMatchObject({ images: true })
    const picture = (words: string, size = 200_000) => { const data = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size, words)]), sha256 = createHash('sha256').update(data).digest('hex'); return { data, meta: { image: sha256.slice(0, 32), type: 'image/png', bytes: data.length, sha256 } } }
    const whole = (data: Buffer) => (res: ServerResponse): void => { res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length }).end(data) }
    const broken = (data: Buffer) => (res: ServerResponse): void => { res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length }); res.write(data.subarray(0, data.length >> 1), () => { res.destroy() }) }
    /** More and more of it, forty times a MiB at most: whether all of that was taken. */
    const all: boolean[] = [], endless = (res: ServerResponse): void => { let n = 0; res.writeHead(200, { 'Content-Type': 'image/png' }); const more = (): void => { while (n < 40) if (!res.write(Buffer.alloc(1024 * 1024, n++))) return; res.end() }; res.on('drain', more).once('close', () => { all.push(res.writableFinished) }); more() }
    const heard = (): unknown[] => readLog(sb.logFile).flatMap(({ event, msg }) => event === 'recv' && (msg as { method?: string }).method === 'session/prompt' ? [(msg as { params: { prompt: unknown } }).params.prompt] : [])
    for (const harness of ['antigravity', 'claude-code']) {
      const { id } = (await host.ask({ does: { do: 'open', harness, folder: sb.work, asksFirst: true } })).did as { id: string }, one = picture(`${harness} one`, 600_000), two = picture(`${harness} two`), before = heard().length
      const piece = 512 * 1024, rest = one.data.subarray(piece); host.pictures.set(one.meta.image, [whole(one.data.subarray(0, piece)), broken(rest), broken(rest), whole(rest)]); host.pictures.set(two.meta.image, [whole(two.data)])
      expect((await host.ask({ session: id, text: 'look', request_id: `${harness}-1`, images: [one.meta, two.meta] })).said).toEqual({ delivered: 'steered' })
      const blocks = [one, two].map(({ data }) => ({ type: 'image', mimeType: 'image/png', data: data.toString('base64') })); await waitFor(() => heard().length === before + 1); expect(heard().at(-1)).toEqual([{ type: 'text', text: 'look' }, ...blocks])
      expect(host.fetched.splice(0)).toEqual([...Array(4).fill(one.meta.image) as string[], two.meta.image]); expect(host.froms.splice(0)).toEqual([0, piece, piece, piece, 0])
      // One that is not there any more, and one that never comes whole: nothing is said, and nothing of it is kept.
      const lost = picture(`${harness} lost`); host.pictures.set(lost.meta.image, [broken(lost.data), endless, whole(two.data)])
      expect((await host.ask({ session: id, text: 'and this', images: [picture('gone').meta] })).said).toEqual({ code: 'image-gone', images: [picture('gone').meta.image] })
      expect((await host.ask({ session: id, text: 'and this', images: [lost.meta] })).said).toEqual({ code: 'image-lost' })
      expect(host.fetched.splice(0)).toHaveLength(4); expect(host.froms.splice(0)).toEqual([0, 0, 0, 0]); expect(heard()).toHaveLength(before + 1)
      const page = async () => (await host.ask({ session: id, limit: 10, chars: 500 })).page as { events: Array<{ type: string; data: { content: unknown; source?: object } }> }
      await waitFor(() => readLog(sb.logFile).filter(({ event, text }) => event === 'turn-done' && text === 'look').length === before + 1)
      const read = await page(), said = read.events.filter(({ type }) => type === 'user/message')
      expect(said.map(({ data }) => data)).toEqual([{ content: [{ type: 'text', text: 'look' }, { type: 'image' }, { type: 'image' }], source: { kind: 'user', speaker: expect.any(Object), request_id: `${harness}-1` } }]); expect(JSON.stringify(read)).not.toContain('/kept/by/')
    }
    expect(all).toEqual([false, false]); const kept = readdirSync(join(sb.cliHome, 'pictures')); expect(kept).toHaveLength(4); expect(kept.every(name => (statSync(join(sb.cliHome, 'pictures', name)).mode & 0o777) === 0o600)).toBe(true)
    proc.child.kill('SIGTERM'); await proc.closed
  }, 30_000)

  it('dispatches asks concurrently without blocking the next ask, and reads held session pages via logOf', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy(['--id', 'agy-concurrent'])
    sb.writeDelegate(host.baseUrl)

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    const opened = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })
    const sid = opened.did.id as string
    expect(sid).toBe('antigravity:agy-concurrent')

    for (const n of [1, 2]) {
      await host.ask({ session: sid, text: 'hello-log', request_id: `r-${String(n)}` })
      await waitFor(() => readLog(sb.logFile).filter(e => e.event === 'turn-done' && e.text === 'hello-log').length === n)
    }

    await host.ask({ session: sid, text: '[[delay:1500]] slow-turn' })
    const pSlowStop = host.ask({ does: { do: 'stop', session: sid } })
    const pAns = host.ask({ does: { do: 'answer', session: sid, key: 'missing-key', option: 'once' } })
    const pPage = host.ask({ session: sid, limit: 10, chars: 500 })

    const [ansRes, pageAns] = await Promise.all([pAns, pPage])
    expect(ansRes.did).toEqual({ ok: false, code: 'gone' })
    // The same words twice, one after the other: the first were over when their turn was.
    expect(pageAns.page?.events?.flatMap((event: any) => event.type === 'user/message' ? [event.data.source?.request_id] : [])).toEqual(['r-1', 'r-2'])
    expect(['working', 'idle']).toContain(pageAns.page?.now?.state)
    expect(JSON.stringify(pageAns.page)).toContain('reply:hello-log')
    expect((pageAns.page.events as { data: { source?: Record<string, unknown> } }[]).flatMap(({ data }) => data.source?.request_id ?? [])).toEqual(['r-1', 'r-2'])
    expect((await pSlowStop).did).toEqual({ ok: true, stopped: true })
    // Nobody has the page open when this is taken up: with the next report it is known all the same
    void host.ask({ session: sid, text: '[[delay:300]] slow-turn', request_id: 'r-4' }); expect((await host.ask({ session: sid, text: 'last', request_id: 'r-5' })).said).toEqual({ delivered: 'queued', until: 'turn' })
    await waitFor(() => readFileSync(join(sb.cliHome, 'said.jsonl'), 'utf8').trim().split('\n').some(line => { const { request_id, place } = JSON.parse(line) as Record<string, unknown>; return request_id === 'r-5' && typeof place === 'number' }))
    // To an agent that may speak there, what somebody else has said is not told as read.
    const helper = { id: 'mcp:helper', name: 'Helper' }, owner = { kind: 'owner', id: 'u-1', name: 'Morgan' }, back = async (speaker: object): Promise<unknown> => (await host.ask({ does: { do: 'recall', session: sid, said: 'r-5', speaker, by: 'd-1' } })).did
    expect((await host.ask({ does: { do: 'lets', session: sid, agent: helper, on: true, by: 'd-1', speaker: owner }, request: 'l-1' })).did).toMatchObject({ ok: true }); expect([await back({ kind: 'agent', ...helper }), await back(owner)]).toEqual([{ ok: true, recalled: false, why: 'gone' }, { ok: true, recalled: false, why: 'read' }])
    proc.child.kill('SIGTERM')
    await proc.closed
  })

  it('at a host of an earlier version, which has no line for actions, whoever waits brings the page that is asked for', async () => {
    const host = await createMockHost({ older: true }), sb = makeSandbox(), known = join(sb.home, '.claude', 'sessions')
    sb.writeDelegate(host.baseUrl); mkdirSync(known, { recursive: true })
    writeFileSync(join(known, '99.json'), JSON.stringify({ pid: process.pid, sessionId: 'cc-1', name: 'Release', cwd: sb.work, status: 'idle', statusUpdatedAt: Date.now() }))
    sb.spawnReport(host.baseUrl, ['--open', sb.work, '--files'])
    const all = await waitFor(() => host.waiting('page') > 6 && host.waiting('page'))
    const brought = await Promise.all(Array.from({ length: all }, () => host.ask({ session: 'claude-code:cc-1', limit: 10, chars: 500 })))
    expect(brought.map(({ page, did }) => [page?.now?.state, did])).toEqual(Array(all).fill(['idle', undefined]))
  })

  it('gives files of a session that was opened here, from the folder it was opened in', async () => {
    const host = await createMockHost(), sb = makeSandbox(); sb.installFakeAgy(['--id', 'files-agy']); sb.writeDelegate(host.baseUrl); writeFileSync(join(sb.work, 'made.md'), '# made'); writeFileSync(join(sb.home, 'beside.md'), '# beside')
    sb.spawnReport(host.baseUrl, ['--open', sb.work, '--files']); await waitFor(() => host.reports.length > 0)
    const { did } = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } }); expect(did).toMatchObject({ ok: true }); const session = did.id as string; await waitFor(() => host.reports.at(-1)!.body.sessions.some(row => row.id === session && row.files === true))
    const shown = await host.ask({ session, file: { path: 'made.md', beyond: true, look: true } }); expect(shown).toMatchObject({ beyond: false, shown: { kind: 'file', bytes: 6, absolutePath: realpathSync.native(join(sb.work, 'made.md')) } })
    expect(await host.ask({ session, file: { path: 'made.md', beyond: true } })).toMatchObject({ file: { version: shown.shown.version }, from: 0, data: Buffer.from('# made').toString('base64') })
    // From elsewhere, a session it did not tell of, and a version that is not there any more.
    expect(await host.ask({ session, file: { path: '~/beside.md', at: 7, beyond: true } })).toMatchObject({ refused: { code: 'outside' } }); expect(Object.keys(await host.ask({ session: 'antigravity:none', file: { path: 'made.md', beyond: true } }))).toEqual(['ask'])
    expect(Object.keys(await host.ask({ session, file: { path: 'made.md', beyond: true, from: 0, to: 6, version: '1-6' } }))).toEqual(['ask'])
  })

  it('open only allows folders inside --open roots (rejects /a/bc prefix trick and symlink escape with code folder)', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const allowed = join(sb.home, 'proj')
    const subAllowed = join(allowed, 'sub')
    const dotsAllowed = join(allowed, '..dots')
    const siblingPrefix = join(sb.home, 'proj2')
    const outside = join(sb.home, 'secret')
    mkdirSync(subAllowed, { recursive: true })
    mkdirSync(dotsAllowed, { recursive: true })
    mkdirSync(siblingPrefix, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const escapeLink = join(allowed, 'escape')
    symlinkSync(outside, escapeLink)

    const proc = sb.spawnReport(host.baseUrl, ['--open', allowed])
    await waitFor(() => host.reports.length >= 1)

    const rPrefix = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: siblingPrefix, asksFirst: true } })
    expect(rPrefix.did).toEqual({ ok: false, code: 'folder' })

    const rEscape = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: escapeLink, asksFirst: true } })
    expect(rEscape.did).toEqual({ ok: false, code: 'folder' })

    const rOk = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: subAllowed, asksFirst: true } })
    expect(rOk.did).toMatchObject({ ok: true, id: expect.stringMatching(/^antigravity:/) })

    // Folder whose name starts with '..' inside allowed root is valid
    const rDots = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: dotsAllowed, asksFirst: true } })
    expect(rDots.did).toMatchObject({ ok: true, id: expect.stringMatching(/^antigravity:/) })
    proc.child.kill('SIGTERM')
    await proc.closed
  })

  it('open reports the new session before sending its answer, and still answers even if that report fails', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    const eventsBefore = host.events.length
    const ans1 = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })
    expect(ans1.did.ok).toBe(true)
    const id1 = ans1.did.id as string
    const slice = host.events.slice(eventsBefore)
    const reportIdx = slice.findIndex(e => e.kind === 'report' && (e.detail.sessions as Array<{ id: string }>).some(s => s.id === id1))
    const answerIdx = slice.findIndex(e => e.kind === 'answer' && e.detail.ask === ans1.ask)
    expect(reportIdx).toBeGreaterThanOrEqual(0)
    expect(answerIdx).toBeGreaterThan(reportIdx)

    host.setFailNextReport(true)
    const ans2 = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })
    expect(ans2.did).toMatchObject({ ok: true, id: expect.stringMatching(/^antigravity:/) })
    proc.child.kill('SIGTERM')
    await proc.closed
  })

  it('rate-limits change-triggered reports to <= 1/s during token bursts and re-reports once when a change arrives mid-report', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)
    const opened = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })
    const sid = opened.did.id as string

    await new Promise(r => setTimeout(r, 1_100))
    const beforeCount = host.reports.length
    host.setReportDelay(250)
    await host.ask({ session: sid, text: '[[burst:35]]' })
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === '[[burst:35]]'))
    await waitFor(() => host.reports.slice(beforeCount).some(r => r.body.sessions.find(s => s.id === sid)?.said?.text?.includes('w34')), 3_000)
    const burstReports = host.reports.slice(beforeCount)
    expect(burstReports.length).toBeLessThanOrEqual(3)
    expect(burstReports.length).toBeGreaterThanOrEqual(1)
    proc.child.kill('SIGTERM')
    await proc.closed
  })

  it('keeps working while host is down, resumes reporting when host returns, and deduplicates retried request via SessionsDoer', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    const openReq = { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }
    const ans1 = await host.ask({ does: openReq, request: 'req-dedup-1' })
    expect(ans1.did.ok).toBe(true)
    const sid = ans1.did.id as string

    await host.ask({ session: sid, text: '[[delay:300]] offline-work' })
    host.setDown(true)
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === '[[delay:300]] offline-work'))
    const reportsWhileDown = host.reports.length
    host.setDown(false)

    const ansRetry = await host.ask({ does: openReq, request: 'req-dedup-1' })
    expect(ansRetry.did).toEqual(ans1.did)
    expect(readLog(sb.logFile).filter(e => e.event === 'boot')).toHaveLength(1)
    await waitFor(() => host.reports.length > reportsWhileDown, 12_000)
    proc.child.kill('SIGTERM')
    await proc.closed
  }, 20_000)

  it('words to a session that is only being taken up again do not hold up those to another, and stay in their order', async () => {
    const host = await createMockHost(), sb = makeSandbox(), known = join(sb.home, '.claude', 'sessions')
    sb.installFakeAgy(['--resume-delay', '1500'])
    sb.writeDelegate(host.baseUrl); mkdirSync(known, { recursive: true })
    writeFileSync(join(known, '88.json'), JSON.stringify({ pid: process.pid, sessionId: 'cc-2', name: 'Window', cwd: sb.work, status: 'idle', statusUpdatedAt: Date.now() }))
    const before = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)
    const sid = (await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })).did.id as string
    before.child.kill('SIGTERM'); await before.closed

    const reported = host.reports.length
    sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length > reported)
    const came: string[] = [], told = (name: string, said: Promise<Record<string, any>>) => said.then(answer => { came.push(`${name}: ${String(answer.said.delivered ?? answer.said.why)}`) })
    await Promise.all([told('first', host.ask({ session: sid, text: 'first' })), told('second', host.ask({ session: sid, text: 'second' })), told('window', host.ask({ session: 'claude-code:cc-2', text: 'third' }))])
    expect(came[0]).toBe('window: off')
    expect(came.sort()).toEqual(['first: steered', 'second: queued', 'window: off'])
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === 'second'))
    expect(readLog(sb.logFile).filter(e => e.event === 'turn-done').map(e => e.text)).toEqual(['first', 'second'])
  })

  it('says what became of each word that came while a session was being taken up: sent twice, stopped meanwhile, or not taken up at all', async () => {
    const host = await createMockHost(), sb = makeSandbox()
    sb.writeDelegate(host.baseUrl)
    const starts = async (...args: string[]) => {
      const reported = host.reports.length
      sb.installFakeAgy(args)
      const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work])
      await waitFor(() => host.reports.length > reported)
      return async () => { proc.child.kill('SIGTERM'); await proc.closed }
    }
    const turns = () => readLog(sb.logFile).filter(e => e.event === 'turn-done').map(e => e.text)
    const waits = () => (JSON.parse(readFileSync(join(sb.cliHome, 'acp', 'sessions.json'), 'utf8')) as Record<string, { waits: { text: string }[] }>)[sid]!.waits.map(w => w.text)
    const say = async (text: string, request_id: string) => (await host.ask({ session: sid, text, request_id })).said as Record<string, unknown>
    let ends = await starts()
    const sid = (await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })).did.id as string
    await ends()

    ends = await starts('--resume-delay', '400')
    expect(await Promise.all([say('one', 'r-1'), say('one', 'r-1')])).toEqual([{ delivered: 'steered' }, { delivered: 'steered', replayed: true }])
    await waitFor(() => turns().length === 1)
    await ends()

    // A stop holds for all that was said before it.
    ends = await starts('--resume-delay', '1500')
    const words = Promise.all([say('two', 'r-2'), say('three', 'r-3')])
    await waitFor(() => waits().length === 2)
    expect((await host.ask({ does: { do: 'stop', session: sid } })).did).toEqual({ ok: true, stopped: true })
    expect(await words).toEqual([{ delivered: 'queued', until: 'turn' }, { delivered: 'queued', until: 'turn' }])
    await ends()

    await starts('--resume-delay', '400', '--unknown-resume')
    expect(await Promise.all([say('four', 'r-4'), say('five', 'r-5')])).toEqual([{ code: 'unknown-session' }, { code: 'unknown-session' }])
    // What was refused may come again under its number.
    expect(await say('five', 'r-5')).toEqual({ code: 'unknown-session' })
    expect(waits()).toEqual(['two', 'three'])
    expect(turns()).toEqual(['one'])
  })

  it.each([['what the owner has said, and nothing of an agent\'s when its home says that was closed meanwhile', true, 'closed', false], ['what an agent has said, once its home has answered', false, '', true],
    ['nothing of an agent\'s alone when its home says that was closed meanwhile', false, 'closed', false], ['nothing that an agent said before the session was opened to it anew', false, 'anew', false]] as const)('started again, it goes on with %s', async (_what, own, meanwhile, goes) => {
    const host = await createMockHost(), sb = makeSandbox(), HELPER = { id: 'mcp:helper', name: 'Helper' }, OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }; sb.installFakeAgy(['--profile', 'agy']); sb.writeDelegate(host.baseUrl)
    const starts = async (): Promise<() => Promise<unknown>> => { const before = host.reports.length, { child, closed } = sb.spawnReport(host.baseUrl, ['--open', sb.work]); await waitFor(() => host.reports.length > before); return () => { child.kill('SIGTERM'); return closed } }, ends = await starts()
    const id = (await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, request: 'open-1' })).did.id as string, { did } = await host.ask({ does: { do: 'lets', session: id, agent: HELPER, on: true, by: 'd-1', speaker: OWNER }, request: 'l-1' }); expect(did).toMatchObject({ ok: true, opened: [{ id: HELPER.id }] })
    for (const [text, request_id, speaker] of [['first [[delay:20000]]', 'o-1', OWNER], ['of an agent', 'a-1', { kind: 'agent', ...HELPER }], ['their own', 'o-2', OWNER]] as const) if (own || request_id !== 'o-2') expect((await host.ask({ session: id, text, request_id, speaker, by: 'd-1', ...(speaker === OWNER ? {} : { browser: undefined }) })).said).toMatchObject({ delivered: request_id === 'o-1' ? 'steered' : 'queued' })
    const lets = join(sb.cliHome, 'lets.json'), open = (): Array<{ at: number }> => JSON.parse(readFileSync(lets, 'utf8')) as Array<{ at: number }>, said = (text: string): LogEntry | undefined => readLog(sb.logFile).find(row => row.event === 'turn-done' && String(row.text).includes(text))
    await ends(); if (meanwhile === 'closed') host.setAnswer({ close: [{ session: id, agent: HELPER.id, at: did.opened[0].at }] }); if (meanwhile === 'anew') writeFileSync(lets, JSON.stringify(open().map(one => ({ ...one, at: one.at + 1 }))))
    host.setReportDelay(700); const reports = host.reports.length, again = await starts(), answered = host.reports[reports]!.at; if (own) await waitFor(() => said('their own'))
    await waitFor(() => (JSON.parse(readFileSync(join(sb.cliHome, 'acp', 'sessions.json'), 'utf8')) as Record<string, { waits: unknown[] }>)[id]!.waits.length === 0); if (goes) await waitFor(() => said('of an agent')); await again()
    // What the owner says waits for nobody; an agent's words go in only when the home has answered, and not at all when they may not any more.
    expect(readLog(sb.logFile).filter(row => row.event === 'recv' && JSON.stringify(row).includes('of an agent')).map(row => row.at >= answered)).toEqual(goes ? [true] : []); expect(open()).toHaveLength(meanwhile === 'closed' ? 0 : 1)
  }, 60_000)

  it('has one ask no more for its owner at a browser that was let in, and for nobody else; says so at once, and of a closed one that it was so there', async () => {
    const host = await createMockHost(), sb = makeSandbox(), OWNER = { kind: 'owner', id: 'u-1', name: 'Morgan' }, logs = join(sb.home, '.claude', 'projects', '-work'); sb.installFakeAgy(['--profile', 'agy']); sb.writeDelegate(host.baseUrl); for (const dir of [logs, join(sb.home, '.claude', 'sessions')]) mkdirSync(dir, { recursive: true })
    for (const [name, mode] of [['shut-1', 'bypassPermissions'], ['shut-2', 'default']] as const) writeFileSync(join(logs, `${name}.jsonl`), `${JSON.stringify({ type: 'user', cwd: sb.work, entrypoint: 'cli', timestamp: new Date().toISOString(), message: { content: 'how many boxes?' } })}\n${JSON.stringify({ type: 'permission-mode', permissionMode: mode })}\n`)
    // One whose window stands open, too.
    writeFileSync(join(logs, 'on-1.jsonl'), `${JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' })}\n`); writeFileSync(join(sb.home, '.claude', 'sessions', 'on-1.json'), JSON.stringify({ pid: process.pid, sessionId: 'on-1', cwd: sb.work, status: 'idle' }))
    sb.spawnReport(host.baseUrl, ['--open', sb.work]); await waitFor(() => host.reports[0])
    const id = (await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true }, request: 'open-1' })).did.id as string, rows = (): Array<Record<string, any>> => host.reports.at(-1)!.body.sessions as never, row = (): Record<string, any> => rows().find(one => one.id === id)!
    expect(row()).toMatchObject({ ways: { asks: true }, asksFirst: true }); await waitFor(() => rows().some(one => String(one.id).includes(':shut-'))); expect(rows().filter(one => String(one.id).includes(':shut-')).map(one => [one.id, one.skipped]).sort()).toEqual([['claude-code:shut-1', true], ['claude-code:shut-2', undefined]]); expect(rows().find(one => one.id === 'claude-code:on-1')).toMatchObject({ state: 'idle', skipped: true })
    const asks = (more: object): Promise<Record<string, any>> => host.ask({ does: { do: 'asks', session: id, asksFirst: false, speaker: OWNER }, ...more }); const before = host.reports.length
    for (const [browser, request] of [[REFUSED_BROWSER, 'a-1'], [undefined, 'a-2']] as const) expect((await asks({ browser, request })).did).toMatchObject({ ok: false }); expect((await asks({ request: 'a-3', does: { do: 'asks', session: id, asksFirst: false, speaker: { kind: 'agent', id: 'mcp:helper', name: 'Helper' } } })).did?.ok).not.toBe(true); expect(host.reports.length).toBe(before)
    const { did } = await asks({ request: 'a-4' }); expect(did).toMatchObject({ ok: true, asksFirst: false, at: expect.any(Number), by: 'Morgan' }); expect(row()).toMatchObject({ asksFirst: false, asksSince: { at: did.at, by: 'Morgan' } })
    expect(readFileSync(join(sb.cliHome, 'said.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.do === 'asks').map(({ ok, asks_first }) => [ok, asks_first])).toContainEqual([true, false])
  }, 30_000)

  it('tells of the latest hundred of the sessions it opened, so that those in windows find room', async () => {
    const host = await createMockHost(), sb = makeSandbox(), acp = join(sb.cliHome, 'acp')
    sb.installFakeAgy(); sb.writeDelegate(host.baseUrl); mkdirSync(acp, { recursive: true })
    const row = (n: number) => ({ harness: 'antigravity', folder: sb.work, cliHome: join(acp, 'cli-homes', String(n)), name: `No. ${String(n)}`, asksFirst: true, waits: [], mtimeMs: 1_000 + n })
    writeFileSync(join(acp, 'sessions.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 130 }, (_, n) => [`antigravity:s-${String(n)}`, row(n)]))))
    // A person had some of them in a window before, and one more that was not gone on with: only that one is told of as closed.
    const agy = (...parts: string[]): string => join(sb.home, '.gemini', 'antigravity-cli', ...parts), had = ['s-0', 's-29', 's-129', 'other'], at = new Date().toISOString(); mkdirSync(agy('conversations'), { recursive: true })
    const db = new DatabaseSync(agy('conversation_summaries.db')); db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT, workspace_uris TEXT)')
    for (const id of had) { const logs = agy('brain', id, '.system_generated', 'logs'); mkdirSync(logs, { recursive: true }); writeFileSync(join(logs, 'transcript_full.jsonl'), ''); writeFileSync(agy('conversations', `${id}.db`), ''); db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(id, `Window ${id}`, at, JSON.stringify([pathToFileURL(sb.work).href])) } db.close()
    sb.spawnReport(host.baseUrl, ['--open', sb.work])
    const names = (await waitFor(() => host.reports[0]))!.body.sessions.map(s => s.name as string)
    expect(names).toEqual([...Array.from({ length: 100 }, (_, n) => `No. ${String(129 - n)}`), 'Window other'])
  })

  it('leaves those whose window is closed out first when there are too many', async () => {
    const host = await createMockHost(), sb = makeSandbox(), sessions = join(sb.home, '.claude', 'sessions'), logs = join(sb.home, '.claude', 'projects', '-work'), now = Date.now(); sb.writeDelegate(host.baseUrl); for (const dir of [sessions, logs]) mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 198; i++) writeFileSync(join(sessions, `${String(i)}.json`), JSON.stringify({ pid: process.pid, sessionId: `open-${String(i)}`, cwd: sb.work, status: 'idle', statusUpdatedAt: 1000 + i }))
    for (let i = 0; i < 4; i++) writeFileSync(join(logs, `shut-${String(i)}.jsonl`), `${JSON.stringify({ type: 'user', cwd: sb.work, entrypoint: 'cli', timestamp: new Date(now - i * 1000).toISOString(), message: { content: 'how many boxes?' } })}\n`)
    expect((await sb.runOnce(['user', 'report', '--home', host.baseUrl])).code).toBe(0)
    const ids = host.reports[0]!.body.sessions.map(s => String(s.id)); expect(ids).toHaveLength(200); expect(ids.filter(id => id.includes(':shut-'))).toEqual(['claude-code:shut-0', 'claude-code:shut-1'])
  })

  it('SIGTERM, or its terminal being closed, finishes acp.end() and exits 0; a second SIGTERM during slow shutdown exits 1 immediately', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
      const reported = host.reports.length, proc1 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
      await waitFor(() => host.reports.length > reported)
      await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true } })
      const childPid = readLog(sb.logFile).filter(e => e.event === 'boot').at(-1)!.pid
      expect(isAlive(childPid)).toBe(true)
      proc1.child.kill(signal)
      expect(await proc1.closed).toEqual({ code: 0, signal: null })
      await waitFor(() => !isAlive(childPid))
    }

    const sb2 = makeSandbox()
    sb2.installFakeAgy(['--ignore-eof'])
    sb2.writeDelegate(host.baseUrl)
    const proc2 = sb2.spawnReport(host.baseUrl, ['--open', sb2.work])
    await waitFor(() => host.reports.some(r => r.body.folders?.includes(realpathSync(sb2.work))))
    await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb2.work, asksFirst: true } })
    const childPid2 = readLog(sb2.logFile).find(e => e.event === 'boot')!.pid
    expect(isAlive(childPid2)).toBe(true)
    proc2.child.kill('SIGTERM')
    await new Promise(r => setTimeout(r, 80))
    proc2.child.kill('SIGTERM')
    const exit2 = await proc2.closed
    expect(exit2.code).toBe(1)
    expect(isAlive(childPid2)).toBe(true)
    for (const b of readLog(sb2.logFile).filter(e => e.event === 'boot')) {
      try { process.kill(-b.pid, 'SIGKILL') } catch { /* gone */ }
      try { process.kill(b.pid, 'SIGKILL') } catch { /* gone */ }
    }
  })

  it('allows only one --open instance per A2A_CLI_HOME and recovers cleanly after kill -9', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const proc1 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    // Second instance in same A2A_CLI_HOME fails with code 1 (SQLite BEGIN EXCLUSIVE held by proc1)
    const dup = await sb.runOnce(['user', 'report', '--interval', '10', '--home', host.baseUrl, '--open', sb.work])
    expect(dup.code).toBe(1)
    expect(dup.stderr).toMatch(/already|busy|another/i)

    // Kill first with SIGKILL -> OS releases SQLite lock immediately; next instance starts cleanly
    proc1.child.kill('SIGKILL')
    await proc1.closed

    const beforeCount = host.reports.length
    const proc2 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length > beforeCount)
    proc2.child.kill('SIGTERM')
    expect((await proc2.closed).code).toBe(0)
  })

  it('after kill -9 and restart, opened sessions stay on the list and queued waits resume automatically', async () => {
    const host = await createMockHost()
    const sb = makeSandbox()
    sb.installFakeAgy()
    sb.writeDelegate(host.baseUrl)

    const proc1 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.length >= 1)

    const opened = await host.ask({ does: { do: 'open', harness: 'antigravity', folder: sb.work, asksFirst: true, name: 'Survives Kill' } })
    const sid = opened.did.id as string
    await host.ask({ session: sid, text: '[[delay:5000]] interrupted' })
    await host.ask({ session: sid, text: 'resume-after-sigkill' })

    proc1.child.kill('SIGKILL')
    await proc1.closed

    const reportsBefore = host.reports.length
    const proc2 = sb.spawnReport(host.baseUrl, ['--open', sb.work])
    await waitFor(() => host.reports.slice(reportsBefore).some(r => r.body.sessions.some(s => s.id === sid && s.name === 'Survives Kill')))
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === 'resume-after-sigkill'))
    const done = readLog(sb.logFile).filter(e => e.event === 'turn-done').map(e => e.text)
    expect(done).toContain('resume-after-sigkill')
    expect(done).not.toContain('[[delay:5000]] interrupted')
    proc2.child.kill('SIGTERM')
    expect((await proc2.closed).code).toBe(0)
  })

  it('paces GET /asked when upstream returns immediate empty 200 { ok: true } instead of tight-spinning', async () => {
    let askedPolls = 0
    const fastEmptyHost = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'POST' && url.pathname === '/__dsh_a2a/user/sessions') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, count: 0 }))
          return
        }
        if (req.method === 'GET' && url.pathname === '/__dsh_a2a/user/sessions/asked') {
          askedPolls += 1
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404).end('{}')
      })
    })
    await new Promise<void>(r => fastEmptyHost.listen(0, '127.0.0.1', r))
    const baseUrl = `http://127.0.0.1:${String((fastEmptyHost.address() as { port: number }).port)}`
    const sb = makeSandbox()
    sb.writeDelegate(baseUrl)
    try {
      const proc = sb.spawnReport(baseUrl, ['--open', sb.work])
      await waitFor(() => askedPolls >= 1, 10_000)
      await new Promise(r => setTimeout(r, 1_500))
      const pollsAfter1500ms = askedPolls
      proc.child.kill('SIGTERM')
      expect((await proc.closed).code).toBe(0)
      // 3 page loops + 1 does loop => at most ~10 polls in 1.5s (vs thousands if tight-spinning)
      expect(pollsAfter1500ms).toBeLessThanOrEqual(12)
    } finally {
      fastEmptyHost.closeAllConnections()
      fastEmptyHost.close()
    }
  })

  it('waits the configured interval during an outage instead of hammering reports every second', async () => {
    let attemptsWhileDown = 0
    let down = false
    const countedHost = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (down) {
          if (req.method === 'POST' && url.pathname === '/__dsh_a2a/user/sessions') attemptsWhileDown += 1
          res.writeHead(503).end('{}')
          return
        }
        if (req.method === 'POST' && url.pathname === '/__dsh_a2a/user/sessions') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, count: 0 }))
          return
        }
        if (req.method === 'GET' && url.pathname === '/__dsh_a2a/user/sessions/asked') {
          setTimeout(() => { if (!res.writableEnded) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true })) }, 2_000)
          return
        }
        res.writeHead(404).end('{}')
      })
    })
    await new Promise<void>(r => countedHost.listen(0, '127.0.0.1', r))
    const baseUrl = `http://127.0.0.1:${String((countedHost.address() as { port: number }).port)}`
    const sb = makeSandbox()
    sb.writeDelegate(baseUrl)
    try {
      const proc = sb.spawnReport(baseUrl, ['--interval', '60', '--open', sb.work])
      await new Promise(r => setTimeout(r, 300))
      down = true
      countedHost.closeAllConnections()
      await new Promise(r => setTimeout(r, 2_200))
      expect(attemptsWhileDown).toBe(0)
      proc.child.kill('SIGTERM')
      expect((await proc.closed).code).toBe(0)
    } finally {
      countedHost.closeAllConnections()
      countedHost.close()
    }
  })

  it.each([
    { selection: 'default sources', flags: [], left: true },
    { selection: 'four sources', flags: ['--sources', 'claude-code,antigravity,codex,pi-web'], left: false },
  ])('goes on with a session that was closed, though the harness it runs stands among the open ones, and gives it back when it is opened in a window ($selection)', async ({ flags, left }) => {
    const host = await createMockHost()
    const sb = makeSandbox()
    const projDir = join(sb.home, '.claude', 'projects', 'proj-mesh')
    sb.installFakeClaude(['--profile', 'claude-code', '--registers', '--claude-log-dir', projDir])
    sb.writeDelegate(host.baseUrl)
    mkdirSync(projDir, { recursive: true })
    const rawId = 'mesh-closed-1'
    const ts = new Date(Date.now() - 3_600_000).toISOString()
    const realWork = realpathSync(sb.work)
    writeFileSync(join(projDir, `${rawId}.jsonl`), [
      JSON.stringify({ type: 'user', entrypoint: 'cli', cwd: realWork, customTitle: 'Mesh Closed Chat', timestamp: ts, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', cwd: realWork, timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }),
    ].join('\n') + '\n')

    // One of a trial, in a folder whose sessions are to be left out
    const trial = join(realWork, 'trials')
    mkdirSync(trial)
    writeFileSync(join(projDir, 'mesh-trial-1.jsonl'), JSON.stringify({ type: 'user', entrypoint: 'cli', cwd: trial, timestamp: ts, message: { role: 'user', content: 'a trial' } }) + '\n')

    // Its window ended without a word, and left the file that says it is there; or it was closed as usual
    const ccSess = join(sb.home, '.claude', 'sessions')
    mkdirSync(ccSess, { recursive: true })
    if (left) writeFileSync(join(ccSess, '99999999.json'), JSON.stringify({ pid: 99_999_999, sessionId: rawId, cwd: realWork, status: 'idle', statusUpdatedAt: Date.now() - 3_600_000 }))

    const proc = sb.spawnReport(host.baseUrl, ['--open', sb.work, '--skip', 'trials', ...flags])
    // 1. Reporter advertises the closed session in body.closed
    const firstWithClosed = await waitFor(() => host.reports.find(r => r.body.closed?.some(c => c.id === `claude-code:${rawId}`)), 10_000)
    expect(firstWithClosed.body.closed).toContainEqual(expect.objectContaining({ id: `claude-code:${rawId}`, name: 'Mesh Closed Chat', folder: realWork }))
    expect(firstWithClosed.body.closed).toHaveLength(1)
    expect(firstWithClosed.body.sessions).toEqual([expect.objectContaining({ id: `claude-code:${rawId}`, name: left ? 'work' : 'Mesh Closed Chat', state: 'stopped', why: 'exited', mute: 'exited' })])

    // 2. Adopt via `does: { do: 'open', session }` without folder/name
    const adopted = await host.ask({ does: { do: 'open', harness: 'claude-code', session: `claude-code:${rawId}`, asksFirst: true }, request: 'mesh-adopt-1', browser: ALLOWED_BROWSER })
    expect(adopted.did).toEqual({ ok: true, id: `claude-code:${rawId}`, folder: realWork })

    // 3. Report now lists strictly 1 held row in sessions[] and drops it from closed[]
    const afterAdopt = await waitFor(() => host.reports.at(-1)?.body.sessions.some(s => s.id === `claude-code:${rawId}` && s.folder === realWork) ? host.reports.at(-1) : undefined, 10_000)
    expect(afterAdopt.body.sessions.filter(s => s.id === `claude-code:${rawId}`)).toHaveLength(1)
    expect(afterAdopt.body.closed?.some(c => c.id === `claude-code:${rawId}`)).toBe(false)
    // Its program takes its file along when it is stopped after a rest
    for (const name of readdirSync(ccSess).filter(name => name !== '99999999.json')) rmSync(join(ccSess, name))

    // What is said to it from the page is the owner's there, and the same words of an hour ago are not
    const speaker = { kind: 'owner', id: 'u-1', name: 'Morgan' }
    expect((await host.ask({ session: `claude-code:${rawId}`, text: 'hi', speaker, request_id: 'hi-1' })).said).toEqual({ delivered: 'steered' })
    await waitFor(() => readLog(sb.logFile).some(e => e.event === 'turn-done' && e.text === 'hi'))
    const { events } = (await host.ask({ session: `claude-code:${rawId}`, limit: 10, chars: 500 })).page as { events: Array<{ type: string; data: Record<string, unknown> }> }
    expect(events.filter(e => e.type === 'user/message').map(e => e.data.source)).toEqual([{ kind: 'user' }, { kind: 'user', speaker, request_id: 'hi-1' }])

    // Its program ends in the middle of a round: it is held here all the same, and not told as a closed one beside that
    await host.ask({ session: `claude-code:${rawId}`, text: '[[crash]]' })
    const broken = await waitFor(() => host.reports.find(r => r.body.sessions.some(s => s.id === `claude-code:${rawId}` && s.why === 'exited' && s.folder === realWork)), 10_000)
    expect(broken.body.closed).toEqual([])

    // 4. Simulate owner reopening the session in terminal (~/.claude/sessions/<pid>.json with a live non-ACP pid)
    writeFileSync(join(ccSess, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: rawId, cwd: realWork, status: 'idle', statusUpdatedAt: Date.now() }))

    // 5. Speaking now is refused and triggers immediate handoff back to the native window (no longer held, still strictly 1 row!)
    const refusedSay = await host.ask({ session: `claude-code:${rawId}`, text: 'hello while terminal open' })
    expect(refusedSay.said).toMatchObject({ code: 'in-window' })
    const handedBack = await waitFor(() => {
      const last = host.reports.at(-1)?.body
      const rows = last?.sessions.filter(s => s.id === `claude-code:${rawId}`) ?? []
      return rows.length === 1 && rows[0]!.folder === undefined ? rows[0] : undefined
    }, 10_000)
    expect(handedBack.id).toBe(`claude-code:${rawId}`)
    expect(handedBack.asksFirst).toBeUndefined()
    // What was closed before is told of as such, but never beside the one it has become.
    expect(host.reports.every(({ body: { sessions } }) => new Set(sessions.map(s => s.id)).size === sessions.length)).toBe(true)

    proc.child.kill('SIGTERM')
    expect((await proc.closed).code).toBe(0)
  })
})
