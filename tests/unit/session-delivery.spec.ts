// @vitest-environment node
/** The programs' own ways in on Windows. Nothing real is reached: the helper for Windows, Codex, Pi Web's server and every file are made up here. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { regularFile } from '../../src/reported-chats.ts'
import { chatReader } from '../../src/session-chat-log.ts'

const helper = vi.hoisted(() => ({ windowsSession: vi.fn(), runLocal: vi.fn() }))
vi.mock('../../cli/windows-session.mjs', () => helper)
const { nativeRoutes } = await import('../../cli/session-delivery.mjs')

const ID = '019b67d2-1071-70a6-b254-0123456789ab', OTHER = '019b67d2-1071-70a6-b254-0123456789ac'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const on = (value: string): void => { Object.defineProperty(process, 'platform', { value, configurable: true }) }
beforeEach(() => { on('win32'); vi.stubEnv('SystemRoot', 'C:\\Windows') })
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); helper.windowsSession.mockReset(); helper.runLocal.mockReset() })

const dir = (): string => mkdtempSync(join(tmpdir(), 'a2a-ways-in-'))
const file = (path: string, text = ''): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const begun = vi.fn(), since = (path: string, from: number): object[] => readFileSync(path).subarray(from).toString().split('\n').filter(Boolean).map(line => JSON.parse(line) as object)
/** The way into the one row, or none. */
const wayInto = async (kind: string, more: object, options: object) => {
  const row = { id: `${kind}:${ID}`, harness: kind, state: 'idle', ...more }
  const way = (await nativeRoutes(kind, [row], { skip: [], current: () => true, ...options } as never)).get(row.id)
  return way && ((text: string) => way(text, { begun, since } as never))
}

describe('Claude Code', () => {
  /** A window's session with its registration and its log. */
  const window = () => {
    const home = dir(), at = join(home, '.claude', 'sessions'), log = file(join(home, 'log.jsonl')), rows: object[] = [{ id: `claude-code:${ID}`, harness: 'claude-code', pid: process.pid, state: 'idle' }]
    const says = (more: object = {}): void => { file(join(at, `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, kind: 'interactive', peerProtocol: 1, procStart: '133500000000000000', messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'a'.repeat(32)}`, ...more })) }
    says(); file(join(at, `${String(process.pid)}.${'b'.repeat(64)}.key`), 'key')
    return { log, rows, says, way: () => wayInto('claude-code', { pid: process.pid }, { home, reader: { sessions: () => rows, log: () => log } }) }
  }

  it('is only spoken to on Windows, and only when its registration names this very session in a window of its own', async () => {
    const { says, way } = window()
    expect(await way()).toBeTypeOf('function')
    on('darwin'); expect(await way()).toBeUndefined(); on('win32')
    for (const more of [{ sessionId: OTHER }, { parkedJobId: 'job' }, { kind: 'bg' }, { peerProtocol: 2 }, { pid: 1 }, { messagingSocketPath: '\\\\.\\pipe\\other' }]) { says(more); expect(await way(), JSON.stringify(more)).toBeUndefined() }
  })

  it('gets nothing when it is another process by now, has another inbox, asks something, or is gone', async () => {
    const { rows, says, way } = window(), send = (await way())!, [row] = rows, closed = { code: 'window', why: 'closed', untouched: true }
    for (const more of [{ procStart: '133500000000000001' }, { messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'c'.repeat(32)}` }]) { says(more); expect(await send('go on')).toEqual(closed) }
    says(); rows[0] = { ...row, why: 'dialog' }; expect(await send('go on')).toEqual({ ...closed, why: 'dialog' })
    rows.length = 0; expect(await send('go on')).toEqual(closed)
    expect(helper.windowsSession).not.toHaveBeenCalled()
  })

  it('has the words when they stand in its log as another session\'s; the same words of a person, or in the line of another session, say nothing', async () => {
    const { log, way } = window(), send = (await way())!, writes = (...lines: object[]) => async () => { for (const line of lines) appendFileSync(log, `${JSON.stringify(line)}\n`); return 'wrote' }
    helper.windowsSession.mockImplementationOnce(writes({ type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message:\ngo on\n\nThis came from another Claude session' } }))
    expect(await send('go on')).toEqual({ delivered: 'steered' })
    helper.windowsSession.mockImplementationOnce(writes({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'go on' } }, { type: 'queue-operation', operation: 'enqueue', content: 'go on', sessionId: OTHER }))
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => { now += 2_000; return now })
    expect(await send('go on')).toEqual({ code: 'window', why: 'unsent' })
  })
})

describe('Codex', () => {
  const HELP = 'Usage: codex queue --thread <ID> --message <TEXT> [--resume]'
  const session = ({ name = 'codex.exe', help = HELP, receipt = `Queued message ${OTHER} for thread ${ID}.`, current = (): boolean => true, state = 'idle' } = {}) => {
    const home = dir(), path = file(join(home, '.codex', 'sessions', 'one.jsonl'), '{}\n')
    vi.stubEnv('A2A_CODEX_BIN', file(join(home, name))); helper.runLocal.mockImplementation(async (_file: string, args: string[]) => args[1] === '--help' ? help : receipt)
    return wayInto('codex', {}, { home, current, reader: { reportedPath: () => path, log: () => path, sessions: async (_home: string, _skip: string[], only: string) => only === ID ? [{ state }] : [] } })
  }
  const queued = (): string[][] => helper.runLocal.mock.calls.map(call => call[1] as string[]).filter(args => args[1] !== '--help')

  it('is spoken to by its own program alone, when that one can queue', async () => {
    expect(await session()).toBeTypeOf('function')
    for (const other of [{ name: 'other.exe' }, { help: 'Usage: codex queue --thread <ID> --message <TEXT>' }]) await expect(session(other)).rejects.toThrow('no program of Codex')
    vi.stubEnv('A2A_CODEX_BIN', 'codex.exe'); await expect(wayInto('codex', {}, { home: dir(), reader: { reportedPath: () => 'x', log: () => 'x' } })).rejects.toThrow('no program of Codex')
  })

  it('has the words when the receipt names this session', async () => {
    expect(await (await session())!('--go on')).toEqual({ delivered: 'queued' }); expect(queued()).toEqual([['queue', '--thread', ID, '--message=--go on', '--resume']])
    expect(await (await session({ receipt: `Queued message ${ID} for thread ${OTHER}.` }))!('go on')).toEqual({ code: 'window', why: 'unsent' })
    // At work it sees them when the turn is over.
    expect(await (await session({ state: 'working' }))!('go on')).toEqual({ delivered: 'queued', until: 'turn' })
  })

  it('gets nothing when the session is no longer told', async () => {
    expect(await (await session({ current: () => false }))!('go on')).toMatchObject({ why: 'closed', untouched: true }); expect(queued()).toEqual([])
  })
})

describe('Pi Web', () => {
  const server = { pid: 10, nextPid: 4242, port: 30141 }
  /** Its server on this machine: who holds the port, what it says of the session, how it takes words. */
  const session = async ({ holder = 4242, waiting = [] as string[], state = { running: false } as object | ((path: string) => object), taken = { success: true } as object, status = 200, next = () => server } = {}) => {
    const home = dir(), path = file(join(home, '.pi', 'agent', 'sessions', 'one.jsonl'), '{}\n'), posted: unknown[] = []
    helper.runLocal.mockImplementation(async () => `  TCP    127.0.0.1:30141    0.0.0.0:0    LISTENING    ${String(holder)}\r\n`)
    vi.stubGlobal('fetch', async (url: string, { body }: { body?: string }) => {
      const answer = (value: object, code = 200): Response => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } })
      if (body !== undefined) { posted.push(JSON.parse(body)); return answer(taken, status) }
      return answer(url.endsWith('/agent/running') ? { runningSessionIds: [], awaitingInputSessionIds: waiting } : typeof state === 'function' ? state(path) : state)
    })
    let asked = 0
    return { posted, way: await wayInto('pi-web', {}, { home, reader: { piServer: () => asked++ === 0 ? server : next(), reportedPath: () => path, log: () => path } }) }
  }

  it('takes the words at once, or after the turn it is in', async () => {
    const calm = await session(); expect(await calm.way!('go on')).toEqual({ delivered: 'steered' }); expect(calm.posted).toEqual([{ type: 'prompt', message: 'go on', streamingBehavior: 'followUp' }])
    const busy = await session({ state: (path: string) => ({ running: true, state: { sessionId: ID, sessionFile: path, isStreaming: true } }) }); expect(await busy.way!('go on')).toEqual({ delivered: 'queued', until: 'turn' })
  })

  it('is not asked at a port that another program holds', async () => { expect((await session({ holder: 1 })).way).toBeUndefined() })

  it('gets nothing when it asks something, runs with another file, or its server is another one by now', async () => {
    for (const [why, more] of [['dialog', { waiting: [ID] }], ['closed', { state: { running: true, state: { sessionId: ID, sessionFile: 'elsewhere' } } }], ['closed', { next: () => ({ ...server, nextPid: 7 }) }]] as const) {
      const { posted, way } = await session(more as never); expect(await way!('go on')).toEqual({ code: 'window', why, untouched: true }); expect(posted).toEqual([])
    }
  })

  it('may be asked again after it refused, and not after an answer that says nothing', async () => {
    expect(await (await session({ taken: { accepted: false }, status: 409 })).way!('go on')).toEqual({ code: 'failed', untouched: true })
    expect(await (await session({ taken: {} })).way!('go on')).toEqual({ code: 'window', why: 'unsent' })
  })
})

it('reads no file outside its folder, and of Codex only what is shown of a talk', () => {
  const root = dir(), beside = file(join(dir(), 'one.jsonl')); expect(regularFile(root, beside)).toBeUndefined(); expect(regularFile(dirname(beside), beside)?.isFile()).toBe(true)
  const read = chatReader('codex'), payload = { type: 'agent_message', message: 'go on' }
  expect(read({ type: 'response_item', payload })).toEqual({}); expect(read({ type: 'event_msg', payload })).toMatchObject({ role: 'assistant', text: 'go on' })
})
