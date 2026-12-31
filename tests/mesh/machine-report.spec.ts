// @vitest-environment node
/**
 * The owner looks at one list to see which session works, which has stopped and which waits for a word. The sessions of a machine
 * that runs no DSH are on it too: `a2a-net user report` there tells a host of them, and a session says itself what it waits for.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bootNode, bootWithRetry, MockGuiConnection, mockGuiLogin, postJson, reservePorts, tmpHome, type MeshNode } from './harness.ts'
import * as report from '../../cli/report.mjs'
import { keepWaiting, reportSources } from '../../cli/report.mjs'
import { MACHINE_FORGOTTEN_MS, MACHINE_LOST_MS } from '../../src/machine-reports.ts'
import { issueOwnerDelegate } from '../../src/superagent/host/owner-delegate.ts'
import type { OwnerAction } from '../../src/superagent/host/owner-delegate-scope.ts'
import { mkdtempSync } from '../temp-dirs.ts'

beforeEach(() => { vi.stubGlobal('WebSocket', function throwOnSocket() { throw new Error('no socket') }) })
const open: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.useRealTimers(); vi.unstubAllGlobals(); for (const close of open.splice(0).reverse()) await close() })

const MINUTE = 60_000, T0 = Date.parse('2026-01-05T08:00:00Z')
type Line = Record<string, unknown>
const said = (at: number, text: string, more: Line = {}): Line => ({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'text', text }] }, ...more })
/** Where a session works is for its machine alone, for the files it gives: each row tells it there, by a call. */
const rowsOf = (tell: (home: string) => Array<ReturnType<typeof report.rowOf>>, where: string) => (home: string) => tell(home).map(({ works, ...row }) => { expect(works!()).toBe(where); return row })
const claudeCodeSessions = rowsOf(report.claudeCodeSessions, '/work'), antigravitySessions = rowsOf(report.antigravitySessions, process.cwd())
/** A made-up home of Claude Code: one file per running session, one log per session. */
function machine(): { home: string; session(id: string, file: Line, lines: Line[]): void } {
  const home = mkdtempSync(join(tmpdir(), 'a2a-machine-')), at = (...parts: string[]): string => join(home, '.claude', ...parts)
  mkdirSync(at('sessions'), { recursive: true }); mkdirSync(at('projects', '-work'), { recursive: true })
  let n = 0
  return { home, session(id, file, lines) {
    writeFileSync(at('sessions', `${String(++n)}.json`), JSON.stringify({ pid: process.pid, sessionId: id, name: id, cwd: '/work', status: 'idle', statusUpdatedAt: T0, ...file }))
    writeFileSync(at('projects', '-work', `${id}.jsonl`), lines.map(line => `${JSON.stringify(line)}\n`).join(''))
  } }
}
/** A made-up conversation of Antigravity's CLI. This process holds the lock of one that is open. */
function conversation(home: string, id: string, steps: Line[], { title, isOpen = true }: { title?: string; isOpen?: boolean } = {}): void {
  const at = (...parts: string[]): string => join(home, '.gemini', 'antigravity-cli', ...parts), logs = at('brain', id, '.system_generated', 'logs')
  for (const dir of [at('presence'), at('annotations'), logs]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(logs, 'transcript_full.jsonl'), steps.map((step, n) => `${JSON.stringify({ step_index: n, status: 'DONE', created_at: new Date(T0 + n).toISOString(), ...step })}\n`).join(''))
  if (title !== undefined) writeFileSync(at('annotations', `${id}.pbtxt`), `title: ${title} last_user_view_time:{seconds:1}`)
  writeFileSync(at('presence', `${id}.lock`), '')
  if (isOpen) { const lock = openSync(at('presence', `${id}.lock`), 'r'); open.push(async () => { closeSync(lock) }) }
}
/** The database that its CLI keeps of a conversation, with this as its last step, made at `at` (bytes: its metadata as they are), or the one before `then`; `isHeld`: its writer still has it open, and the step is not in the file itself yet. */
function lastStep(home: string, id: string, kind: number, payload: string, { at = T0, then, isHeld = false }: { at?: number | null | Buffer; then?: number; isHeld?: boolean } = {}): void {
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations'); mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, `${id}.db`)); db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)')
  const seconds: number[] = []; for (let left = typeof at === 'number' ? Math.floor(at / 1000) : 0; left > 0; left = Math.floor(left / 128)) seconds.push(left % 128 + (left > 127 ? 128 : 0))
  const put = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)'); put.run(0, 14, null, Buffer.from('go')); put.run(1, kind, typeof at === 'number' ? Buffer.from([0x0a, seconds.length + 3, 0x08, ...seconds, 0x10, 0x05]) : at, Buffer.from(payload)); if (then !== undefined) put.run(2, then, null, Buffer.from('on it'))
  if (isHeld) open.push(async () => { db.close() }); else db.close()
}
/** Node on Windows uses USERPROFILE for homedir(). Keep the reporter out of the developer's real conversations. */
const shellHome = (home: string) => ({ PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, A2A_CLI_HOME: join(home, 'cli') })
/** The client in the shell of a session. */
const run = (home: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> => new Promise(resolve => {
  const child = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), ...args], { env: { ...shellHome(home), ...env } })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { out += String(chunk) })
  child.on('close', code => { resolve({ code: code ?? -1, out }) })
})

const host = async (home = tmpHome(), more: object = {}): Promise<MeshNode> => await bootWithRetry(async () => {
  const [port] = await reservePorts(1), node = await bootNode({ name: 'H', session: 'report-host', team: 'dsh', agentId: 'session-aaaaaaaa11112222', sessionNodes: true, port, home, peers: [], ...more })
  node.ctx.plugin(MockGuiConnection)
  await postJson(node.baseUrl, '/__dsh_a2a/join', { id: 'session-aaaaaaaa11112222' })
  open.push(() => node.dispose()); return node
})
let made = 0
/** A token of the owner's; without a scope it may do what the owner may. */
const token = (n: MeshNode, ...scope: OwnerAction[]): string => {
  const id = `d${String(++made)}`, io = { read: (path: string) => { try { return readFileSync(path, 'utf8') } catch { return undefined } }, write: (path: string, text: string) => { writeFileSync(path, text) }, now: () => new Date(), random: () => ({ id, token: `dshod_fixture-${id}` }) }
  return issueOwnerDelegate(join(n.home, 'a2a', 'owner-delegates.json'), id, 30, io, scope.length === 0 ? undefined : scope).token
}
const list = async (n: MeshNode, delegate: string, query = ''): Promise<Record<string, any>> => { const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions${query}`, { headers: { 'X-DSH-Owner-Delegate': delegate } }); return { status: res.status, ...await res.json() as object } }
const ID = '0123456789ab', AT = { id: ID, name: 'a small box' }, HOME = 'ba9876543210'
const send = async (n: MeshNode, delegate: string | undefined, sessions: unknown[], more: object = {}): Promise<Record<string, any>> => {
  const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(delegate === undefined ? {} : { 'X-DSH-Owner-Delegate': delegate }) }, body: JSON.stringify({ machine: AT, home: HOME, sessions, ...more }) })
  return { status: res.status, ...await res.json() as object }
}
const row = (id: string, more: object = {}): object => ({ id: `claude-code:${id}`, name: id, harness: 'claude-code', state: 'idle', ...more })

it('a session is told of as it stands: at work, idle, or stopped and why', () => {
  const m = machine(), limit = 'You have hit your limit, it resets at 6pm'
  m.session('works', { status: 'busy' }, [said(T0, 'on it'), { type: 'user', timestamp: new Date(T0 + MINUTE).toISOString() }])
  m.session('idle', {}, [said(T0, 'done'), said(T0 + 1, 'from a helper', { isSidechain: true, isApiErrorMessage: true, error: 'server_error' })])
  m.session('asks', { status: 'waiting', waitingFor: 'dialog open' }, [said(T0, 'which one?')])
  const quotaLimits = { status: 'rejected', resetsAt: (T0 + MINUTE) / 1000 }, reached = said(T0, limit, { isApiErrorMessage: true, error: 'rate_limit', quotaLimits })
  // The moment is that of the last word alone.
  m.session('limit', {}, [reached, said(T0 + 1, limit, { isApiErrorMessage: true, error: 'rate_limit' })])
  m.session('until', {}, [reached]); m.session('went on since', {}, [reached, said(T0 + 1, 'done')])
  m.session('error', {}, [said(T0, 'on it', { isApiErrorMessage: true, error: 'server_error', quotaLimits })])
  m.session('went on', { status: 'busy' }, [said(T0, limit, { isApiErrorMessage: true, error: 'rate_limit' })])
  m.session('gone', { status: 'busy', pid: 99_999_999 }, [said(T0, 'on it')])
  m.session('its number went to another', { status: 'busy', procStart: 'Mon Jan  5 08:00:00 2026' }, [said(T0, 'on it')])
  const rows = claudeCodeSessions(m.home), of = (id: string): Line => { const { id: _, name: __, pid: ___, harness, ...rest } = rows.find(r => r.id === `claude-code:${id}`)!; expect(harness).toBe('claude-code'); return rest }
  expect(of('works')).toEqual({ state: 'working', since: T0, said: { text: 'on it', at: T0 }, mtimeMs: T0 + MINUTE })
  expect(of('idle')).toEqual({ state: 'idle', said: { text: 'done', at: T0 }, mtimeMs: T0 + 1 })
  expect(of('asks')).toMatchObject({ state: 'stopped', why: 'dialog' })
  expect(of('limit')).toMatchObject({ state: 'stopped', why: 'limit', said: { text: limit } })
  expect(of('until')).toMatchObject({ state: 'stopped', why: 'limit', until: T0 + MINUTE }); for (const id of ['limit', 'error', 'went on since']) expect(of(id), id).not.toHaveProperty('until')
  expect(of('went on since')).toMatchObject({ state: 'idle' }); expect(of('error')).toMatchObject({ state: 'stopped', why: 'error' })
  expect(of('went on')).toMatchObject({ state: 'working' })
  for (const id of ['gone', 'its number went to another']) expect(of(id), id).toMatchObject({ state: 'stopped', why: 'exited' })
})

it('a window that asks for leave is a stop only once its session has done nothing for two minutes, and is told of after ten; a plan that waits for approval is one at once', () => {
  const m = machine(), now = Date.now(), asks = (ago: number, more: Line = {}): Line => ({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: now - ago * MINUTE, ...more })
  const own = (type: string, ago: number, message: Line, more: Line = {}): Line => ({ type, timestamp: new Date(now - ago * MINUTE).toISOString(), message, ...more })
  const calls = (ago: number, id: string, name = 'Bash', of = 'm-2'): Line => own('assistant', ago, { id: of, content: [{ type: 'tool_use', id, name }] }), begins = (id: string): Line => ({ type: 'call-started', toolUseId: id, name: 'Bash' })
  const ends = (ago: number, id: string): Line => own('user', ago, { content: [{ type: 'tool_result', tool_use_id: id }] }), says = (ago: number): Line => own('assistant', ago, { id: 'm-3', content: [{ type: 'text', text: 'all packed' }] })
  const letter = { type: 'queue-operation', operation: 'enqueue', content: 'a letter', timestamp: new Date(now).toISOString() }, before = [calls(30, 'c-1', 'Bash', 'm-1'), begins('c-1'), ends(29, 'c-1')]
  for (const [name, file, lines] of [
    // Its own box: the call it asks for has not begun.
    ['one minute', asks(1), [calls(1, 'c-2')]], ['three minutes', asks(3), [calls(3, 'c-2'), letter]], ['eleven minutes', asks(11, { statusUpdatedAt: now - 11 * MINUTE + 0.5 }), [calls(11, 'c-2')]], ['beside another call', asks(5), [calls(5, 'c-2'), calls(5, 'c-3'), begins('c-2'), ends(4, 'c-2')]],
    // One of a helper's, which works beside it. That a call has begun may be written down before the call itself.
    ['a helper asks, a command runs', asks(11), [begins('c-2'), calls(11, 'c-2')]], ['a helper asks, an answer is being written', asks(5), [calls(9, 'c-2'), ends(5, 'c-2')]], ['a helper asks, its user has said something', asks(9), [says(12), own('user', 9, { content: 'go on' })]], ['a helper asks, the turn is just over', asks(5), [says(1)]], ['a helper asks, the turn is over', asks(5), [says(3), { ...ends(0, 'c-9'), isSidechain: true }]],
    // Behind a turn that its user stopped, or a command of the program's own, nothing is being answered.
    ['a helper asks, the turn was stopped', asks(5), [says(12), own('user', 9, { content: [{ type: 'text', text: '[Request interrupted by user]' }] })]], ['a helper asks, a command was stopped', asks(11), [calls(12, 'c-2'), ends(11, 'c-2'), own('user', 11, { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] })]],
    ['a helper asks, the model was changed', asks(5), [says(12), own('user', 9, { content: '<command-name>/model</command-name>' }), own('user', 9, { content: '<local-command-stdout>Set model</local-command-stdout>' })]], ['a helper asks, a turn was stopped just now', asks(5), [says(12), own('user', 1, { content: [{ type: 'text', text: '[Request interrupted by user]' }] })]],
    ['a helper asks, its user went on behind a stop', asks(5), [own('user', 9, { content: [{ type: 'text', text: '[Request interrupted by user]' }] }), own('user', 8, { content: 'go on' })]],
    ['a helper asks, a plan was approved', asks(5), [calls(9, 'c-2', 'ExitPlanMode'), begins('c-2'), ends(5, 'c-2')]], ['a plan', asks(0), [calls(0, 'c-2', 'ExitPlanMode')]], ['a plan for long', asks(11), [calls(11, 'c-2', 'ExitPlanMode')]], ['a question', asks(0, { waitingFor: 'input needed' }), [calls(0, 'c-2', 'AskUserQuestion')]], ['no time', asks(0, { statusUpdatedAt: undefined }), [calls(0, 'c-2')]], ['no time either', asks(0, { statusUpdatedAt: null }), [calls(5, 'c-2')]],
  ] as ReadonlyArray<readonly [string, Line, Line[]]>) m.session(name, file, [...before, ...lines])
  m.session('no log', asks(11), []); rmSync(join(m.home, '.claude', 'projects', '-work', 'no log.jsonl'))
  const works = { state: 'working', boxed: true }, stands = { state: 'stopped', why: 'dialog', boxed: true }, asked = { state: 'stopped', why: 'dialog' }, long = { dialogSince: now - 11 * MINUTE }
  expect(Object.fromEntries(claudeCodeSessions(m.home).map(({ name, state, why, boxed, dialogSince }) => [name, { state, why, boxed, dialogSince }]))).toEqual({
    'one minute': works, 'three minutes': stands, 'eleven minutes': { ...stands, ...long }, 'beside another call': stands,
    'a helper asks, a command runs': { ...works, ...long }, 'a helper asks, an answer is being written': works, 'a helper asks, its user has said something': works, 'a helper asks, the turn is just over': works, 'a helper asks, the turn is over': stands, 'a helper asks, the turn was stopped': stands, 'a helper asks, a command was stopped': { ...stands, ...long }, 'a helper asks, the model was changed': stands, 'a helper asks, a turn was stopped just now': works, 'a helper asks, its user went on behind a stop': works, 'a helper asks, a plan was approved': works,
    'a plan': asked, 'a plan for long': asked, 'a question': asked, 'no time': stands, 'no time either': stands, 'no log': { ...stands, ...long },
  })
})

it('where the start of a process cannot be compared, only a process that is not there has ended its session', () => {
  const m = machine(), states = (): unknown => Object.fromEntries(claudeCodeSessions(m.home).map(r => [r.name, r.state]))
  m.session('counts in ticks', { procStart: '4711' }, []); m.session('ticks and gone', { procStart: '4711', pid: 99_999_999 }, [])
  m.session('went to another', { procStart: 'Mon Jan  5 08:00:00 2026' }, []); m.session('gone', { pid: 99_999_999 }, []); m.session('of somebody else', { pid: 1 }, [])
  expect(states()).toEqual({ 'of somebody else': 'idle', 'counts in ticks': 'idle', 'ticks and gone': 'stopped', 'went to another': 'stopped', gone: 'stopped' })
  // No `ps` on this machine.
  vi.stubEnv('PATH', join(m.home, 'nothing'))
  try { expect(states()).toEqual({ 'of somebody else': 'idle', 'counts in ticks': 'idle', 'ticks and gone': 'stopped', 'went to another': 'idle', gone: 'stopped' }) } finally { vi.unstubAllEnvs() }
})

it('a line of a log that is no object, and a time that is no whole number, take nothing else off the list', () => {
  const m = machine()
  m.session('odd', { statusUpdatedAt: T0 + 0.5, status: 'busy' }, [said(T0, 'on it'), null as never, 5 as never, [] as never]); m.session('odder', { statusUpdatedAt: 'now', status: 'busy' }, [said(T0, 'done')])
  expect(claudeCodeSessions(m.home)).toEqual([expect.objectContaining({ name: 'odd', since: T0, said: { text: 'on it', at: T0 }, mtimeMs: T0 }), expect.objectContaining({ name: 'odder', mtimeMs: T0 })]); expect(claudeCodeSessions(m.home)[1]).not.toHaveProperty('since')
  conversation(m.home, 'timeless', [{ type: 'USER_INPUT', content: 'go', created_at: 'now' }]); expect(antigravitySessions(m.home)).toEqual([{ pid: process.pid, id: 'antigravity:timeless', name: expect.any(String), harness: 'antigravity', state: 'working' }]); rmSync(join(m.home, '.gemini'), { recursive: true })
  conversation(m.home, 'odd', [{ type: 'PLANNER_RESPONSE', content: 'on it' }]); appendFileSync(join(m.home, '.gemini', 'antigravity-cli', 'brain', 'odd', '.system_generated', 'logs', 'transcript_full.jsonl'), 'null\n')
  expect(antigravitySessions(m.home)).toEqual([expect.objectContaining({ said: { text: 'on it', at: T0 } })])
})

it('a log that cannot be read leaves its session on the list, and the others as they are', () => {
  const m = machine(), logs = join(m.home, '.claude', 'projects', '-work'), steps = join(m.home, '.gemini', 'antigravity-cli', 'brain', 'odd', '.system_generated', 'logs', 'transcript_full.jsonl')
  m.session('odd', { status: 'waiting' }, []); m.session('good', {}, [said(T0, 'done')]); conversation(m.home, 'odd', []); conversation(m.home, 'good', [{ type: 'PLANNER_RESPONSE', content: 'done' }])
  for (const log of [join(logs, 'odd.jsonl'), steps]) { rmSync(log); mkdirSync(log) }
  keepWaiting(m.home, 'claude-code:odd', [{ what: 'which box', since: T0, from: 0 }])
  expect(claudeCodeSessions(m.home)).toEqual([{ pid: process.pid, id: 'claude-code:odd', name: 'odd', harness: 'claude-code', state: 'stopped', why: 'dialog', waiting: [{ what: 'which box', since: T0 }], mtimeMs: T0 }, expect.objectContaining({ name: 'good', said: { text: 'done', at: T0 } })])
  expect(antigravitySessions(m.home).sort((a, b) => a.id < b.id ? -1 : 1)).toEqual([expect.objectContaining({ said: { text: 'done', at: T0 } }), { pid: process.pid, id: 'antigravity:odd', name: expect.any(String), harness: 'antigravity', state: 'idle' }])
})

it('the last words are found behind much else, a resumed session is one row, and what is missing is left out', () => {
  const m = machine(), filler = Array.from({ length: 400 }, () => ({ type: 'attachment', data: 'x'.repeat(1000) }))
  m.session('talks', { name: 'the talk' }, [said(T0, 'long '.repeat(1000)), ...filler])
  m.session('again', { pid: 99_999_999, statusUpdatedAt: T0 + MINUTE }, [])
  m.session('again', { status: 'busy', statusUpdatedAt: T0 }, [])
  m.session('new', { name: undefined, statusUpdatedAt: undefined }, []); m.session('unnamed', { name: ' ', statusUpdatedAt: undefined }, [])
  const rows = claudeCodeSessions(m.home)
  expect(rows).toHaveLength(4)
  expect(rows.find(r => r.name === 'the talk')!.said!.text).toHaveLength(2000)
  expect(rows.find(r => r.id === 'claude-code:again')).toEqual({ pid: process.pid, id: 'claude-code:again', name: 'again', harness: 'claude-code', state: 'working', since: T0, mtimeMs: T0 })
  expect(rows.find(r => r.id === 'claude-code:new')).toEqual({ pid: process.pid, id: 'claude-code:new', name: 'work', harness: 'claude-code', state: 'idle' })
  // The home takes no row without a name, nor the others that come with it.
  expect(rows.find(r => r.id === 'claude-code:unnamed')!.name).toBe('unnamed')
  expect(claudeCodeSessions(mkdtempSync(join(tmpdir(), 'a2a-bare-')))).toEqual([])
})

it('an open conversation of Antigravity\'s stands where its last step leaves it', () => {
  const { home } = machine(), told: Line = { type: 'PLANNER_RESPONSE', content: 'on it' }, calls = (name: string): Line => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name }] }), now = new Date().toISOString()
  conversation(home, 'idle', [{ type: 'USER_INPUT', content: 'go' }, told], { title: '"the \\"big\\" boxes\\n一"' })
  conversation(home, 'calls', [{ type: 'USER_INPUT', content: 'go' }, told, { type: 'USER_INPUT', content: 'on' }, calls('run_command')]); conversation(home, 'has the result', [told, calls('run_command'), { type: 'GENERIC', content: 'a' }])
  conversation(home, 'asks', [told, calls('ask_question')]); conversation(home, 'was stopped', [told, { ...calls('run_command'), status: 'CANCELED' }])
  conversation(home, 'tries again', [told, { type: 'ERROR_MESSAGE', error: 'no capacity', created_at: now }]); conversation(home, 'gave up', [told, { type: 'ERROR_MESSAGE', error: 'no capacity' }])
  // It tries again within seconds, mostly; two minutes later it has given up.
  const ago = (s: number): Line[] => [told, { type: 'ERROR_MESSAGE', error: 'no capacity', created_at: new Date(Date.now() - s * 1000).toISOString() }]
  conversation(home, 'may yet', ago(100)); conversation(home, 'has not', ago(130))
  conversation(home, 'shut', [told], { isOpen: false }); conversation(home, 'new', [])
  conversation(home, 'asked at no time', [{ type: 'USER_INPUT', content: 'go' }, told, { type: 'USER_INPUT', content: 'on', created_at: 'x' }, calls('run_command')])
  const rows = antigravitySessions(home), of = (id: string): Line => { const { id: _, pid: __, harness, name, ...rest } = rows.find(r => r.id === `antigravity:${id}`)!; expect(harness).toBe('antigravity'); return rest }
  expect(rows).toHaveLength(11)
  expect(rows.find(r => r.id === 'antigravity:idle')!.name).toBe('the "big" boxes 一'); expect(rows.find(r => r.id === 'antigravity:calls')!.name).toBe(basename(process.cwd()))
  expect(of('idle')).toEqual({ state: 'idle', said: { text: 'on it', at: T0 + 1 }, mtimeMs: T0 + 1 })
  for (const id of ['calls', 'has the result', 'tries again', 'may yet']) expect(of(id), id).toMatchObject({ state: 'working', said: { text: 'on it' } })
  // Since it was asked for what it does; not known when that stands further back than was read.
  expect(of('calls')).toMatchObject({ since: T0 + 2 }); for (const id of ['has the result', 'asked at no time', 'idle']) expect(of(id), id).not.toHaveProperty('since')
  expect(of('asks')).toMatchObject({ state: 'stopped', why: 'dialog' }); for (const id of ['gave up', 'has not']) expect(of(id), id).toMatchObject({ state: 'stopped', why: 'error' })
  expect(of('was stopped')).toMatchObject({ state: 'idle' }); expect(of('new')).toEqual({ state: 'idle' })
  expect(antigravitySessions(mkdtempSync(join(tmpdir(), 'a2a-bare-')))).toEqual([])
})

it('which windows are open is known of Claude Code by its rows, of Antigravity only when somebody could tell', () => {
  const m = machine(), { antigravity, 'claude-code': cc } = report.HARNESSES as Record<string, { windows(home: string, rows?: object[]): Set<string> | undefined }>
  expect(cc!.windows(m.home, [{ id: 'claude-code:a' }, { id: 'claude-code:b', state: 'stopped', why: 'exited' }, { id: 'claude-code:c', state: 'stopped', why: 'dialog' }])).toEqual(new Set(['claude-code:a', 'claude-code:c']))
  expect(antigravity!.windows(m.home)).toBeUndefined(); antigravitySessions(m.home); expect(antigravity!.windows(m.home)).toEqual(new Set())
  conversation(m.home, 'open', []); conversation(m.home, 'shut', [], { isOpen: false }); antigravitySessions(m.home); expect(antigravity!.windows(m.home)).toEqual(new Set(['antigravity:open']))
  // One that is left out of the list is open all the same.
  expect(report.antigravitySessions(m.home, [basename(process.cwd())])).toEqual([]); expect(antigravity!.windows(m.home)).toEqual(new Set(['antigravity:open']))
  // Where the program that tells it is missing, or was broken off in the middle, nobody can.
  const bin = join(m.home, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 })
  for (const path of [join(m.home, 'nothing'), `${bin}:${String(process.env.PATH)}`]) { vi.stubEnv('PATH', path); try { expect(() => antigravitySessions(m.home)).toThrow(); expect(antigravity!.windows(m.home)).toBeUndefined() } finally { vi.unstubAllEnvs() } }
  // Of a lock with a second name nobody asks who holds it: that window may be open. In a folder that is a link nobody looks at all.
  const agy = join(m.home, '.gemini', 'antigravity-cli'), away = join(m.home, 'away'), windows = (): unknown => { antigravitySessions(m.home); return antigravity!.windows(m.home) }
  linkSync(join(agy, 'presence', 'shut.lock'), away); expect(windows()).toEqual(new Set(['antigravity:open', 'antigravity:shut'])); rmSync(away); expect(windows()).toEqual(new Set(['antigravity:open']))
  // What has a name that no session can have is none.
  const none = join(agy, 'presence', '.none.lock'); writeFileSync(none, ''); linkSync(none, away); expect(windows()).toEqual(new Set(['antigravity:open'])); for (const file of [none, away]) rmSync(file)
  for (const folder of [join(agy, 'presence'), agy]) { renameSync(folder, away); symlinkSync(away, folder); expect(windows(), folder).toBeUndefined(); rmSync(folder); renameSync(away, folder) } expect(windows()).toEqual(new Set(['antigravity:open']))
})

it('a round of Antigravity\'s that was turned away stands in the conversation\'s database alone: for want of quota and until when, or as an error once it no longer tries again', () => {
  const { home } = machine(), ago = (minutes: number): number => Date.now() - minutes * MINUTE, back = '2026-01-09T04:33:35Z', quota = 'RESOURCE_EXHAUSTED (code 429): quota reached', away = 'UNAVAILABLE (code 503)'
  for (const id of ['until', 'held', 'no moment', 'no time', 'gave up', 'tries again', 'its time unknown', 'another shape', 'another field', 'cut short', 'went on', 'at work', 'stopped here', 'no database', 'unreadable']) conversation(home, id, [{ type: 'PLANNER_RESPONSE', content: 'on it' }, { type: 'USER_INPUT', content: 'go on' }])
  conversation(home, 'answered', [{ type: 'PLANNER_RESPONSE', content: 'done' }])
  for (const id of ['until', 'answered']) lastStep(home, id, 17, `${quota} {"quotaResetTimeStamp": "${back}"}`); lastStep(home, 'held', 17, `${quota} {"quotaResetTimeStamp": "${back}"}`, { isHeld: true })
  lastStep(home, 'no moment', 17, quota, { at: ago(0) }); lastStep(home, 'no time', 17, quota, { at: null }); lastStep(home, 'at work', 15, quota); lastStep(home, 'went on', 17, quota, { then: 15 })
  // The log stands still while an answer is awaited: how long ago it was turned away is told by that step alone.
  lastStep(home, 'gave up', 17, away, { at: ago(3) }); lastStep(home, 'tries again', 17, away, { at: ago(1) }); lastStep(home, 'its time unknown', 17, away, { at: null }); lastStep(home, 'another shape', 17, away, { at: Buffer.from([0x12, 0x02, 0x08, 0x05]) }); lastStep(home, 'another field', 17, away, { at: Buffer.from([0x0a, 0x02, 0x10, 0x05]) }); lastStep(home, 'cut short', 17, away, { at: Buffer.from([0x0a, 0x06, 0x08, 0x85, 0x85]) })
  lastStep(home, 'stopped here', 17, quota); report.turnIsOver('stopped here', statSync(join(home, '.gemini', 'antigravity-cli', 'brain', 'stopped here', '.system_generated', 'logs', 'transcript_full.jsonl')).size)
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations'); writeFileSync(join(dir, 'unreadable.db'), 'x'.repeat(5000)); truncateSync(join(dir, 'until.db'), 100 * 1024 * 1024) // those of long talks are far larger than that
  const there = readdirSync(dir).sort()
  const rows = antigravitySessions(home), of = (id: string): Line => { const { id: _, pid: __, harness: ___, name: ____, said: _____, mtimeMs: ______, ...rest } = rows.find(r => r.id === `antigravity:${id}`)!; return rest }
  for (const id of ['until', 'held']) expect(of(id), id).toEqual({ state: 'stopped', why: 'limit', until: Date.parse(back) })
  for (const id of ['no moment', 'no time']) expect(of(id), id).toEqual({ state: 'stopped', why: 'limit' }); expect(of('gave up')).toEqual({ state: 'stopped', why: 'error' }); for (const id of ['answered', 'stopped here']) expect(of(id), id).toEqual({ state: 'idle' })
  for (const id of ['tries again', 'its time unknown', 'another shape', 'another field', 'cut short', 'went on', 'at work', 'no database', 'unreadable']) expect(of(id), id).toMatchObject({ state: 'working', since: expect.any(Number) })
  // Reading left nothing behind in that folder.
  expect(readdirSync(dir).sort()).toEqual(there)
})

it('a notice that nobody answers is no move of a conversation of Antigravity\'s: out of quota its timers go on coming', () => {
  const { home } = machine(), notice = { type: 'SYSTEM_MESSAGE', content: 'half an hour is over' }, spoke = { type: 'USER_INPUT', content: 'go on' }, answer = { type: 'PLANNER_RESPONSE', content: 'packed' }
  for (const [id, ...steps] of [['refused', spoke, answer, notice, notice], ['spoken to since', answer, notice, spoke, notice], ['answered', spoke, notice, answer], ['only a notice', notice]] as const) conversation(home, id, [...steps])
  for (const id of ['refused', 'spoken to since']) lastStep(home, id, 17, 'RESOURCE_EXHAUSTED (code 429)')
  expect(Object.fromEntries(antigravitySessions(home).map(({ id, state, why, mtimeMs }) => [id.slice('antigravity:'.length), { state, why, at: mtimeMs === undefined ? undefined : mtimeMs - T0 }]))).toEqual({
    refused: { state: 'stopped', why: 'limit', at: 1 }, 'spoken to since': { state: 'stopped', why: 'limit', at: 2 }, answered: { state: 'idle', at: 2 }, 'only a notice': { state: 'working' },
  })
})

it('what a session waits for stays on its row until the session takes it off', async () => {
  const m = machine(), shell = { CLAUDE_CODE_SESSION_ID: 'asks' }, waiting = (): unknown => claudeCodeSessions(m.home).find(r => r.id === 'claude-code:asks')!.waiting
  m.session('asks', { status: 'busy' }, []); m.session('other', {}, [])
  expect(await run(m.home, ['waiting', 'which', 'colour'], shell)).toMatchObject({ code: 0, out: expect.stringContaining('1. which colour') })
  expect((await run(m.home, ['waiting', 'the order', '--by', '2026-01-09'], shell)).out).toContain('2. the order  (by 2026-01-09)')
  expect(waiting()).toEqual([{ what: 'which colour', since: expect.any(Number) }, { what: 'the order', by: '2026-01-09', since: expect.any(Number) }])
  // What the session says next is what the matter is about: the owner's page opens there.
  const log = join(m.home, '.claude', 'projects', '-work', 'asks.jsonl'), step = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })}\n`
  appendFileSync(log, `${JSON.stringify(said(T0, 'said before'))}\n`); await run(m.home, ['waiting', 'the size'], shell)
  const place = readFileSync(log).length + Buffer.byteLength(step)
  appendFileSync(log, `${step}${JSON.stringify(said(T0, '红的还是蓝的？'))}\n${JSON.stringify(said(T0, 'later'))}\n`)
  expect(waiting()).toMatchObject([{ what: 'which colour', seq: 0 }, { what: 'the order', seq: 0 }, { what: 'the size', seq: place }])
  await run(m.home, ['waiting', '--done', '3'], shell)
  expect(claudeCodeSessions(m.home).find(r => r.id === 'claude-code:other')!.waiting).toBeUndefined()
  expect(await run(m.home, ['waiting', '--done', '3'], shell)).toMatchObject({ code: 1 })
  expect((await run(m.home, ['waiting', '--done', '1'], shell)).out).not.toContain('colour')
  expect(waiting()).toEqual([expect.objectContaining({ what: 'the order' })])
  expect((await run(m.home, ['waiting', '--done'], shell)).out).toContain('waits for nothing'); expect(waiting()).toBeUndefined()
  for (const args of [['waiting', 'x', '--by', 'friday'], ['waiting', '--by', '2026-01-09'], ['waiting', 'x', '--done']]) expect(await run(m.home, args, shell), args.join(' ')).toMatchObject({ code: 2 })
  expect(await run(m.home, ['waiting', 'x'])).toMatchObject({ code: 1, out: expect.stringContaining('Claude Code') })
  // One harness started from the other's shell shows both: the session has to say which it is.
  conversation(m.home, 'inner', [{ type: 'PLANNER_RESPONSE', content: 'before' }]); const both = { ...shell, ANTIGRAVITY_CONVERSATION_ID: 'inner' }
  expect(await run(m.home, ['waiting', 'the lids'], both)).toMatchObject({ code: 1, out: expect.stringContaining('--harness claude-code|antigravity') })
  expect(await run(m.home, ['waiting', 'the lids', '--harness', 'codex'], both)).toMatchObject({ code: 1, out: expect.stringContaining('--harness claude-code|antigravity') })
  expect(await run(m.home, ['waiting', 'the lids', '--harness', 'antigravity'], both)).toMatchObject({ code: 0 })
  expect(antigravitySessions(m.home)[0]!.waiting).toEqual([{ what: 'the lids', since: expect.any(Number) }]); expect(waiting()).toBeUndefined()
})

it('the command puts the machine on the owner\'s list, and the list says which machine the host itself is', async () => {
  const n = await host(), m = machine()
  m.session('asks', { status: 'waiting' }, [said(T0, 'which one?')])
  await run(m.home, ['waiting', 'the order', '--by', '2026-01-09'], { CLAUDE_CODE_SESSION_ID: 'asks' })
  const refused = await run(m.home, ['user', 'report', '--home', n.baseUrl]); expect(refused, refused.out).toMatchObject({ code: 1, out: expect.stringContaining('no owner delegate') })
  // The machine asks for a delegate that can do this much; the owner sees that, and allows it.
  const pairing = run(m.home, ['user', 'pair', '--scope', 'session.report,session.list', '--home', n.baseUrl, '--poll-ms', '200']), face = `${n.baseUrl}/__dsh_a2a/owner-delegates`, owner = { headers: { ...mockGuiLogin(), 'Content-Type': 'application/json' } }
  const wanted = await vi.waitFor(async () => { const [first] = ((await (await fetch(face, owner)).json()) as { pairings: Array<{ id: string; scope: unknown }> }).pairings; expect(first).toBeDefined(); return first! }, 10_000)
  expect(wanted.scope).toEqual(['session.report', 'session.list'])
  await fetch(face, { ...owner, method: 'POST', body: JSON.stringify({ action: 'pair-approve', id: wanted.id }) })
  expect(await pairing).toMatchObject({ code: 0, out: expect.stringContaining('only for session.report, session.list') })
  expect(await run(m.home, ['user', 'session', 'read', 'session-aaaaaaaa11112222', '--home', n.baseUrl])).toMatchObject({ code: 1 })
  const once = await run(m.home, ['user', 'report', '--home', n.baseUrl, '--name', 'a small box']); expect(once, once.out).toMatchObject({ code: 0, out: expect.stringContaining('1 sessions of a small box') })
  m.session('no id', { name: 'odd' }, []); const odd = await run(m.home, ['user', 'report', '--home', n.baseUrl]); expect(odd, odd.out).toMatchObject({ code: 0, out: expect.stringMatching(/1 sessions of .*; not taken: claude-code:no id \(its id\)/) })
  writeFileSync(join(m.home, '.claude', 'sessions', '2.json'), '')
  // Where nobody can tell which conversations are open the command says so, and the other harness's sessions stay on the list.
  conversation(m.home, 'unseen', [{ type: 'PLANNER_RESPONSE', content: 'before' }])
  const blind = await run(m.home, ['user', 'report', '--home', n.baseUrl, '--name', 'a small box'], { PATH: join(m.home, 'nothing') }); expect(blind, blind.out).toMatchObject({ code: 0, out: expect.stringMatching(/1 sessions of a small box .*not read: antigravity \(.*lsof/) })
  const find = async (id: string, ...scope: OwnerAction[]): Promise<any> => (await list(n, token(n, ...scope))).sessions.find((s: { id: string }) => s.id === id), asks = await find('claude-code:asks', 'session.list', 'session.read')
  expect(asks).toMatchObject({ harness: 'claude-code', state: 'stopped', why: 'dialog', waiting: [{ what: 'the order', by: '2026-01-09' }], said: { text: 'which one?', at: T0 }, live: true, joined: false, team: null, machine: { name: 'a small box', id: expect.stringMatching(/^[0-9a-f]{12}$/) } })
  await vi.waitFor(async () => { expect((await list(n, token(n))).machine).toMatchObject({ id: asks.machine.id }) }, 10_000)
  for (const [status, state] of [['idle', 'idle'], ['running', 'working'], [undefined, undefined]]) {
    (n.agents as any).agent.status = status
    const own = await find('session-aaaaaaaa11112222')
    expect(own).toMatchObject({ harness: 'dsh', live: true, machine: { id: asks.machine.id, name: expect.any(String) } }); expect(own.machine).not.toHaveProperty('seenAt'); expect(own.state, status).toBe(state)
  }
  // What a session said is for whoever may read it, not for whoever may only see which there are.
  ;(n.agents as any).agent.session.events.push({ type: 'assistant/message', time: T0, data: { message: { content: [{ type: 'text', text: 'all packed' }] } } })
  expect((await find('session-aaaaaaaa11112222', 'session.list', 'session.read')).said).toEqual({ text: 'all packed', at: T0 })
  for (const id of ['claude-code:asks', 'session-aaaaaaaa11112222']) { const row = await find(id, 'session.list'); expect(row).toMatchObject({ id, name: expect.any(String), machine: { id: asks.machine.id } }); for (const words of ['said', 'waiting']) expect(row, words).not.toHaveProperty(words) }
  const printed = async (): Promise<string> => (await run(m.home, ['user', 'sessions', '--home', n.baseUrl])).out
  expect(await printed()).toMatch(/claude-code:asks  stopped \(dialog\)  asks · a small box\n/)
  writeFileSync(join(m.home, 'cli', 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: token(n), id: 'd-1', name: 'fixture' } } }))
  expect(await printed()).toMatch(/claude-code:asks  stopped \(dialog\)  asks · a small box · waits for you: the order \(by 2026-01-09\)/); expect(await printed()).toMatch(/session-aaaaaaaa11112222  live/)
})

it('a session that was started in a folder of a name to be skipped, or below one, is not told of', async () => {
  const n = await host(), m = machine(), seen = async (): Promise<string[]> => (await list(n, token(n))).sessions.map((s: { id: string }) => s.id).filter((id: string) => !id.startsWith('session-')).sort()
  const report = async (...more: string[]): Promise<{ code: number; out: string }> => await run(m.home, ['user', 'report', '--home', n.baseUrl, ...more])
  mkdirSync(join(m.home, 'cli'), { recursive: true }); writeFileSync(join(m.home, 'cli', 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: token(n, 'session.report'), id: 'd-1', name: 'fixture' } } }))
  m.session('work', { cwd: '/work/tmpl' }, []); m.session('trial', { cwd: '/work/tmp/a/room' }, []); m.session('no-folder', { cwd: undefined }, [])
  // Antigravity's has a title of its own here, so its folder is asked for because of `--skip` alone.
  conversation(m.home, 'open', [{ type: 'PLANNER_RESPONSE', content: 'on it' }], { title: '"the open one"' })
  expect(await report()).toMatchObject({ code: 0 }); expect(await seen()).toEqual(['antigravity:open', 'claude-code:no-folder', 'claude-code:trial', 'claude-code:work'])
  expect(await report('--skip', 'tmp', '--skip', basename(process.cwd()))).toMatchObject({ code: 0 }); expect(await seen()).toEqual(['claude-code:no-folder', 'claude-code:work'])
  for (const no of ['/work/tmp', ' ']) expect(await report('--skip', no), no).toMatchObject({ code: 2, out: expect.stringContaining('[--skip FOLDER_NAME]') })
})

it('the program\'s list says of a session of this host too what it waits for, or how its last turn broke off', async () => {
  const m = machine(), n = await host(), { agent } = n.agents as any; mkdirSync(join(m.home, 'cli'), { recursive: true })
  const printed = async (...scope: OwnerAction[]): Promise<string | undefined> => {
    writeFileSync(join(m.home, 'cli', 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: token(n, ...scope), id: 'd-1', name: 'fixture' } } }))
    return (await run(m.home, ['user', 'sessions', '--home', n.baseUrl])).out.split('\n').find(line => line.includes('session-aaaaaaaa11112222'))
  }
  agent.status = 'idle'; agent.session.events.push({ type: 'turn/start', seq: 0, time: T0 }, { type: 'turn/end', seq: 1, time: T0, data: { reason: { kind: 'error', error: { code: 'QUOTA' } } } })
  expect(await printed()).toMatch(/ live .* · stopped \(error QUOTA\)$/)
  agent.session.events.push({ type: 'turn/start', seq: 2, time: T0 }); agent.status = 'running'
  void (n.ctx as any).waterfall('approval/request', { agent, toolName: 'bash', reason: 'to use the net' }, () => new Promise(() => {}))
  expect(await printed()).toMatch(/ live .* · stopped \(dialog\) · waits for you: bash: to use the net$/); expect(await printed('session.list')).toMatch(/ · stopped \(dialog\)$/)
})

it('only the owner\'s delegate for it may report, and what was reported is on that one list alone', async () => {
  const n = await host(), secret = 'a word for the owner', good = token(n, 'session.report')
  expect(await send(n, undefined, [row('a')])).toMatchObject({ status: 401 })
  expect(await send(n, token(n, 'session.list'), [row('a')])).toMatchObject({ status: 403, code: 'owner-delegate-scope' })
  expect(await send(n, good, [row('a', { said: { text: secret, at: T0 }, waiting: [{ what: secret, since: T0 }] })])).toMatchObject({ status: 200, count: 1 })
  expect(await list(n, good)).toMatchObject({ status: 403 })
  expect(JSON.stringify(await list(n, token(n)))).toContain(secret)
  expect((await list(n, token(n), '?team=dsh/canvas/ops')).sessions).toEqual([])
  for (const path of ['/__dsh_a2a/state', '/.well-known/agent-card.json', '/__dsh_a2a/net-doctor']) expect(await (await fetch(`${n.baseUrl}${path}`)).text(), path).not.toContain(secret)
  // Every minute a report: the audit keeps the first.
  await send(n, good, [row('a')]); await send(n, good, [row('b')])
  const lines = (): string[] => readFileSync(join(n.home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').split('\n').filter(line => line.includes('session.report') && line.includes(ID))
  expect(lines()).toHaveLength(1); expect(lines()[0]).not.toContain(secret)
  expect((await list(n, token(n))).sessions.map((s: { id: string }) => s.id)).toEqual(expect.not.arrayContaining(['claude-code:a']))
  // Another delegate that goes on with it leaves a line, and the first is asked for nothing any more.
  const other = token(n, 'session.report')
  await send(n, other, [row('b')]); await send(n, other, [row('b')]); expect(lines()).toHaveLength(2)
  expect(await asked(n.baseUrl, good)).toMatchObject({ status: 409, code: 'machine' })
})

it('two home folders of one machine stand on the list beside each other, and each is asked for its own sessions', async () => {
  const n = await host(), owner = token(n), report = token(n, 'session.report'), linux = 'cccccccccccc', told = async (): Promise<Array<[string, string, string[]]>> => (await list(n, owner)).sessions.filter((s: { harness: string }) => s.harness !== 'dsh').map((s: { id: string; machine: { name: string }; can: string[] }) => [s.id, s.machine.name, s.can]).sort()
  for (let minute = 0; minute < 2; minute++) { await send(n, report, [row('a')]); await send(n, report, [row('b')], { home: linux, machine: { id: ID, name: 'the Linux in it' } }) }
  expect(await told()).toEqual([['claude-code:a', 'a small box', []], ['claude-code:b', 'the Linux in it', []]])
  const waits = asked(n.baseUrl, report, undefined, `?machine=${ID}&home=${linux}`)
  await vi.waitFor(async () => { expect(await told()).toEqual([['claude-code:a', 'a small box', []], ['claude-code:b', 'the Linux in it', ['read']]]) })
  expect(await page(n, owner, 'claude-code:a')).toMatchObject({ status: 404, code: 'not-readable' })
  const read = page(n, owner, 'claude-code:b'), { ask } = await waits; expect(ask).toMatchObject({ session: 'claude-code:b' })
  await asked(n.baseUrl, report, { ask: ask.id, page: { events: [] } }); expect(await read).toMatchObject({ status: 200 })
  for (const at of ['', `?machine=${ID}`, `?machine=${ID}&home=000000000000`]) expect(await asked(n.baseUrl, report, undefined, at), at).toMatchObject({ status: 409, code: 'machine' })
})

it('a session that is not as it should be is left out and named, and the others are on the list', async () => {
  const n = await host()
  expect(await send(n, token(n), [row('a'), null, row('b', { state: 'On' }), row('c')])).toMatchObject({ status: 200, count: 2, left: [{ at: 1, field: 'harness' }, { at: 2, field: 'state' }] })
  expect((await list(n, token(n))).sessions.map((s: { id: string }) => s.id)).toEqual(expect.arrayContaining(['claude-code:a', 'claude-code:c']))
  expect(await send(n, token(n), [], { home: undefined })).toMatchObject({ status: 400, code: 'report', error: expect.stringContaining('home'), next: expect.stringContaining('home') })
  // Text is taken as it stands there, but no more levels of it than anywhere else.
  const deep = Array.from({ length: 64 }).reduce<unknown>(inner => [inner], 'x')
  for (const refused of [await send(n, token(n), [], { more: deep }), await asked(n.baseUrl, token(n), { ask: 'x', page: deep })]) expect(refused).toMatchObject({ status: 400, code: 'malformed-body' })
})

it('a machine that says nothing for fifteen minutes is cut off, also over a restart of the host, and comes back with its next word', async () => {
  const home = tmpHome(), n = await host(home), of = async (at: MeshNode, id = 'a'): Promise<any> => (await list(at, token(at))).sessions.find((s: { id: string }) => s.id === `claude-code:${id}`)
  await send(n, token(n), [row('a', { state: 'stopped', why: 'dialog', waiting: [{ what: 'the order', since: T0 }], mtimeMs: T0 }), row('b', { state: 'working', since: T0, dialogSince: T0, stuck: { since: T0, why: 'dialog' } }), row('c', { state: 'stopped', why: 'limit', until: T0 })])
  const seenAt = (await of(n)).machine.seenAt as number
  await n.dispose(); open.splice(0)
  const again = await host(home)
  expect(await of(again)).toMatchObject({ state: 'stopped', why: 'dialog', live: true }); expect(await of(again, 'c')).toMatchObject({ state: 'stopped', why: 'limit', until: T0 })
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(seenAt + MACHINE_LOST_MS); expect(await of(again)).toMatchObject({ state: 'stopped' }); expect(await of(again, 'b')).toMatchObject({ state: 'working', since: T0, dialogSince: T0, stuck: { since: T0, why: 'dialog' } })
  vi.setSystemTime(seenAt + MACHINE_LOST_MS + 1)
  const lost = await of(again); expect(lost).toMatchObject({ state: 'lost', live: false, waiting: [{ what: 'the order' }], mtimeMs: T0, machine: { seenAt } }); expect(lost.why).toBeUndefined()
  const other = await of(again, 'b'); expect(other.state).toBe('lost'); expect(other.since).toBeUndefined(); for (const gone of ['dialogSince', 'stuck']) expect(other).not.toHaveProperty(gone); expect(await of(again, 'c')).not.toHaveProperty('until')
  await send(again, token(again), [row('a')]); expect(await of(again)).toMatchObject({ state: 'idle', live: true })
  vi.setSystemTime(seenAt + MACHINE_LOST_MS + 2 + MACHINE_FORGOTTEN_MS); expect(await of(again)).toBeUndefined()
})

type Page = { status: number; ok: boolean; events: Array<{ type: string; seq: number; steps?: number; data: Record<string, any> }>; now?: Record<string, unknown>; queued?: unknown; next?: number; code?: string }
const page = async (n: MeshNode, delegate: string, id: string, query = ''): Promise<Page> => {
  const res = await fetch(`${n.baseUrl}/__dsh_a2a/user/session?id=${encodeURIComponent(id)}&format=events${query}`, { headers: { 'X-DSH-Owner-Delegate': delegate } })
  return { status: res.status, ...await res.json() as object } as Page
}
/** Where a machine without a port waits for questions, and where it brings the answers. */
const asked = async (base: string, delegate: string, body?: object, at = `?machine=${ID}&home=${HOME}`): Promise<Record<string, any>> => {
  const res = await fetch(`${base}/__dsh_a2a/user/sessions/asked${body === undefined ? at : ''}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-DSH-Owner-Delegate': delegate, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, ...await res.json() as object }
}
const audit = (n: MeshNode): Array<Record<string, any>> => readFileSync(join(n.home, 'a2a', 'owner-delegates-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, any>)

it('opt-in Codex and Pi Web rows have a last reply and read-only pages from the reporting machine', async () => {
  const n = await host(), m = machine(), { home } = m, cli = join(home, 'cli')
  m.session('other', { status: 'idle' }, [said(T0, 'not selected')])
  const id = '019b67d2-1071-70a6-b254-0123456789ab', timestamp = new Date(T0).toISOString()
  const codex = join(home, '.codex'), day = join(codex, 'sessions', '2026', '01', '05')
  const pi = join(home, '.pi', 'agent'), folder = join(pi, 'sessions', '--project--'), path = join(folder, `2026-01-05_${id}.jsonl`)
  for (const dir of [day, folder, cli]) mkdirSync(dir, { recursive: true })
  const lines = (...rows: Line[]) => rows.map(row => JSON.stringify({ timestamp, ...row }) + '\n').join('')
  writeFileSync(join(codex, 'session_index.jsonl'), lines({ id, thread_name: 'Receipts' }))
  // Desktop continuation files carry both the thread id and an independent part id.
  const log = join(day, `rollout-2026-01-05T08-00-00-${id}_019b67d2-1071-70a6-b254-0123456789ff.jsonl`)
  writeFileSync(log, lines(
    { type: 'session_meta', payload: { id, source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Count receipts' } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: 'private' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Seven receipts' } },
  ))
  writeFileSync(join(pi, 'pi-web-session-index.json'), JSON.stringify({ entries: { [path]: { info: { id, path, name: 'Parcels' } } } }))
  writeFileSync(path, lines(
    { type: 'session', id },
    { type: 'message', id: 'u', parentId: null, message: { role: 'user', content: 'Count parcels' } },
    { type: 'message', id: 'a', parentId: 'u', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Six parcels' }], stopReason: 'stop' } },
  ))
  const reporter = token(n, 'session.report'), owner = token(n, 'session.list', 'session.read')
  writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: reporter, id: 'd-1', name: 'fixture' } } }))
  const without = await run(home, ['user', 'report', '--home', n.baseUrl])
  expect(without, without.out).toMatchObject({ code: 0 })
  const reported = async () => (await list(n, owner)).sessions.filter((r: { id: string }) => r.id.endsWith(id) || r.id === 'claude-code:other').map((r: { id: string }) => r.id).sort()
  expect(await reported()).toEqual(['claude-code:other'])
  expect((await run(home, ['user', 'report', '--sources', 'codex', '--home', n.baseUrl])).code).toBe(0)
  expect(await reported()).toEqual([`codex:${id}`])
  expect((await run(home, ['user', 'report', '--sources', 'codex,wrong', '--home', n.baseUrl])).code).not.toBe(0)
  expect(await reported()).toEqual([`codex:${id}`])
  const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--sources', 'codex,pi-web', '--interval', '10', '--home', n.baseUrl],
    { env: shellHome(home) })
  const ended = once(program, 'close')
  open.push(async () => { program.kill(); await ended })
  let errors = ''
  program.stderr.on('data', chunk => { errors += String(chunk) })
  await vi.waitFor(async () => {
    const rows = (await list(n, owner)).sessions
    for (const [kind, name, text] of [['codex', 'Receipts', 'Seven receipts'], ['pi-web', 'Parcels', 'Six parcels']]) {
      expect(rows, errors).toContainEqual(expect.objectContaining({ id: `${kind}:${id}`, harness: kind, name, state: 'idle', can: ['read'], said: { text, at: T0 } }))
    }
  }, 20_000)
  expect(await reported()).toEqual([`codex:${id}`, `pi-web:${id}`])
  const visible = (await list(n, token(n, 'session.list'))).sessions.filter((row: { id: string }) => row.id.endsWith(id))
  expect(visible).toHaveLength(2)
  for (const row of visible) expect(row).not.toHaveProperty('said')
  appendFileSync(log, lines({ type: 'event_msg', payload: { type: 'turn_aborted' } }))
  const recent = await page(n, owner, `codex:${id}`, '&limit=1')
  expect(recent).toMatchObject({ status: 200, now: { state: 'stopped', why: 'interrupted' } })
  expect(recent.events[0]!.data.message.content).toEqual([{ type: 'text', text: 'Seven receipts' }])
  const older = await page(n, owner, `codex:${id}`, `&before=${String(recent.next)}`)
  expect(older.events[0]!.data.content).toEqual([{ type: 'text', text: 'Count receipts' }])
  const piPage = await page(n, owner, `pi-web:${id}`, '&steps=none')
  expect(piPage.events.map(e => (e.data.message ?? e.data).content[0].text)).toEqual(['Count parcels', 'Six parcels'])
  expect(await page(n, reporter, `pi-web:${id}`)).toMatchObject({ status: 403 })
  expect(JSON.stringify([recent, older, piPage])).not.toContain('private')
  expect(JSON.stringify(audit(n))).not.toMatch(/parcels|receipts/i)
  // A second computer reports a copy. Never pick an arbitrary reporter, even if only one of them answers questions.
  const second = token(n, 'session.report')
  expect(await send(n, second, ['codex', 'pi-web'].map(harness => row('copy', { id: `${harness}:${id}`, harness })))).toMatchObject({ status: 200 })
  const copies = (await list(n, owner)).sessions.filter((s: { id: string }) => s.id.endsWith(id))
  expect(copies).toHaveLength(4)
  for (const copy of copies) expect(copy).toMatchObject({ can: [], ambiguous: true })
  for (const kind of ['codex', 'pi-web']) {
    const denied = await page(n, owner, `${kind}:${id}`)
    expect(denied).toMatchObject({ status: 404, code: 'not-readable' })
    expect(denied).not.toHaveProperty('events')
  }
  expect(await send(n, second, [])).toMatchObject({ status: 200 })
  expect(await page(n, owner, `codex:${id}`)).toMatchObject({ status: 200 })
  // A page may be requested using the previous list, before the next report removes this archived conversation.
  writeFileSync(join(pi, 'pi-web-session-state.json'), JSON.stringify({ sessions: { [id]: { archivedAt: Date.now() } } }))
  const withdrawn = await page(n, owner, `pi-web:${id}`)
  expect(withdrawn).toMatchObject({ status: 404 })
  expect(withdrawn).not.toHaveProperty('events')
}, 45_000)

it('one reporter keeps the production sources, answers pages for every selected harness and never offers to type into a read-only chat', async () => {
  expect(reportSources()).toEqual(['claude-code', 'antigravity'])
  expect(reportSources('pi-web,agy,claude,codex,antigravity')).toEqual(['claude-code', 'antigravity', 'codex', 'pi-web'])
  for (const value of ['', 'codex,', 'claude-code,typo', '__proto__', 'constructor']) expect(reportSources(value)).toBeUndefined()

  const n = await host(), m = machine(), { home } = m, cli = join(home, 'cli')
  const id = '019b67d2-1071-70a6-b254-0123456789ab', timestamp = new Date(T0).toISOString()
  const day = join(home, '.codex', 'sessions', '2026', '01', '05'), pi = join(home, '.pi', 'agent'), folder = join(pi, 'sessions', '--work--')
  const path = join(folder, '2026-01-05_' + id + '.jsonl')
  for (const dir of [day, folder, cli]) mkdirSync(dir, { recursive: true })
  const lines = (...rows: Line[]) => rows.map(row => JSON.stringify({ timestamp, ...row }) + '\n').join('')
  writeFileSync(join(home, '.codex', 'session_index.jsonl'), lines({ id, thread_name: 'Inventory' }))
  writeFileSync(join(day, 'rollout-2026-01-05T08-00-00-' + id + '.jsonl'), lines(
    { type: 'session_meta', payload: { id, source: 'cli', cwd: '/work/trial/inventory' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'Ten bags' } },
  ))
  writeFileSync(join(pi, 'pi-web-session-index.json'), JSON.stringify({ entries: { [path]: { info: { id, path, name: 'Orders' } } } }))
  writeFileSync(path, lines(
    { type: 'session', id, cwd: 'D:\\work\\trial\\orders' },
    { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', content: 'Six orders', stopReason: 'stop' } },
  ))
  m.session('busy', { status: 'busy' }, [said(T0, 'Checking the lids')])
  keepWaiting(home, 'claude-code:busy', [{ what: 'Which lids?', since: T0 }])
  // lsof identifies an open agy window on Mac and Linux. On Windows the other sources must survive its absence.
  conversation(home, 'open', [{ type: 'PLANNER_RESPONSE', content: 'Six lids' }], { title: '"Lids"' })
  const owner = token(n, 'session.list', 'session.read'), reporter = token(n, 'session.report')
  writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: reporter, id: 'd-1', name: 'fixture' } } }))
  const args = ['user', 'report', '--home', n.baseUrl], all = ['--sources', 'claude-code,agy,codex,pi-web']
  const rows = async (): Promise<Array<{ id: string; can: string[]; harness: string }>> => (await list(n, owner)).sessions.filter((r: { harness: string }) => r.harness !== 'dsh')
  const originals = process.platform === 'win32' ? ['claude-code:busy'] : ['antigravity:open', 'claude-code:busy']
  for (const flags of [[], [...all, '--skip', 'trial']]) {
    const once = await run(home, [...args, ...flags])
    expect(once, once.out).toMatchObject({ code: 0 })
    expect((await rows()).map(r => r.id).sort()).toEqual(originals)
  }
  for (const flags of [['--sources', 'bad'], [...all, '--sources', 'codex'], ['--sources', 'codex', '--interval', '30', '--open', 'invalid']]) {
    expect((await run(home, [...args, ...flags])).code).toBe(2)
    expect((await rows()).map(r => r.id).sort()).toEqual(originals)
  }
  // Invalid delivery options must not replace the machine's existing report, even for a paired reporter.
  for (const flags of [
    [...all, '--send-to', 'codex'],
    ['--sources', 'codex', '--interval', '30', '--send-to', 'pi-web'],
    [...all, '--interval', '30', '--send-to', 'agy'],
    [...all, '--interval', '30', '--send-to', 'codex', '--send-to', 'pi-web'],
    ...(process.platform === 'win32' || process.platform === 'darwin' ? [] : [[...all, '--interval', '30', '--send-to', 'codex,pi-web'], [...all, '--interval', '30', '--send-to', 'codex']]),
  ]) {
    const invalid = await run(home, [...args, ...flags])
    expect(invalid).toMatchObject({ code: 2, out: expect.stringContaining('--interval SECONDS --sources LIST --send-to LIST') })
    expect((await rows()).map(r => r.id).sort()).toEqual(originals)
  }
  const project = join(home, 'work')
  mkdirSync(project)
  const mixedCodexFlags = process.platform === 'darwin' ? ['--files', '--send-to', 'codex'] : []
  const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), ...args, ...all, '--interval', '30', '--say', '--open', project, ...mixedCodexFlags], { env: shellHome(home) })
  const ended = once(program, 'close')
  open.push(async () => { program.kill(); await ended })
  let errors = ''
  program.stderr.on('data', chunk => { errors += String(chunk) })
  program.stdout.on('data', chunk => { errors += String(chunk) })
  const expected = [...originals, 'codex:' + id, 'pi-web:' + id]
  await vi.waitFor(async () => {
    const current = await rows()
    expect(current.filter(r => r.can.includes('read')).map(r => r.id).sort(), errors).toEqual(expected)
    const claude = current.find(r => r.harness === 'claude-code')
    expect(claude).toMatchObject({ waiting: [{ what: 'Which lids?' }] })
    if (process.platform === 'win32') expect(claude).toMatchObject({ can: ['read'], mute: 'window' })
    for (const r of current.filter(r => ['pi-web', 'codex'].includes(r.harness))) {
      expect(r.can).toEqual(process.platform === 'darwin' ? ['read', 'files'] : ['read'])
      expect(r).not.toHaveProperty('mute')
    }
  }, 20_000)
  for (const session of expected) {
    const reply = await page(n, owner, session)
    expect(reply, session).toMatchObject({ status: 200 })
    expect(reply.events.length, session).toBeGreaterThan(0)
  }
  // Roll back by restarting the same reporter with its original arguments. A second process would overwrite the first.
  program.kill()
  await ended
  const restored = await run(home, args)
  expect(restored, restored.out).toMatchObject({ code: 0 })
  expect((await rows()).map(r => r.id).sort()).toEqual(originals)
  for (const kind of ['codex', 'pi-web']) expect(await page(n, owner, kind + ':' + id)).toMatchObject({ status: 404 })
}, 60_000)

it('the owner opens a session of another machine: its report program reads the page there and brings it', async () => {
  const n = await host(), m = machine(), cli = join(m.home, 'cli'), owner = token(n), at = new Date(T0).toISOString()
  const waits = { type: 'queue-operation', operation: 'enqueue', timestamp: at, content: 'and the lids' }
  // Words in which a tool or a person put the sign of a broken character are taken as they stand.
  m.session('counts', { status: 'busy', name: 'counts \uFFFD' }, [
    { type: 'user', timestamp: at, message: { role: 'user', content: 'how many\n  boxes? \uFFFD' }, origin: { kind: 'human' } },
    { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb' }] } }, said(T0, 'two'), waits])
  conversation(m.home, 'boxes', [{ type: 'USER_INPUT', content: 'go', created_at: at }])
  mkdirSync(cli, { recursive: true }); writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: token(n, 'session.report'), id: 'd-1', name: 'fixture' } } }))
  const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--interval', '10', '--home', n.baseUrl], { env: shellHome(m.home) })
  const ended = new Promise(resolve => { program.once('close', resolve) }); open.push(async () => { program.kill(); await ended })
  const can = async (): Promise<unknown> => (await list(n, owner)).sessions.find((s: { id: string }) => s.id === 'claude-code:counts')?.can
  await vi.waitFor(async () => { expect(await can()).toEqual(['read']) }, 15_000)
  const whole = await page(n, owner, 'claude-code:counts')
  expect(whole).toMatchObject({ status: 200, ok: true, id: 'claude-code:counts', format: 'events' })
  expect(whole.events.map(e => [e.type, (e.data.message ?? e.data).content[0]])).toEqual([['user/message', { type: 'text', text: 'how many\n  boxes? \uFFFD' }], ['assistant/message', { type: 'tool-call', id: 't1', name: 'Bash', arguments: '{"command":"ls"}' }],
    ['tool/result', { type: 'text', text: 'a\nb' }], ['assistant/message', { type: 'text', text: 'two' }]])
  // Its words alone; and page by page, each request on its own.
  expect((await page(n, owner, 'claude-code:counts', '&steps=none')).events.map(e => [(e.data.message ?? e.data).content[0].text, e.steps])).toEqual([['how many\n  boxes? \uFFFD', 1], ['two', undefined]])
  const last = await page(n, owner, 'claude-code:counts', '&limit=3&chars=1')
  expect(last.events[1]!.data.message.content).toEqual([{ type: 'text', text: 'a', cut: true, total: 3 }])
  // It goes on in a text that was cut.
  expect((await page(n, owner, 'claude-code:counts', `&before=${String(last.events[1]!.seq + 1)}&limit=1&skip=1`)).events[0]!.data.message.content).toEqual([{ type: 'text', text: '\nb', skip: 1, total: 3 }])
  expect((await page(n, owner, 'claude-code:counts', `&before=${String(last.next)}`)).events).toEqual(whole.events.slice(0, 1))
  // The audit says who read what, not what was read; the program's own questions are not in it.
  const kept = audit(n)
  expect(kept.filter(line => line.action === 'read')).toHaveLength(5)
  expect(kept.find(line => line.action === 'read')).toMatchObject({ target: 'claude-code:counts', outcome: 'ok', entries: 4, from: 0 })
  expect(JSON.stringify(kept)).not.toContain('boxes'); expect(kept.filter(line => String(line.url ?? line.path).includes('asked'))).toEqual([])
  // It does not bring again what the owner has.
  const after = async (event: number): Promise<Page> => page(n, owner, 'claude-code:counts', `&after=${String(whole.events[event]!.seq)}`); expect(await after(1)).toStrictEqual({ ...whole, events: whole.events.slice(2) }); expect(await after(3)).toStrictEqual({ ...whole, events: [] })
  // Only sessions the machine tells of; and only for somebody who may read.
  expect(await page(n, owner, 'claude-code:other')).toMatchObject({ status: 404, code: 'unknown-session' })
  expect(await page(n, token(n, 'session.report'), 'claude-code:counts')).toMatchObject({ status: 403 })
  // The newest page says how it stands at that moment; its row on the list has what was reported last.
  expect(whole.now).toEqual({ state: 'working', since: T0 }); expect(last).toHaveProperty('now'); expect(await page(n, owner, 'claude-code:counts', '&before=9')).not.toHaveProperty('now')
  m.session('counts', { status: 'waiting', statusUpdatedAt: T0 + 1 }, [{ ...said(T0, ''), effort: 'high', message: { model: 'c-1', content: [{ type: 'text', text: 'red or blue?' }], usage: { input_tokens: 5, output_tokens: 1 } } }])
  expect((await page(n, owner, 'claude-code:counts')).now).toEqual({ state: 'stopped', why: 'dialog', model: 'c-1', effort: 'high', context: { used: 6 } })
  // With it comes what people said to it that it has not read yet. At rest nothing waits; Antigravity writes nothing of it down.
  expect([whole.queued, last.queued]).toEqual([[{ text: 'and the lids', at: T0 }], [{ text: 'a', at: T0, cut: true }]]); expect(await page(n, owner, 'claude-code:counts', '&before=9')).not.toHaveProperty('queued')
  for (const [status, later, queued] of [['waiting', 2, whole.queued], ['idle', 3, []]] as const) { m.session('counts', { status, statusUpdatedAt: T0 + later }, [waits]); expect((await page(n, owner, 'claude-code:counts')).queued, status).toEqual(queued) }
  const other = await page(n, owner, 'antigravity:boxes'); expect(other.events).toHaveLength(1); expect(other).not.toHaveProperty('queued')
  // The log goes away: the machine says that it cannot read it.
  writeFileSync(join(m.home, '.claude', 'projects', '-work', 'counts.jsonl'), ''); expect((await page(n, owner, 'claude-code:counts')).events).toEqual([])
  program.kill(); await ended
  vi.useFakeTimers({ toFake: ['Date'] })
  await vi.waitFor(async () => { vi.setSystemTime(Date.now() + 31_000); expect(await can()).toEqual([]) })
  expect(await page(n, owner, 'claude-code:counts')).toMatchObject({ status: 404, code: 'not-readable' })
}, 40_000)

it('a home of a release that has the list for reading only is named as what has to be upgraded', async () => {
  const { home } = machine(), old = createServer((_req, res) => { res.writeHead(405, { 'Content-Type': 'application/json' }).end('{"ok":false,"code":"method","error":"GET only"}') }).listen(0, '127.0.0.1')
  open.push(async () => { old.closeAllConnections(); old.close() }); await once(old, 'listening')
  const base = `http://127.0.0.1:${String((old.address() as { port: number }).port)}`; mkdirSync(join(home, 'cli')); writeFileSync(join(home, 'cli', 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_fixture', id: 'd-1', name: 'fixture' } } }))
  const tried = await run(home, ['user', 'report', '--home', base]); expect(tried, tried.out).toMatchObject({ code: 1, out: expect.stringMatching(new RegExp(`^the host at ${base} is older than this program .* upgrade it first\\n$`)) })
})

it('the program goes on when the home lets nobody in for a while, drops its line or says at once that it asks nothing, and reads the sessions it tells of and no other file, whatever the home asks for', async () => {
  const m = machine(), brought: unknown[] = [], fields = new Set<string>(), questions = ['claude-code:../-work/other', 'claude-code:other', 'claude-code:new', 'claude-code:told', 'claude-code:told']
  let shut = true, dropped = 0, refuses = false, printed = '', quiet = 0, waiting = 0, packed = 0; const nothing: number[] = []
  m.session('told', {}, [said(T0, 'told')]); writeFileSync(join(m.home, '.claude', 'sessions', 'new.json'), JSON.stringify({ pid: process.pid, sessionId: 'new', cwd: '/work', status: 'idle' })); writeFileSync(join(m.home, '.claude', 'projects', '-work', 'other.jsonl'), `${JSON.stringify(said(T0, 'not told'))}\n`)
  const home = createServer((req, res) => {
    let text = ''
    req.on('data', chunk => { text += String(chunk) }).on('end', () => {
      if (shut) { shut = false; res.writeHead(401).end(); return }
      // It is of a release that cannot read what comes packed.
      if (req.headers['content-encoding'] !== undefined) { packed++; res.writeHead(400).end('{"code":"malformed-body","error":"malformed body"}'); return }
      // The program waits here for three questions at a time. Two of the three wait in vain, so that what becomes of one can be told.
      if (req.method === 'GET' && waiting < 2) { waiting++; return }
      if (req.method === 'GET' && dropped === 0) { dropped = Date.now(); req.socket.destroy(); return }
      if (req.method === 'GET' && questions.length === 0) return
      // From the last question on, the program cannot read how its sessions stand.
      if (req.method === 'GET' && questions.length === 1) chmodSync(join(m.home, '.claude', 'sessions'), 0)
      res.setHeader('Content-Type', 'application/json')
      // The third time it takes a while to say that it asks nothing, as a home does that has waited for a question.
      if (req.method === 'GET' && nothing.length < 3) { nothing.push(Date.now()); setTimeout(() => { quiet = Date.now(); res.end('{"ok":true}') }, nothing.length === 3 ? 1_200 : 0); return }
      if (req.method === 'GET' && nothing.length === 3) nothing.push(Date.now())
      if (req.method === 'POST' && !req.url!.endsWith('/asked')) for (const row of (JSON.parse(text) as { sessions: object[] }).sessions) Object.keys(row).forEach(key => { fields.add(key) })
      if (req.method === 'POST' && req.url!.endsWith('/asked')) { brought.push(JSON.parse(text)); refuses = questions.length === 0 && brought.length === 5; if (refuses) { res.writeHead(413).end('{"error":"payload too large"}'); return } }
      res.end(JSON.stringify({ ok: true, count: 1, ...(req.method === 'GET' ? { ask: { id: `q${String(questions.length)}`, session: questions.shift(), limit: 5, chars: 100 } } : {}) }))
    })
  }).listen(0, '127.0.0.1')
  await once(home, 'listening'); const base = `http://127.0.0.1:${String((home.address() as { port: number }).port)}`, cli = join(m.home, 'cli')
  mkdirSync(cli, { recursive: true }); writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [base]: { token: 'dshod_fixture', id: 'd-1', name: 'fixture' } } }))
  const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--interval', '10', '--home', base], { env: shellHome(m.home) }), ended = once(program, 'close')
  program.stdout.on('data', chunk => { printed += String(chunk) })
  open.push(async () => { program.kill(); await ended; home.closeAllConnections(); home.close(); chmodSync(join(m.home, '.claude', 'sessions'), 0o700) })
  await vi.waitFor(() => { expect(printed).toMatch(/ not reported: .* answered 401 /) }, 10_000)
  await vi.waitFor(() => { expect(brought, printed).toHaveLength(6) }, 30_000)
  expect(printed).toMatch(/\n\S+ .* reports to .* every 10 s\n/); expect(nothing[0]! - dropped).toBeGreaterThan(9_900); expect(nothing[2]! - nothing[0]!).toBeGreaterThan(1_900); expect(nothing[3]! - quiet).toBeLessThan(900)
  expect(packed).toBe(1); expect([...fields].filter(k => k !== 'memory').sort()).toEqual(['harness', 'id', 'mtimeMs', 'mute', 'name', 'said', 'state'])
  const told = { events: [expect.objectContaining({ type: 'assistant/message' })], now: { state: 'idle' }, queued: [] }
  // One that has said nothing yet has no log. A page the home does not take is followed by the word that there is none, for the owner waits.
  expect(brought).toEqual([{ ask: 'q5' }, { ask: 'q4' }, { ask: 'q3', page: { events: [], now: { state: 'idle' }, queued: [] } }, { ask: 'q2', page: told }, { ask: 'q1', page: { events: told.events, now: {} } }, { ask: 'q1' }])
  expect(printed).toMatch(/ no page of claude-code:told: payload too large\n/); expect(printed.match(/no page of/g)).toHaveLength(1)
}, 60_000)

it('a machine that takes a question and brings nothing, or what is no page, leaves the owner with an answer all the same', async () => {
  const n = await host(), owner = token(n), report = token(n, 'session.report'), can = async (): Promise<unknown> => (await list(n, owner)).sessions.find((s: { id: string }) => s.id === 'claude-code:a').can
  expect(await asked(n.baseUrl, report)).toMatchObject({ status: 409, code: 'machine' })
  await send(n, report, [row('a')])
  // A wait ends with its connection: the machine went to sleep, or its network changed.
  const cut = new AbortController(), gone = fetch(`${n.baseUrl}/__dsh_a2a/user/sessions/asked?machine=${ID}&home=${HOME}`, { headers: { 'X-DSH-Owner-Delegate': report }, signal: cut.signal }).catch(() => undefined)
  await vi.waitFor(async () => { expect(await can()).toEqual(['read']) }); cut.abort(); await gone
  vi.useFakeTimers({ toFake: ['Date'] })
  await vi.waitFor(async () => { vi.setSystemTime(Date.now() + 31_000); expect(await can()).toEqual([]) }); vi.useRealTimers()
  expect(await asked(n.baseUrl, token(n, 'session.read'))).toMatchObject({ status: 403 })
  for (const bad of [undefined, {}, { events: 'x' }, { events: [{ type: 'other', seq: 1, data: {} }] }, { events: [{ type: 'user/message', seq: 'x', data: {} }] }, { events: [{ type: 'user/message', seq: 1 }] }, { events: [], next: -1 }]) {
    const waits = asked(n.baseUrl, report)
    await vi.waitFor(async () => { expect(await can()).toEqual(['read']) })
    const answer = page(n, owner, 'claude-code:a', '&before=99999999999&limit=7'), { ask } = await waits
    expect(ask).toEqual({ id: expect.any(String), session: 'claude-code:a', before: 99_999_999_999, limit: 7, chars: 500 })
    expect(await asked(n.baseUrl, report, { ask: ask.id, page: bad })).toMatchObject({ status: 200, taken: true })
    expect(await answer, JSON.stringify(bad)).toMatchObject({ status: 404, code: 'not-readable', error: expect.stringContaining('a small box') })
  }
  // Whatever else comes with a page, the owner gets a page. An older program does not say how the session stands: its last report does.
  for (const more of [{ code: 'x' }, { code: 'x', status: 99, error: { deep: [] } }, { ok: false, id: 'other', format: 'x', events: [], code: undefined }, { now: { model: 'm-1' } }]) {
    const waits = asked(n.baseUrl, report), read = page(n, owner, 'claude-code:a'), { ask } = await waits
    await asked(n.baseUrl, report, { ask: ask.id, page: { events: [], ...more } })
    expect(await read, JSON.stringify(more)).toEqual({ status: 200, ok: true, id: 'claude-code:a', format: 'events', events: [], now: { state: 'idle', ...('now' in more ? more.now : {}) } })
  }
  // A program of a release that cannot read on in a text brings its beginning again: that is not what comes next.
  for (const block of [{ type: 'text', text: 'whol', cut: true }, { type: 'tool-call', id: 't1', name: 'Bash', arguments: '{"co', cut: true }]) {
    const waits = asked(n.baseUrl, report), read = page(n, owner, 'claude-code:a', '&chars=4&skip=4'), { ask } = await waits; expect(ask).toMatchObject({ chars: 4, skip: 4 })
    await asked(n.baseUrl, report, { ask: ask.id, page: { events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'image' }, block] } } }] } })
    expect(await read, block.type).toMatchObject({ status: 404, code: 'not-readable', error: expect.stringMatching(/a small box is too old .* upgrade it there/) })
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const waits = asked(n.baseUrl, report), silent = page(n, owner, 'claude-code:a'), { ask } = await waits
  vi.advanceTimersByTime(10_000)
  expect(await silent).toMatchObject({ status: 504, code: 'machine-silent', error: expect.stringContaining('a small box') })
  expect(await asked(n.baseUrl, report, { ask: ask.id, page: { events: [] } })).toMatchObject({ taken: false })
})

it('at the port of A2A\'s own the audit keeps no more of a machine that reports every minute', async () => {
  const [peerPort] = await reservePorts(1), n = await host(undefined, { peerPort, peerHost: '127.0.0.1' }), own = `http://127.0.0.1:${String(peerPort)}`, owner = token(n), report = token(n, 'session.report')
  await vi.waitFor(async () => { expect((await fetch(`${own}/.well-known/agent-card.json`)).status).toBe(200) }, 10_000)
  const at = { ...n, baseUrl: own } as MeshNode
  for (let minute = 0; minute < 3; minute++) expect(await send(at, report, [row('a')])).toMatchObject({ status: 200 })
  const waits = asked(own, report), read = page(at, owner, 'claude-code:a'), { ask } = await waits
  expect(await asked(own, report, { ask: ask.id, page: { events: [] } })).toMatchObject({ status: 200, taken: true })
  expect(await read).toMatchObject({ status: 200, events: [] })
  expect(audit(n).map(line => line.action)).toEqual(['session.report', 'read'])
})

it('reports open Windows Antigravity sessions read-only to a real host and serves their transcript pages without lsof', async () => {
  const n = await host(), owner = token(n), repTok = token(n, 'session.report')
  const root = mkdtempSync(join(tmpdir(), 'a2a-win-agy-e2e-')), home = join(root, 'win-user'), cli = join(root, 'cli')
  const winSys = join(root, 'Windows'), psDir = join(winSys, 'System32', 'WindowsPowerShell', 'v1.0')
  const convId = '77777777-7777-4777-8777-777777777777'
  mkdirSync(cli, { recursive: true }); mkdirSync(psDir, { recursive: true })
  conversation(home, convId, [
    { type: 'USER_INPUT', content: '<USER_REQUEST>\n帮我看下线上日志\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', content: 'Windows agy 已排查完成' },
  ], { title: '"Windows Agy 排查"', isOpen: false })
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db-shm'), '')
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'history.jsonl'), `${JSON.stringify({ conversationId: convId, workspace: 'C:\\work\\win-demo', display: 'init', timestamp: T0 })}\n`)
  const psHelper = join(root, 'fake-ps.cjs')
  writeFileSync(psHelper, `const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (args.some(a => a.endsWith('windows-locks.ps1'))) {
  const req = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'), out = {};
  for (const p of (req.locks || [])) if (path.basename(p, '.lock') === ${JSON.stringify(convId)}) out[${JSON.stringify(convId)}] = ${String(process.pid)};
  console.log(JSON.stringify(out));
} else console.log('4C4C4544');
`)
  writeFileSync(join(psDir, 'powershell.exe'), `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(psHelper)} "$@"\n`, { mode: 0o755 })
  writeFileSync(join(cli, 'owner-delegates.json'), JSON.stringify({ homes: { [n.baseUrl]: { token: repTok, id: 'd-win', name: 'win-fixture' } } }))
  const winPreload = `Object.defineProperty(process, "platform", { value: "win32" })`
  const program = spawn(process.execPath, [join(process.cwd(), 'cli', 'a2a.mjs'), 'user', 'report', '--sources', 'antigravity', '--interval', '10', '--home', n.baseUrl], {
    env: {
      PATH: psDir,
      HOME: home,
      USERPROFILE: home,
      SystemRoot: winSys,
      A2A_CLI_HOME: cli,
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(winPreload)}`,
    },
  }), ended = once(program, 'close')
  let printed = ''
  for (const stream of [program.stdout, program.stderr]) stream.on('data', chunk => { printed += String(chunk) })
  open.push(async () => { program.kill(); await ended })

  let found!: Record<string, any>
  await vi.waitFor(async () => {
    const res = await list(n, owner)
    found = res.sessions.find((s: { id: string }) => s.id === `antigravity:${convId}`)
    expect(found?.can, printed).toEqual(['read'])
  }, { timeout: 15_000, interval: 100 })
  expect(found).toMatchObject({
    id: `antigravity:${convId}`,
    harness: 'antigravity',
    name: 'Windows Agy 排查',
    state: 'idle',
    can: ['read'],
    said: { text: 'Windows agy 已排查完成' },
  })
  // Standard 5: reported session row leaks no local PID or filesystem path.
  expect(found).not.toHaveProperty('pid')
  expect(JSON.stringify(found)).not.toContain(home)
  expect(JSON.stringify(found)).not.toContain(winSys)
  expect(JSON.stringify(found)).not.toContain('powershell.exe')
  // Standard 1: read-only Windows Antigravity row refuses prompt, stop, and answer at the real host.
  const voice = token(n, 'session.prompt', 'session.owner-voice'), stopTok = token(n, 'session.stop')
  const ownerSpeaker = { kind: 'owner', id: 'u-1', name: 'Owner' }, browser = { id: 'b'.repeat(40), name: 'Chrome' }
  const promptRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/prompt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voice },
    body: JSON.stringify({ id: `antigravity:${convId}`, mode: 'steer', text: 'blocked', request_id: 'win-agy-p1', speaker: ownerSpeaker, browser }),
  })
  expect(promptRes.status).toBe(409)
  expect(await promptRes.json()).toMatchObject({ ok: false, code: 'window', why: 'off' })
  const stopRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/stop`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': stopTok },
    body: JSON.stringify({ id: `antigravity:${convId}`, request_id: 'win-agy-s1' }),
  })
  expect(stopRes.status).toBe(409)
  const answerRes = await fetch(`${n.baseUrl}/__dsh_a2a/user/session/answer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Owner-Delegate': voice },
    body: JSON.stringify({ id: `antigravity:${convId}`, key: 'k-1', answers: [{ id: '0', selected: ['a'] }], request_id: 'win-agy-a1', speaker: ownerSpeaker, browser }),
  })
  expect(answerRes.status).toBe(409)
  const got = await page(n, owner, `antigravity:${convId}`)
  expect(got).toMatchObject({ status: 200, ok: true, id: `antigravity:${convId}`, format: 'events', now: { state: 'idle' } })
  expect(got.events.map((e: { type: string }) => e.type)).toEqual(['user/message', 'assistant/message'])
  expect(got.events[0].data.content[0].text).toBe('帮我看下线上日志')
  expect(got.events[1].data.message.content[0].text).toBe('Windows agy 已排查完成')
}, 40_000)
