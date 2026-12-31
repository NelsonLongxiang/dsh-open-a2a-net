// @vitest-environment node
/**
 * Machine-side tests for renaming across all 4 non-DSH harnesses:
 * - Claude Code & Antigravity windows (idle, working, draft, dialog, process changed, rename-unconfirmed, deputy blocked, Windows console without web suffix)
 * - Codex via short-lived `codex app-server` stdio JSON-RPC (window open & closed, `shows: 'reopen'`, raw error hidden)
 * - Pi Web via `PATCH /api/sessions/<id>` (live & server absent)
 * - SessionsDoer `rename-unconfirmed` idempotency and `said.jsonl` zero name leakage.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionsDoer } from '../../src/harness-sessions.ts'
import { indexedReader } from '../../src/reported-chats.ts'
import { AT_WORK, BEGAN, CONSOLE, deskWith, SCREENS, type Desk } from '../desk.ts'
import { mkdtempSync } from '../temp-dirs.ts'

vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin' }))

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

const OWNER = { kind: 'owner' as const, id: 'u-1', name: 'Owner' }
const DEPUTY = { kind: 'owner' as const, id: 'u-1', name: 'Owner', via: { id: 'd-1', name: 'Deputy' } }
const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`

async function deskSayer(first: Partial<Desk> = {}, more: object = {}) {
  const desk = deskWith(first), folder = join(desk.home, 'cli'), logged: string[] = []
  vi.stubEnv('PATH', desk.path); vi.stubEnv('SystemRoot', desk.windows); vi.resetModules(); mkdirSync(folder)
  const { sayer } = await import('../../cli/say.mjs')
  const program = sayer(desk.home, folder, (m: string) => { logged.push(m) }, more)
  const notes = () => existsSync(join(folder, 'said.jsonl'))
    ? readFileSync(join(folder, 'said.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    : []
  return { ...desk, folder, logged, program, notes }
}

const hurry = (step = 700): void => { let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now += step) }

describe('window rename (Claude Code, Antigravity, Windows console)', () => {
  it('renames Claude Code and Antigravity windows at rest and while working, without writing the name into said.jsonl', async () => {
    for (const harness of ['claude-code', 'antigravity'] as const) {
      const d = await deskSayer({ harness, by: 'tmux' })
      const secret = 'HarborSecret_771'
      expect(await d.program.rename(d.id, secret, OWNER, 'rn-idle')).toEqual({ ok: true, name: secret, shows: 'now' })
      expect(d.typed()).toEqual([`${pasted(`/rename ${secret}`)}\r`])

      // Working state also renames cleanly without opening a new turn
      if (harness === 'claude-code') d.session({ status: 'busy', statusUpdatedAt: Date.now() })
      else d.log({ type: 'USER_INPUT', step_index: 1, content: 'working' })
      d.set({ screen: SCREENS[harness]('', { foot: AT_WORK[harness] }) })
      const second = 'SouthDock_882'
      expect(await d.program.rename(d.id, second, OWNER, 'rn-work')).toEqual({ ok: true, name: second, shows: 'now' })
      expect(d.typed()).toHaveLength(2)

      // said.jsonl keeps characters count only, never the name text
      const raw = readFileSync(join(d.folder, 'said.jsonl'), 'utf8')
      expect(raw).not.toContain(secret)
      expect(raw).not.toContain(second)
      expect(d.notes()).toEqual([
        expect.objectContaining({ do: 'rename', session: d.id, characters: secret.length, request_id: 'rn-idle' }),
        expect.objectContaining({ do: 'rename', session: d.id, characters: second.length, request_id: 'rn-work' }),
      ])
    }
  })

  it('goes in beside what stands in the box of Claude Code: half a line is put aside, which its program brings back by itself, and a suggestion does not count', async () => {
    const names = (d: Awaited<ReturnType<typeof deskSayer>>, name: string): Promise<object> => d.program.rename(d.id, name, OWNER, `rn-${name}`), typed = (name: string): string => `\u0013${pasted(`/rename ${name}`)}\r`
    for (const by of ['tmux', 'Terminal'] as const) { const d = await deskSayer({ by, screen: SCREENS['claude-code']('half typed draft') }); expect(await names(d, 'Dock'), by).toEqual({ ok: true, name: 'Dock', shows: 'now' }); expect(d.typed()).toEqual([typed('Dock')]) }
    const more = { says: false, consoles: (id: string) => id === `claude-code:${CONSOLE}` ? { pid: process.pid, start: BEGAN } : undefined }
    for (const its of [{ screen: SCREENS['claude-code']('half typed draft') }, { screen: SCREENS['claude-code']('/compact'), ahead: true }]) { const d = await deskSayer({ by: 'console', ...its }, more); expect(await names(d, 'Pier')).toEqual({ ok: true, name: 'Pier', shows: 'now' }); expect(d.typed()).toEqual([typed('Pier')]) }
  })

  it('refuses what cannot be put aside, dialog, view, changed process, and deputy without typing a single key', async () => {
    const { boxOf } = await import('../../cli/say.mjs')
    const rule = '\x1b[38;5;244m' + '─'.repeat(80)
    const ghostScreen = `${rule}\n\x1b[39m❯\u00a0\x1b[2mRun the tests\x1b[0m\n${rule}\n  \x1b[38;5;248m? for shortcuts\x1b[39m\n`
    const draftScreen = `${rule}\n\x1b[39m❯\u00a0half typed\x1b[2m suggestion\x1b[0m\n${rule}\n  \x1b[38;5;248m? for shortcuts\x1b[39m\n`
    expect(boxOf('claude-code', ghostScreen)?.text).toBe('')
    expect(boxOf('claude-code', draftScreen)?.text).toBe('half typed')

    // Half a command does not come back by itself, one thing at a time can be put aside, and Antigravity has no key for it.
    for (const [harness, screen] of [['claude-code', SCREENS['claude-code']('/compact and')], ['claude-code', SCREENS['claude-code']('half', { above: '◐ medium · /effort · draft stashed' })], ['antigravity', SCREENS.antigravity('half typed draft')]] as const) {
      const d = await deskSayer({ harness, screen })
      expect(await d.program.rename(d.id, 'ShouldNotType', OWNER, 'rn-draft')).toEqual({ ok: false, code: 'window', why: 'draft' })
      expect(d.typed()).toEqual([])
    }
    // Dialog open on disk
    const dlg = await deskSayer({ harness: 'claude-code' })
    dlg.session({ status: 'waiting', statusUpdatedAt: Date.now() })
    expect(await dlg.program.rename(dlg.id, 'NoDlg', OWNER, 'rn-dlg')).toEqual({ ok: false, code: 'window', why: 'dialog' })
    expect(dlg.typed()).toEqual([])
    // Dialog / subview on screen (no input box)
    const view = await deskSayer({ harness: 'antigravity', screen: 'Select an option:\n> 1. Yes\n  2. No\n' })
    expect(await view.program.rename(view.id, 'NoView', OWNER, 'rn-view')).toEqual({ ok: false, code: 'window', why: 'view' })
    expect(view.typed()).toEqual([])
    // Process changed (not in front of tty)
    const moved = await deskSayer({ harness: 'claude-code', front: 99999 })
    expect(await moved.program.rename(moved.id, 'NoProc', OWNER, 'rn-proc')).toEqual({ ok: false, code: 'window', why: 'closed' })
    expect(moved.typed()).toEqual([])
    // Deputy refused before touching window
    const dep = await deskSayer({ harness: 'claude-code' })
    expect(await dep.program.rename(dep.id, 'NoDep', DEPUTY, 'rn-dep')).toEqual({ ok: false, code: 'owner-voice-required' })
    expect(dep.typed()).toEqual([])
  })

  it('returns rename-unconfirmed when disk title does not change within 5 s, and SessionsDoer keeps that request_id', async () => {
    const d = await deskSayer({ harness: 'claude-code', renames: 'lost' })
    hurry()
    expect(await d.program.rename(d.id, 'NeverChanged', OWNER, 'rn-lost')).toEqual({ ok: false, code: 'rename-unconfirmed' })
    expect(d.typed()).toHaveLength(1)

    // SessionsDoer keeps `rename-unconfirmed` under the same request_id so retries never type twice
    let calls = 0
    const doer = new SessionsDoer(undefined, { warn: () => {} }, undefined, undefined, async () => {
      calls += 1
      return calls === 1 ? { ok: false, code: 'rename-unconfirmed' } : { ok: true, name: 'x', shows: 'now' }
    })
    const what = { do: 'rename' as const, session: d.id, name: 'NeverChanged', speaker: OWNER }
    expect(await doer.do(what, 'req-keep')).toEqual({ ok: false, code: 'rename-unconfirmed' })
    expect(await doer.do(what, 'req-keep')).toEqual({ ok: false, code: 'rename-unconfirmed' })
    expect(await doer.do({ ...what, name: 'Other' }, 'req-keep')).toEqual({ ok: false, code: 'request-id-conflict' })
    expect(calls).toBe(1)
  })

  it('renames through Windows console without appending the web suffix and verifies console pid/start', async () => {
    const d = await deskSayer({ by: 'console', harness: 'claude-code' }, {
      says: false,
      consoles: (id: string) => id === `claude-code:${CONSOLE}` ? { pid: process.pid, start: BEGAN } : undefined,
    })
    const nextName = 'WinConsoleDock'
    expect(await d.program.rename(d.id, nextName, OWNER, 'rn-win')).toEqual({ ok: true, name: nextName, shows: 'now' })
    expect(d.typed()).toEqual([`${pasted(`/rename ${nextName}`)}\r`])
    expect(d.typed()[0]).not.toContain('本人从网页发来')
    // Half a command in Windows console is refused without typing
    d.set({ screen: SCREENS['claude-code']('/unsent text') })
    expect(await d.program.rename(d.id, 'NoDraft', OWNER, 'rn-win-draft')).toEqual({ ok: false, code: 'window', why: 'draft' })
    expect(d.typed()).toHaveLength(1)
  })
})

describe('Codex rename via short-lived codex app-server', () => {
  const CODEX_ID = '019b0000-0000-7000-8000-000000000042'

  function setupCodexHome(mode: 'ok' | 'error' | 'silent', openLock: boolean, signedIn = true) {
    const root = mkdtempSync(join(tmpdir(), 'a2a-codex-rename-'))
    const home = join(root, 'home'), codexDir = join(home, '.codex')
    const rolloutDir = join(codexDir, 'sessions', '2026', '12', '28')
    const rolloutPath = join(rolloutDir, `rollout-2026-12-28T10-00-00-${CODEX_ID}.jsonl`)
    mkdirSync(rolloutDir, { recursive: true })
    writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: '/work', source: 'cli' } }) + '\n')
    writeFileSync(join(codexDir, 'session_index.jsonl'), JSON.stringify({ id: CODEX_ID, thread_name: 'Old codex' }) + '\n')
    if (openLock) {
      mkdirSync(join(codexDir, 'thread-writer-locks'), { recursive: true })
      writeFileSync(join(codexDir, 'thread-writer-locks', `${CODEX_ID}.lock`), '')
    }
    writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}\n')
    const fakeBin = join(root, 'codex')
    writeFileSync(fakeBin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), rl = require('node:readline')
if (process.argv[2] === 'queue' && process.argv[3] === '--help') {
  process.stdout.write('Usage: codex queue --thread <ID> --message <TEXT> [--resume]\\n')
  process.exit(0)
}
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  process.exit(${signedIn ? '0' : '1'})
}
if (process.argv[2] !== 'app-server') process.exit(2)
rl.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.id === 1 && m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: 'fake-codex' } }) + '\\n')
  } else if (m.id === 2 && m.method === 'thread/name/set') {
    if (${JSON.stringify(mode)} === 'silent') { process.exit(0) }
    if (${JSON.stringify(mode)} === 'error') {
      process.stdout.write(JSON.stringify({ id: 2, error: { code: -32600, message: 'SECRET_CODEX_INTERNAL_PATH_/Users/nobody' } }) + '\\n')
      return
    }
    const idx = path.join(process.env.CODEX_HOME, 'session_index.jsonl')
    fs.appendFileSync(idx, JSON.stringify({ id: m.params.threadId, thread_name: m.params.name }) + '\\n')
    process.stdout.write(JSON.stringify({ id: 2, result: {} }) + '\\n')
  }
})
`)
    chmodSync(fakeBin, 0o755)
    return { root, home, fakeBin }
  }

  it('renames Codex both with an open window lock and when closed, returning shows: reopen and hiding raw error text', async () => {
    const { renameCodex } = await import('../../cli/session-delivery.mjs')
    for (const openLock of [true, false]) {
      const { home, fakeBin } = setupCodexHome('ok', openLock)
      const reader = indexedReader('codex', () => false)
      expect((await reader.sessions(home)).map(r => [r.id, r.name])).toEqual([[`codex:${CODEX_ID}`, 'Old codex']])
      const res = await renameCodex(home, reader, fakeBin, CODEX_ID, openLock ? 'Open dock' : 'Closed dock')
      expect(res).toEqual({ ok: true, name: openLock ? 'Open dock' : 'Closed dock', shows: 'reopen' })
      expect((await reader.sessions(home))[0]?.name).toBe(openLock ? 'Open dock' : 'Closed dock')
    }

    // Error from Codex never leaks raw message
    const errEnv = setupCodexHome('error', false)
    const errReader = indexedReader('codex', () => false)
    await errReader.sessions(errEnv.home)
    const refused = await renameCodex(errEnv.home, errReader, errEnv.fakeBin, CODEX_ID, 'Fail dock')
    expect(refused).toEqual({ ok: false, code: 'failed' })
    expect(JSON.stringify(refused)).not.toContain('SECRET_CODEX_INTERNAL_PATH')

    // Server exits after request without answering -> rename-unconfirmed
    const silentEnv = setupCodexHome('silent', false)
    const silentReader = indexedReader('codex', () => false)
    await silentReader.sessions(silentEnv.home)
    expect(await renameCodex(silentEnv.home, silentReader, silentEnv.fakeBin, CODEX_ID, 'Silent dock')).toEqual({ ok: false, code: 'rename-unconfirmed' })
  })

  it('codexRenameBinary shares codexBinary verification (A2A_CODEX_BIN, owner/mode/queue --help) and refuses unsigned-in macOS Codex', async () => {
    const { codexRenameBinary, renameCodex } = await import('../../cli/session-delivery.mjs')
    const signed = setupCodexHome('ok', false, true)
    const unsigned = setupCodexHome('ok', false, false)
    const prevBin = process.env.A2A_CODEX_BIN, prevPath = process.env.PATH
    const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      delete process.env.A2A_CODEX_BIN
      process.env.PATH = `${signed.root}:${prevPath ?? ''}`
      expect(await codexRenameBinary()).toBeUndefined()
      process.env.A2A_CODEX_BIN = 'relative/codex'
      expect(await codexRenameBinary()).toBeUndefined()

      if (process.platform === 'darwin') {
        // Group/world-writable or non-executable binary is rejected on macOS
        chmodSync(signed.fakeBin, 0o777)
        process.env.A2A_CODEX_BIN = signed.fakeBin
        expect(await codexRenameBinary()).toBeUndefined()
        chmodSync(signed.fakeBin, 0o644)
        expect(await codexRenameBinary()).toBeUndefined()
        chmodSync(signed.fakeBin, 0o755)
        expect(await codexRenameBinary()).toBe(signed.fakeBin)
        expect(await codexRenameBinary(signed.home)).toBe(signed.fakeBin)

        // Unsigned-in macOS Codex is refused cleanly both in discovery and during rename
        process.env.A2A_CODEX_BIN = unsigned.fakeBin
        expect(await codexRenameBinary()).toBe(unsigned.fakeBin)
        expect(await codexRenameBinary(unsigned.home)).toBeUndefined()
        const unsignedReader = indexedReader('codex', () => false)
        await unsignedReader.sessions(unsigned.home)
        const ask = vi.fn()
        expect(await renameCodex(unsigned.home, unsignedReader, unsigned.fakeBin, CODEX_ID, 'NoLogin', { ask })).toEqual({ ok: false, code: 'window', why: 'closed' })
        expect(ask).not.toHaveBeenCalled()
      } else {
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
        process.env.A2A_CODEX_BIN = signed.fakeBin
        expect(await codexRenameBinary()).toBeUndefined()
      }
    } finally {
      Object.defineProperty(process, 'platform', platformDesc)
      if (prevBin === undefined) delete process.env.A2A_CODEX_BIN; else process.env.A2A_CODEX_BIN = prevBin
      if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath
      rmSync(signed.root, { recursive: true, force: true })
      rmSync(unsigned.root, { recursive: true, force: true })
    }
  })
})

describe('Pi Web rename via PATCH /api/sessions/<id>', () => {
  const PI_ID = '019b0000-0000-7000-8000-000000000099'
  let server: Server | undefined
  afterEach(async () => { if (server) { await new Promise<void>(r => server!.close(() => r())); server = undefined } })

  it('renames via PATCH /api/sessions/<id> when Pi Web is live and reports closed when Pi Web is absent', async () => {
    const { piRenameAvailable, renamePi } = await import('../../cli/session-delivery.mjs')
    const root = mkdtempSync(join(tmpdir(), 'a2a-pi-rename-')), home = join(root, 'home')
    const piDir = join(home, '.pi', 'agent'), sessDir = join(piDir, 'sessions', 'proj'), runDir = join(piDir, 'pi-web-run')
    const sessPath = join(sessDir, `2026-12-28_${PI_ID}.jsonl`)
    mkdirSync(sessDir, { recursive: true }); mkdirSync(runDir, { recursive: true })
    writeFileSync(sessPath, JSON.stringify({ type: 'session', id: PI_ID, cwd: '/work' }) + '\n')
    let currentName = 'Old pi'
    const writeIndex = () => writeFileSync(join(piDir, 'pi-web-session-index.json'), JSON.stringify({
      entries: { [sessPath]: { info: { id: PI_ID, path: sessPath, name: currentName } } },
    }))
    writeIndex()

    const patches: Array<{ url: string; name: string }> = []
    server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/agent/running') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ runningSessionIds: [], awaitingInputSessionIds: [] }))
        return
      }
      if (req.method === 'PATCH' && req.url === `/api/sessions/${PI_ID}`) {
        const chunks: Buffer[] = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string }
          patches.push({ url: req.url!, name: body.name })
          currentName = body.name
          writeIndex()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        })
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Session not found' }))
    })
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    writeFileSync(join(runDir, `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, nextPid: process.pid, port }))

    const reader = indexedReader('pi-web', () => false)
    expect((await reader.sessions(home)).map(r => [r.id, r.name])).toEqual([[`pi-web:${PI_ID}`, 'Old pi']])
    expect(await piRenameAvailable(home, reader)).toEqual({ pid: process.pid, nextPid: process.pid, port })

    expect(await renamePi(home, reader, PI_ID, 'New pi harbor')).toEqual({ ok: true, name: 'New pi harbor', shows: 'now' })
    expect(patches).toEqual([{ url: `/api/sessions/${PI_ID}`, name: 'New pi harbor' }])
    expect((await reader.sessions(home))[0]?.name).toBe('New pi harbor')

    // When Pi Web stops / its run file is gone -> piRenameAvailable is undefined and renamePi returns window/closed
    await new Promise<void>(r => server!.close(() => r())); server = undefined
    rmSync(join(runDir, `${String(process.pid)}.json`))
    expect(await piRenameAvailable(home, reader)).toBeUndefined()
    expect(await renamePi(home, reader, PI_ID, 'Offline')).toEqual({ ok: false, code: 'window', why: 'closed' })
  })
})

describe('reporter.mjs rename integration', () => {
  it('advertises renames: true + rename: true on eligible sessions, re-reports immediately on success, and keeps name text out of said.jsonl', async () => {
    const CODEX_ID = '019b0000-0000-7000-8000-000000000077'
    const root = mkdtempSync(join(tmpdir(), 'a2a-reporter-rename-')), home = join(root, 'home'), folder = join(root, 'cli')
    const codexDir = join(home, '.codex'), rolloutDir = join(codexDir, 'sessions', '2026', '12', '28')
    const rolloutPath = join(rolloutDir, `rollout-2026-12-28T10-00-00-${CODEX_ID}.jsonl`)
    mkdirSync(rolloutDir, { recursive: true }); mkdirSync(folder, { recursive: true })
    writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: '/work', source: 'cli' } }) + '\n')
    writeFileSync(join(codexDir, 'session_index.jsonl'), JSON.stringify({ id: CODEX_ID, thread_name: 'Before report' }) + '\n')
    writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}\n')
    const fakeBin = join(root, process.platform === 'darwin' ? 'codex' : 'codex.exe')
    writeFileSync(fakeBin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), rl = require('node:readline')
if (process.argv[2] === 'queue' && process.argv[3] === '--help') {
  process.stdout.write('Usage: codex queue --thread <ID> --message <TEXT> [--resume]\\n')
  process.exit(0)
}
if (process.argv[2] === 'login' && process.argv[3] === 'status') process.exit(0)
rl.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n')
  else if (m.id === 2) {
    fs.appendFileSync(path.join(process.env.CODEX_HOME, 'session_index.jsonl'), JSON.stringify({ id: m.params.threadId, thread_name: m.params.name }) + '\\n')
    process.stdout.write(JSON.stringify({ id: 2, result: {} }) + '\\n')
  }
})
`)
    chmodSync(fakeBin, 0o755)
    const MINE = { mark: 'c'.repeat(64), name: 'Chrome · 10.0.0.9' }
    writeFileSync(join(folder, 'browsers.json'), JSON.stringify({ [MINE.mark]: { name: MINE.name, allowed: true, at: 1 } }))
    vi.stubEnv('A2A_CODEX_BIN', fakeBin)
    vi.resetModules()

    const { gunzipSync } = await import('node:zlib')
    const { reporter } = await import('../../cli/reporter.mjs')
    const reports: Array<Record<string, any>> = [], answers: Array<Record<string, any>> = []
    let handedDoes = false
    const done = Promise.withResolvers<void>()
    const decode = (body: unknown, headers?: Record<string, string>) =>
      JSON.parse(headers?.['Content-Encoding'] === 'gzip' ? gunzipSync(body as Buffer).toString('utf8') : String(body)) as Record<string, any>

    const rep = reporter({
      homeName: 'test-home',
      machine: { id: '112233445566', name: 'laptop' },
      home: 'aabbccddeeff',
      files: home,
      folder,
      says: true,
      sources: ['codex'],
      fails: (msg: string) => { throw new Error(msg) },
      bytes: async () => undefined,
      call: async (method: string, path: string, body: unknown, _ms: number, headers?: Record<string, string>, signal?: AbortSignal) => {
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions') {
          reports.push(decode(body, headers))
          return { ok: true }
        }
        if (method === 'POST' && path === '/__dsh_a2a/user/sessions/asked') {
          answers.push(decode(body, headers))
          done.resolve()
          return { ok: true }
        }
        if (method === 'GET' && path.includes('&for=does') && !handedDoes) {
          handedDoes = true
          return {
            ok: true,
            ask: {
              id: 'ask-rn-1', request: 'req-rn-1', browser: MINE,
              does: { do: 'rename', session: `codex:${CODEX_ID}`, name: 'ReportedSecret_551', speaker: OWNER },
            },
          }
        }
        await new Promise<void>(r => { const t = setTimeout(r, 50); signal?.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
        return { ok: true }
      },
    })

    // Run `on` briefly until the rename answer lands, then stop cleanly via SIGINT listener? Avoid process.exit by testing via abort/timer:
    // Actually `on` registers process signal handlers when `says: true`; clean them up right after `done`.
    const beforeListeners = new Map(['SIGTERM', 'SIGINT', 'SIGHUP'].map(s => [s, process.listeners(s as NodeJS.Signals).slice()]))
    void rep.on(60)
    await done.promise
    // Clean up any signal listeners added by rep.on() without terminating vitest
    for (const [sig, prev] of beforeListeners) {
      for (const fn of process.listeners(sig as NodeJS.Signals)) if (!prev.includes(fn)) process.removeListener(sig as NodeJS.Signals, fn)
    }

    // 1. Initial report advertised `renames: true` and `rename: true` on Codex; second report fired immediately with the new name!
    expect(reports.length).toBeGreaterThanOrEqual(2)
    expect(reports[0]).toMatchObject({ renames: true, sessions: [expect.objectContaining({ id: `codex:${CODEX_ID}`, name: 'Before report', rename: true })] })
    expect(reports[1]).toMatchObject({ renames: true, sessions: [expect.objectContaining({ id: `codex:${CODEX_ID}`, name: 'ReportedSecret_551', rename: true })] })
    expect(answers).toEqual([{ ask: 'ask-rn-1', did: { ok: true, name: 'ReportedSecret_551', shows: 'reopen' } }])

    // 2. said.jsonl has characters count only, never the name text
    const rawSaid = readFileSync(join(folder, 'said.jsonl'), 'utf8')
    expect(rawSaid).not.toContain('ReportedSecret_551')
    expect(JSON.parse(rawSaid.trim())).toMatchObject({ do: 'rename', session: `codex:${CODEX_ID}`, characters: 'ReportedSecret_551'.length, ok: true, request_id: 'req-rn-1' })
  })

  it('boxOf parses SGR dim/color/reverse accurately (truecolor, palette 2, compound resets, cursor on suggestion, colon params, osascript self-contained)', async () => {
    const { boxOf } = await import('../../cli/say.mjs')
    const E = '\x1b[', rule = '─'.repeat(60)
    const ccScreen = (box: string) => `${rule}\n${box}\n${rule}\n  ? for shortcuts\n`
    const agyScreen = (box: string) => `${rule}\n${box}\n${rule}\n  ? for shortcuts\n`

    // All 9 cases from FIRST-183 plus extended edge cases
    const cases: Array<[string, 'claude-code' | 'antigravity', string, string]> = [
      ['plain draft', 'claude-code', '❯ half typed', 'half typed'],
      ['truecolor prompt sign, plain draft', 'claude-code', `${E}38;2;153;153;153m❯${E}39m half typed`, 'half typed'],
      ['draft written in truecolor', 'claude-code', `❯ ${E}38;2;255;255;255mhalf typed${E}39m`, 'half typed'],
      ['palette colour 2 before the draft', 'claude-code', `${E}38;5;2m❯${E}39m half typed`, 'half typed'],
      ['suggestion only', 'claude-code', `${E}39m❯ ${E}2mRun the tests${E}0m`, ''],
      ['suggestion with cursor on its first letter', 'claude-code', `❯ ${E}7mR${E}0;2mun the tests${E}0m`, ''],
      ['dim ended together with a colour, then a draft', 'claude-code', `${E}2m❯${E}22;39m half typed`, 'half typed'],
      ['dim ended by a reset with more in it, then a draft', 'claude-code', `${E}2m❯${E}0;1m half typed${E}0m`, 'half typed'],
      ['dim and a colour in one', 'claude-code', `❯ ${E}2;38;5;244mRun the tests${E}0m`, ''],
      // Extra edge cases
      ['background truecolor 48;2 and underline 58;5;2 do not trigger dim', 'claude-code', `${E}48;2;20;20;20;58;5;2m❯${E}49;59m half typed`, 'half typed'],
      ['colon subparam truecolor 38:2::r:g:b and 38:5:2', 'claude-code', `${E}38:2::153:153:153m❯${E}39m ${E}38:5:2mhalf typed${E}39m`, 'half typed'],
      ['empty SGR reset \\x1b[m and empty param \\x1b[;1m end dim', 'claude-code', `${E}2m❯${E}m half ${E}2mghost${E};1mtyped${E}m`, 'half typed'],
      ['cursor (reverse) on real draft with NO dim suggestion stays draft', 'claude-code', `❯ ${E}7mh${E}0malf typed`, 'half typed'],
      ['cursor (reverse) on single-char real draft stays draft', 'claude-code', `❯ ${E}7mh${E}27m`, 'h'],
      ['cursor (reverse) on real draft followed by inline dim suggestion keeps only draft', 'claude-code', `❯ ${E}7mh${E}0malf${E}2m suggestion${E}0m`, 'half'],
      ['cursor (reverse + truecolor) on first letter of dim suggestion is empty', 'claude-code', `❯ ${E}7;38;2;153;153;153mR${E}27;2mun the tests${E}0m`, ''],
      ['cursor (reverse) on CJK dim suggestion is empty', 'claude-code', `❯ ${E}7m运${E}0;2m行测试${E}0m`, ''],
      ['antigravity truecolor draft vs dim suggestion', 'antigravity', `${E}38;2;153;153;153m>${E}39m ${E}38;2;255;255;255mhalf typed${E}39m`, 'half typed'],
      ['antigravity cursor on first letter of dim suggestion', 'antigravity', `> ${E}7mT${E}0;2mype a message${E}0m`, ''],
    ]

    for (const [name, harness, box, want] of cases) {
      const screen = harness === 'antigravity' ? agyScreen(box) : ccScreen(box)
      expect(boxOf(harness, screen)?.text, name).toBe(want)
    }

    // Verify `boxOf` is 100% self-contained when serialized via String(boxOf) (as TERMINAL osascript does)
    const standalone = new Function(`return (${String(boxOf)})`)() as typeof boxOf
    expect(standalone('claude-code', ccScreen(`${E}38;2;153;153;153m❯${E}39m half typed`))?.text).toBe('half typed')
    expect(standalone('claude-code', ccScreen(`❯ ${E}7mR${E}0;2mun the tests${E}0m`))?.text).toBe('')
  })
})
