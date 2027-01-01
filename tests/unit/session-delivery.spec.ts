// @vitest-environment node
/** Native delivery on Windows and macOS. The platform helpers, Codex, Pi Web's server and every session are made up here. */
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { regularFile } from '../../src/reported-chats.ts'
import { chatReader } from '../../src/session-chat-log.ts'

const { helper, shared, consoles } = vi.hoisted(() => ({ helper: { windowsSession: vi.fn(), runLocal: vi.fn() }, shared: { askCodex: vi.fn() }, consoles: { withConsole: vi.fn() } }))
vi.mock('../../cli/windows-session.mjs', () => helper)
vi.mock('../../cli/codex-server.mjs', () => shared)
vi.mock('../../cli/windows-console.mjs', () => consoles)
const { nativeRoutes, piRenameAvailable } = await import('../../cli/session-delivery.mjs')

const ID = '019b67d2-1071-70a6-b254-0123456789ab', OTHER = '019b67d2-1071-70a6-b254-0123456789ac'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const on = (value: string): void => { Object.defineProperty(process, 'platform', { value, configurable: true }) }
beforeEach(() => { on('win32'); vi.stubEnv('SystemRoot', 'C:\\Windows'); consoles.withConsole.mockReset().mockResolvedValue([]) })
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); helper.windowsSession.mockReset(); helper.runLocal.mockReset(); shared.askCodex.mockReset() })

const dir = (): string => mkdtempSync(join(tmpdir(), 'a2a-ways-in-'))
const file = (path: string, text = ''): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path }
const begun = vi.fn(), since = (path: string, from: number): object[] => readFileSync(path).subarray(from).toString().split('\n').filter(Boolean).map(line => JSON.parse(line) as object)
/** The way into the one row, or none. */
const wayInto = async (kind: string, more: object, options: object) => {
  const row = { id: `${kind}:${ID}`, harness: kind, state: 'idle', ...more }
  const way = (await nativeRoutes(kind, [row], { skip: [], current: () => true, ...options } as never)).get(row.id)
  return way && Object.assign((text: string, mode?: string, ifIdle?: boolean) => way(text, { begun, since, mode, ifIdle } as never), { ways: way.ways as object, stop: way.stop as (() => Promise<object>) | undefined })
}
/** Time goes by quickly: what is waited for in vain does not hold up the case. */
const hurry = (): void => { let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => { now += 700; return now }) }

describe('Claude Code', () => {
  /** A window's session with its registration and its log. */
  const window = () => {
    const home = dir(), at = join(home, '.claude', 'sessions'), log = file(join(home, 'log.jsonl')), rows: object[] = [{ id: `claude-code:${ID}`, harness: 'claude-code', pid: process.pid, state: 'idle' }]
    const says = (more: object = {}): void => { file(join(at, `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, sessionId: ID, kind: 'interactive', peerProtocol: 1, procStart: '133500000000000000', messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'a'.repeat(32)}`, ...more })) }
    says(); file(join(at, `${String(process.pid)}.${'b'.repeat(64)}.key`), 'key')
    return { home, log, rows, says, way: () => wayInto('claude-code', { pid: process.pid }, { home, reader: { sessions: () => rows, log: () => log } }) }
  }

  it('is typed into where it runs in a terminal whose window can be, and has its inbox otherwise', async () => {
    const { home, log, rows, says } = window(), row = { id: `claude-code:${ID}`, harness: 'claude-code', pid: process.pid, state: 'idle' }, its = { pid: process.pid, start: '133500000000000000' }
    const way = async (more: object = {}) => (await nativeRoutes('claude-code', [{ ...row, ...more }], { home, reader: { sessions: () => rows, log: () => log }, skip: [], current: () => true } as never)).get(row.id)
    consoles.withConsole.mockImplementation(async (all: object[]) => all)
    // Its inbox is not needed for that; and a session that asks something is told as one whose window is typed into, as on a Mac.
    says({ entrypoint: 'cli', messagingSocketPath: undefined }); for (const more of [{}, { why: 'dialog' }]) expect(await way(more)).toEqual({ console: its, ways: { steer: true, queue: true, stop: true, recall: true, model: true } }); expect(consoles.withConsole).toHaveBeenLastCalledWith([its])
    // It goes there also when it has an inbox, and when nothing can be read of another one.
    says({ entrypoint: 'cli' }); expect(await way()).toMatchObject({ console: its })
    expect((await nativeRoutes('claude-code', [{ ...row, id: `claude-code:${OTHER}`, pid: 1 }, row], { home, reader: { sessions: () => rows, log: () => log }, skip: [], current: () => true } as never)).get(row.id)).toMatchObject({ console: its })
    // The app and the editors have no window of this kind; nor has a session in the background, or one that another process runs.
    for (const more of [{ entrypoint: 'claude-desktop' }, { entrypoint: 'claude-vscode' }, {}]) { says(more); expect(await way(), JSON.stringify(more)).toBeTypeOf('function') }
    for (const more of [{ parkedJobId: 'job' }, { kind: 'bg' }, { sessionId: OTHER }, { procStart: 'Mon Jan  5 08:00:00 2026' }]) { says({ entrypoint: 'cli', ...more }); expect(await way(), JSON.stringify(more)).toBeUndefined() } expect(consoles.withConsole).toHaveBeenLastCalledWith([])
    consoles.withConsole.mockResolvedValue([]); says({ entrypoint: 'cli' }); expect(await way()).toBeTypeOf('function'); expect(consoles.withConsole).toHaveBeenLastCalledWith([its])
  })

  it('says so when that window holds the words back until somebody lets them in', async () => {
    const { log, way } = window(), send = (await way())!
    helper.windowsSession.mockImplementationOnce(async () => { appendFileSync(log, `${JSON.stringify({ type: 'system', sessionId: ID, content: 'Held peer message — from an unidentified session; preview: «go on» — not delivered to Claude (1 held).' })}\n`); return 'wrote' })
    expect(await send('go on')).toEqual({ delivered: 'queued', until: 'click' })
    // Somebody who writes that there does not hold anything back, nor does anything else that its program says.
    helper.windowsSession.mockImplementationOnce(async () => { appendFileSync(log, `${JSON.stringify({ type: 'system', sessionId: ID, content: 'Conversation compacted' })}\n${JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: ID, content: 'Held peer message — what does that mean?' })}\n`); return 'wrote' }); hurry()
    expect(await send('go on')).toEqual({ code: 'window', why: 'unsent' })
  })

  it('is only spoken to on Windows, and only when its registration names this very session in a window of its own', async () => {
    const { home, log, rows, says, way } = window(), at = join(home, '.claude', 'sessions')
    expect(await way()).toBeTypeOf('function')
    // A process that is gone has written the same down.
    const { pid } = spawnSync('true'), its = JSON.parse(readFileSync(join(at, `${String(process.pid)}.json`), 'utf8')) as object
    file(join(at, `${String(pid)}.json`), JSON.stringify({ ...its, pid })); file(join(at, `${String(pid)}.${'b'.repeat(64)}.key`), 'key'); expect(await wayInto('claude-code', { pid }, { home, reader: { sessions: () => rows, log: () => log } })).toBeUndefined()
    // What is said there is read before its next step. Nothing but a key in its window ends its turn.
    expect((await way())!.ways).toEqual({ steer: true, stop: 'no-entry', recall: 'no-entry' }); expect((await way())!.stop).toBeUndefined()
    on('darwin'); expect(await way()).toBeUndefined(); on('win32')
    // One that has written nothing down there takes none of the others with it.
    const other = `claude-code:${OTHER}`, all = await nativeRoutes('claude-code', [{ id: other, harness: 'claude-code', pid: 2 ** 22 + 1, state: 'idle' }, rows[0]] as never, { home, reader: { sessions: () => rows, log: () => log }, skip: [], current: () => true } as never); expect([...all.keys()]).toEqual([`claude-code:${ID}`])
    for (const more of [{ sessionId: OTHER }, { parkedJobId: 'job' }, { kind: 'bg' }, { peerProtocol: 2 }, { pid: 1 }, { messagingSocketPath: '\\\\.\\pipe\\other' }]) { says(more); expect(await way(), JSON.stringify(more)).toBeUndefined() }
  })

  it('gets nothing when it is another process by now, has another inbox, asks something, or is gone', async () => {
    const { rows, says, way } = window(), send = (await way())!, [row] = rows, closed = { code: 'window', why: 'closed', untouched: true }
    for (const more of [{ procStart: '133500000000000001' }, { messagingSocketPath: `\\\\.\\pipe\\LOCAL\\cc-msg-${'c'.repeat(32)}` }, { sessionId: OTHER }, { kind: 'bg' }]) { says(more); expect(await send('go on'), JSON.stringify(more)).toEqual(closed) }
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
  const session = ({ name = 'codex.exe', help = HELP, receipt = `Queued message ${OTHER} for thread ${ID}.`, current = (): boolean => true, state = 'idle', record = (_path: string): void => {}, reader = {} } = {}) => {
    const home = dir(), path = file(join(home, '.codex', 'sessions', 'one.jsonl'), '{}\n'); record(path)
    vi.stubEnv('A2A_CODEX_BIN', file(join(home, name))); helper.runLocal.mockImplementation(async (_file: string, args: string[]) => args[1] === '--help' ? help : receipt)
    return wayInto('codex', { state }, { home, current, reader: Object.assign(reader, { reportedPath: () => path, log: () => path, sessions: async (_home: string, _skip: string[], only: string) => only === ID ? [{ state }] : [] }) })
  }
  const row = (type: string, payload: object): string => `${JSON.stringify({ timestamp: '2026-01-05T08:00:00Z', type, payload })}\n`
  /** The server its windows share: what it answers to each request, and what stands in the session's record then. */
  const serves = (answers: Record<string, object | undefined | (() => object | undefined)>) => {
    let path = ''; shared.askCodex.mockImplementation(async (_file: string, _env: object, method: string) => { const told = answers[method]; return typeof told === 'function' ? told() : told })
    const asked = (): Array<[string, object]> => shared.askCodex.mock.calls.filter(call => call[2] !== 'thread/loaded/list').map(call => [call[2] as string, call[3] as object])
    return { asked, record: (at: string): void => { path = at; appendFileSync(path, row('event_msg', { type: 'task_started', turn_id: 't-1' })) }, tells: (type: string, payload: object): void => { appendFileSync(path, row(type, payload)) } }
  }
  const HAS = { 'thread/loaded/list': { result: { data: [ID] } } }, said = (text: string): object => ({ type: 'item_completed', turn_id: 't-1', item: { type: 'UserMessage', content: [{ type: 'text', text }] } })
  const queued = (): string[][] => helper.runLocal.mock.calls.map(call => call[1] as string[]).filter(args => args[1] !== '--help')

  it.skipIf(!process.getuid)('on macOS shares the same server controls as Windows when signed in, and falls back to no-server + queue when disconnected', async () => {
    on('darwin')
    const home = dir(), bin = file(join(home, 'codex')), path = file(join(home, '.codex', 'sessions', 'one.jsonl'), row('event_msg', { type: 'task_started', turn_id: 't-1' }))
    chmodSync(bin, 0o755)
    vi.stubEnv('A2A_CODEX_BIN', bin)
    let signedIn = false, state = 'working'
    const reader = { reportedPath: () => path, log: () => path, sessions: () => [{ state }] }
    const way = () => wayInto('codex', { state }, { home, reader })
    const sent: string[][] = []
    helper.runLocal.mockImplementation(async (exe, args, _ms, _input, env) => {
      expect(exe).toBe(bin)
      if (args[1] === '--help') return HELP
      expect(env.CODEX_HOME).toBe(join(home, '.codex'))
      if (args[0] === 'login') {
        expect(args).toEqual(['login', 'status'])
        return signedIn ? '' : undefined
      }
      sent.push(args)
      return `Queued message ${OTHER} for thread ${ID}.`
    })
    // Signed out -> read-only, never probes shared server
    expect(await way()).toBeUndefined()
    expect(shared.askCodex).not.toHaveBeenCalled()

    // Signed in, no shared server (e.g. --no-daemon or older CLI) -> no-server, queue still works
    signedIn = true
    shared.askCodex.mockResolvedValue(undefined)
    const noSrv = (await way())!
    expect(noSrv.ways).toEqual({ queue: true, steer: 'no-server', stop: 'no-server', recall: true })
    expect(await noSrv('wait after turn', 'steer')).toEqual({ delivered: 'queued', until: 'turn' })
    expect(sent).toEqual([['queue', '--thread', ID, '--message=wait after turn', '--resume']])
    expect(await noSrv.stop!()).toEqual({ ok: false, code: 'no-stop', why: 'no-server' })

    // Signed in, joined to shared server -> steer + stop + queue work just like Windows
    const reader2 = { reportedPath: () => path, log: () => path, sessions: () => [{ state }] }
    const at = serves({
      ...HAS,
      'turn/steer': () => { at.tells('event_msg', said('mid-turn')); return { result: { turnId: 't-1' } } },
      'turn/interrupt': () => { at.tells('event_msg', { type: 'turn_aborted', turn_id: 't-1', reason: 'interrupted' }); return { result: {} } },
      'thread/queue/start': { result: {} },
    })
    at.record(path)
    const send = (await wayInto('codex', { state }, { home, reader: reader2 }))!
    expect(send.ways).toEqual({ queue: true, steer: true, stop: true, recall: true })
    expect(await send('mid-turn', 'steer')).toEqual({ delivered: 'steered' })

    // Sign out before stop -> stopCodex checks codexReady and refuses as closed without calling turn/interrupt
    signedIn = false
    shared.askCodex.mockClear()
    expect(await send.stop!()).toEqual({ ok: false, code: 'window', why: 'closed' })
    expect(shared.askCodex).not.toHaveBeenCalled()
    expect(await send('stale')).toMatchObject({ why: 'closed', untouched: true })
    expect(await way()).toBeUndefined()

    // Sign back in -> stopCodex succeeds and resumes queued messages
    signedIn = true
    expect(await send.stop!()).toEqual({ ok: true, stopped: true, resumed: true })

    // Untrusted binary before stop -> stopCodex checks codexBinary and refuses as closed
    chmodSync(bin, 0o775)
    shared.askCodex.mockClear()
    expect(await send.stop!()).toEqual({ ok: false, code: 'window', why: 'closed' })
    expect(shared.askCodex).not.toHaveBeenCalled()
    chmodSync(bin, 0o755)
  })

  it.skipIf(!process.getuid)('on macOS requires a trusted executable even after its queue help has been checked', async () => {
    on('darwin')
    const home = dir(), bin = file(join(home, 'codex')), path = file(join(home, '.codex', 'sessions', 'one.jsonl'))
    const way = () => wayInto('codex', {}, { home, reader: { reportedPath: () => path, log: () => path } })
    vi.stubEnv('A2A_CODEX_BIN', bin)
    chmodSync(bin, 0o644)
    await expect(way()).rejects.toThrow('no program of Codex')
    expect(helper.runLocal).not.toHaveBeenCalled()
    chmodSync(bin, 0o755)
    helper.runLocal.mockResolvedValue(HELP)
    const send = (await way())!
    chmodSync(bin, 0o775)
    helper.runLocal.mockClear()
    expect(await send('stale')).toMatchObject({ why: 'closed', untouched: true })
    await expect(way()).rejects.toThrow('no program of Codex')
    chmodSync(bin, 0o755)
    const link = join(dir(), 'codex')
    symlinkSync(bin, link)
    for (const bad of [link, 'codex', file(join(home, 'codex.exe'))]) {
      vi.stubEnv('A2A_CODEX_BIN', bad)
      await expect(way()).rejects.toThrow('no program of Codex')
    }
    expect(helper.runLocal).not.toHaveBeenCalled()
  })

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
    const way = (await session({ current: () => false }))!; expect(await way('go on')).toMatchObject({ why: 'closed', untouched: true }); expect(queued()).toEqual([]); expect(await way.stop!()).toEqual({ ok: false, code: 'window', why: 'closed' })
  })

  it('takes words into the turn at hand, and lets it be ended, only where the server its windows share has the session open; that one is not asked with each report', async () => {
    const none = { steer: 'no-server', queue: true, stop: 'no-server', recall: true }, all = { steer: true, queue: true, stop: true, recall: true }, reader = {}
    for (const told of [undefined, { sent: true }, { refused: 'no' }, { result: { data: [OTHER] } }, { result: {} }, { result: { data: 7 } }]) { serves({ 'thread/loaded/list': told }); expect((await session())!.ways, JSON.stringify(told)).toEqual(none) }
    shared.askCodex.mockRejectedValue(new Error('gone')); expect((await session())!.ways).toEqual(none)
    serves(HAS); const asked = (): number => shared.askCodex.mock.calls.length, before = asked(); let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
    for (const [state, later, times] of [['idle', 0, 1], ['idle', 599_000, 1], ['working', 0, 2], ['working', 14_000, 2], ['working', 1_000, 3], ['idle', 600_000, 4]] as const) { now += later; expect((await session({ state, reader }))!.ways).toEqual(all); expect(asked() - before, `${state} ${String(later)}`).toBe(times) }
  })

  it('has them in its turn when that server took them for it, and read as soon as they stand in its record', async () => {
    const steer = ['turn/steer', { threadId: ID, expectedTurnId: 't-1', input: [{ type: 'text', text: 'go on', text_elements: [] }] }], work = { state: 'working' }
    const at = serves({ ...HAS, 'turn/steer': () => { at.tells('event_msg', said('go on')); return { result: { turnId: 't-1' } } } }); expect(await (await session({ ...work, record: at.record }))!('go on', 'steer')).toEqual({ delivered: 'steered' }); expect(at.asked()).toEqual([steer])
    // It is only writing something: they are read after that. Other words that come in meanwhile are not these.
    hurry(); const slow = serves({ ...HAS, 'turn/steer': () => { slow.tells('event_msg', said('stay')); return { result: { turnId: 't-1' } } } }); expect(await (await session({ ...work, record: slow.record }))!('go on', 'steer')).toEqual({ delivered: 'queued', until: 'step' })
    // Nobody knows whether they arrived: they are not said a second time.
    const lost = serves({ ...HAS, 'turn/steer': { sent: true } }); expect(await (await session({ ...work, record: lost.record }))!('go on', 'steer')).toEqual({ code: 'window', why: 'unsent' }); expect(queued()).toEqual([])
  })

  it('has them wait for the end of the turn where they are to, or cannot go into it', async () => {
    const wait = { delivered: 'queued', until: 'turn' }
    for (const [mode, told, asks] of [['queue', { result: {} }, 0], [undefined, { result: {} }, 0], ['steer', { refused: 'expected active turn id' }, 1], ['steer', undefined, 1]] as const) {
      const at = serves({ ...HAS, 'turn/steer': told }); shared.askCodex.mockClear(); helper.runLocal.mockClear(); expect(await (await session({ state: 'working', record: at.record }))!('go on', mode)).toEqual(wait); expect(at.asked()).toHaveLength(asks); expect(queued()).toHaveLength(1)
    }
  })

  it('at rest is told to begin with what is in its line: after a turn that was ended it would not by itself', async () => {
    const at = serves({ ...HAS, 'thread/queue/start': () => { at.tells('event_msg', said('go on')); return { result: {} } } }), rests = (path: string): void => { at.record(path); at.tells('event_msg', { type: 'turn_aborted', turn_id: 't-1', reason: 'interrupted' }) }
    expect(await (await session({ state: 'stopped', record: rests }))!('go on', 'steer')).toEqual({ delivered: 'steered' }); expect(at.asked()).toEqual([['thread/queue/start', { threadId: ID }]]); expect(queued()).toHaveLength(1)
  })

  it('has its turn ended by that server, which begins with what waited then; the command it ran goes on', async () => {
    const ends = (): object => { at.tells('event_msg', { type: 'turn_aborted', turn_id: 't-1', reason: 'interrupted' }); return { result: {} } }, stop = ['turn/interrupt', { threadId: ID, turnId: 't-1' }], next = ['thread/queue/start', { threadId: ID }]
    let at = serves({ ...HAS, 'turn/interrupt': () => ends(), 'thread/queue/start': { refused: 'queue is empty' } }); expect(await (await session({ record: at.record }))!.stop!()).toEqual({ ok: true, stopped: true }); expect(at.asked()).toEqual([stop, next])
    shared.askCodex.mockClear(); at = serves({ ...HAS, 'turn/interrupt': () => ends(), 'thread/queue/start': { result: {} } }); const runs = (path: string): void => { at.record(path); at.tells('response_item', { type: 'custom_tool_call', call_id: 'c', name: 'exec', input: 'const r = await tools.exec_command({ cmd: "sleep 60" })' }) }
    expect(await (await session({ record: runs }))!.stop!()).toEqual({ ok: true, stopped: true, command: 'goes-on', resumed: true })
    // Over by itself in that very moment, it is over.
    at = serves({ ...HAS, 'turn/interrupt': () => { ends(); return { refused: 'no active turn to interrupt' } } }); expect(await (await session({ record: at.record }))!.stop!()).toEqual({ ok: true, stopped: true })
  })

  it('is not told as ended where nothing ran, where that server is not there or refuses, or where its record does not say so', async () => {
    const at = serves(HAS); expect(await (await session())!.stop!()).toEqual({ ok: true, stopped: false }); expect(at.asked()).toEqual([]); hurry()
    for (const [told, answer] of [[undefined, { code: 'no-stop', why: 'no-server' }], [{ refused: 'thread not found' }, { code: 'no-stop', why: 'no-server' }], [{ sent: true }, { code: 'stop-unconfirmed' }], [{ result: {} }, { code: 'stop-unconfirmed' }]] as const) {
      const at = serves({ ...HAS, 'turn/interrupt': told }); expect(await (await session({ record: at.record }))!.stop!(), JSON.stringify(told)).toEqual({ ok: false, ...answer })
    }
  })
})

describe('Pi Web', () => {
  const server = { pid: 10, nextPid: 4242, port: 30141 }
  /** Its server on this machine: who holds the port, what it says of the session, how it takes words. */
  const session = async ({ holder = 4242, waiting = [] as string[], state = { running: false } as object | ((path: string) => object), taken = { success: true } as object | ((path: string, body: Record<string, unknown>) => object), status = 200, next = () => server } = {}) => {
    const home = dir(), path = file(join(home, '.pi', 'agent', 'sessions', 'one.jsonl'), '{}\n'), posted: unknown[] = []
    helper.runLocal.mockImplementation(async () => `  TCP    127.0.0.1:30141    0.0.0.0:0    LISTENING    ${String(holder)}\r\n`)
    vi.stubGlobal('fetch', async (url: string, { body }: { body?: string }) => {
      const answer = (value: object, code = 200): Response => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } })
      if (body !== undefined) { const asked = JSON.parse(body) as Record<string, unknown>; posted.push(asked); return answer(typeof taken === 'function' ? taken(path, asked) : taken, status) }
      return answer(url.endsWith('/agent/running') ? { runningSessionIds: [], awaitingInputSessionIds: waiting } : typeof state === 'function' ? state(path) : state)
    })
    let asked = 0
    return { posted, way: await wayInto('pi-web', {}, { home, reader: { piServer: () => asked++ === 0 ? server : next(), reportedPath: () => path, log: () => path } }) }
  }

  const works = (path: string): object => ({ running: true, state: { sessionId: ID, sessionFile: path, isStreaming: true } })
  it('takes the words at once, or while it works into the turn it is in, or after that', async () => {
    const calm = await session(); expect(await calm.way!('go on')).toEqual({ delivered: 'steered' }); expect(calm.posted).toEqual([{ type: 'prompt', message: 'go on', streamingBehavior: 'followUp' }]); expect(calm.way!.ways).toEqual({ steer: true, queue: true, stop: true, recall: true })
    const busy = await session({ state: works })
    expect(await busy.way!('go on', 'queue', true)).toEqual({ code: 'busy', untouched: true }); expect(busy.posted).toEqual([])
    for (const mode of [undefined, 'queue']) expect(await busy.way!('go on', mode)).toEqual({ delivered: 'queued', until: 'turn' })
    expect(await busy.way!('go on', 'steer')).toEqual({ delivered: 'queued', until: 'step' }); expect(busy.posted.map(one => (one as { streamingBehavior: string }).streamingBehavior)).toEqual(['followUp', 'followUp', 'steer'])
  })

  it('may take longer over words that were kept back, as nobody waits for the answer: it loads a session first that is not loaded', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout'), { way } = await session(), over = (): number[] => limits.mock.calls.splice(0).map(([ms]) => ms).filter(ms => ms !== 1450)
    await way!('go on'); expect(over()).toEqual([7600]); await way!('go on', 'queue', true); expect(over()).toEqual([20_000])
  })

  const tells = (path: string, message: object): void => { appendFileSync(path, `${JSON.stringify({ type: 'message', message })}\n`) }, over = { role: 'assistant', stopReason: 'aborted' }
  it('has its turn ended, with the command that ran in it, and is told again what waited: it gives that back and keeps none of it', async () => {
    const runs = await session({ state: works, taken: path => { tells(path, { role: 'toolResult', isError: true, content: [{ type: 'text', text: 'Command aborted' }] }); tells(path, over); return { success: true, data: { steering: [], followUp: [] } } } })
    expect(await runs.way!.stop!()).toEqual({ ok: true, stopped: true, command: 'ended' }); expect(runs.posted).toEqual([{ type: 'abort' }])
    // Pictures come back too, larger than any other answer of its.
    const data = 'aGkh'.repeat(200_000), waited = await session({ state: works, taken: (path, { type }) => type !== 'abort' ? { success: true, data: null } : (tells(path, over), { success: true, data: { steering: ['first', 7], followUp: ['then'], images: [null, { data, mimeType: 'image/png' }] } }) })
    expect(await waited.way!.stop!()).toEqual({ ok: true, stopped: true, resumed: true })
    expect(waited.posted.map(one => ({ ...one as { images?: object[] }, images: (one as { images?: object[] }).images?.map(picture => JSON.stringify(picture).length) }))).toEqual([{ type: 'abort' }, { type: 'prompt', message: 'first', streamingBehavior: 'steer', images: [JSON.stringify({ type: 'image', data, mimeType: 'image/png' }).length] }, { type: 'prompt', message: 'then', streamingBehavior: 'followUp' }])
  })

  it('is told as ended by what its log says: another tool that failed is no command that was ended, and an answer that got lost changes nothing', async () => {
    const failed = await session({ state: works, taken: path => { tells(path, { role: 'toolResult', isError: true, content: [{ type: 'text', text: 'No such file' }] }); tells(path, over); return { success: true, data: null } } }); expect(await failed.way!.stop!()).toEqual({ ok: true, stopped: true })
    const lost = await session({ state: works, taken: path => { tells(path, over); throw new Error('no answer') } }); expect(await lost.way!.stop!()).toEqual({ ok: true, stopped: true })
  })

  it('is asked again to take them back when it does not at once, and it is written down when it never did', async () => {
    let no = 1; const slow = await session({ state: works, taken: (path, { type }) => type === 'abort' ? (tells(path, over), { success: true, data: { steering: [], followUp: ['then'] } }) : { success: no-- <= 0 } })
    expect(await slow.way!.stop!()).toEqual({ ok: true, stopped: true, resumed: true }); expect(slow.posted).toHaveLength(3)
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined); hurry(); no = 99; const never = await session({ state: works, taken: (path, { type }) => type === 'abort' ? (tells(path, over), { success: true, data: { steering: ['a secret'], followUp: [] } }) : { success: no-- <= 0 } })
    expect(await never.way!.stop!()).toEqual({ ok: true, stopped: true }); expect(log.mock.calls.flat().join('\n')).toContain(`pi-web:${ID} was stopped, and did not take back 1 of the words that waited`); expect(log.mock.calls.flat().join('\n')).not.toContain('secret')
  })

  it('is not told as ended where nothing ran, where it asks something or is another one by now, or where its log does not say so', async () => {
    const calm = await session(); expect(await calm.way!.stop!()).toEqual({ ok: true, stopped: false }); expect(calm.posted).toEqual([]); hurry()
    for (const [why, more] of [['dialog', { waiting: [ID] }], ['closed', { state: { running: true, state: { sessionId: ID, sessionFile: 'elsewhere' } } }]] as const) { const { posted, way } = await session(more as never); expect(await way!.stop!()).toEqual({ ok: false, code: 'window', why }); expect(posted).toEqual([]) }
    expect(await (await session({ state: works })).way!.stop!()).toEqual({ ok: false, code: 'stop-unconfirmed' })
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

  it('verifies loopback ownership via /usr/sbin/lsof on macOS and delivers idle, steer, queue, stop, and resume', async () => {
    on('darwin')
    vi.stubEnv('SystemRoot', '')
    const home = dir(), path = file(join(home, '.pi', 'agent', 'sessions', 'mac.jsonl'), '{}\n'), posted: unknown[] = []
    const uidArgs = typeof process.getuid === 'function' ? ['-u', String(process.getuid())] : []
    helper.runLocal.mockImplementation(async (bin: string) => bin === '/usr/sbin/lsof' ? `p${String(server.nextPid)}\nn127.0.0.1:${String(server.port)}\n` : undefined)
    let stateObj: object = { running: false }
    vi.stubGlobal('fetch', async (url: string, { body }: { body?: string }) => {
      const answer = (value: object, code = 200): Response => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } })
      if (body !== undefined) {
        const asked = JSON.parse(body) as Record<string, unknown>
        posted.push(asked)
        if (asked.type === 'abort') { tells(path, over); return answer({ success: true, data: { steering: [], followUp: [] } }) }
        return answer({ success: true })
      }
      return answer(url.endsWith('/agent/running') ? { runningSessionIds: [], awaitingInputSessionIds: [] } : stateObj)
    })
    const opts = { home, reader: { piServer: () => server, reportedPath: () => path, log: () => path } }
    // No Pi Web on Mac: never invokes lsof at all.
    expect(await wayInto('pi-web', {}, { home, reader: { piServer: () => undefined, reportedPath: () => path, log: () => path } })).toBeUndefined()
    expect(await piRenameAvailable(home, { piServer: () => undefined } as never)).toBeUndefined()
    expect(helper.runLocal).not.toHaveBeenCalled()

    const way = await wayInto('pi-web', {}, opts)
    expect(way).toBeDefined()
    expect(way!.ways).toEqual({ steer: true, queue: true, stop: true, recall: true })
    expect(helper.runLocal).toHaveBeenCalledWith('/usr/sbin/lsof', ['-nP', '-a', ...uidArgs, '-p', String(server.nextPid), '-iTCP:' + String(server.port), '-sTCP:LISTEN', '-F', 'pn'], 1900)
    expect(await piRenameAvailable(home, opts.reader as never)).toEqual(server)
    // Resume stopped/idle session (running: false)
    expect(await way!('resume on mac')).toEqual({ delivered: 'steered' })
    // Steer, queue, and stop while working
    stateObj = works(path)
    expect(await way!('steer on mac', 'steer')).toEqual({ delivered: 'queued', until: 'step' })
    expect(await way!('queue on mac', 'queue')).toEqual({ delivered: 'queued', until: 'turn' })
    expect(await way!.stop!()).toEqual({ ok: true, stopped: true })
    expect(posted).toEqual([
      { type: 'prompt', message: 'resume on mac', streamingBehavior: 'followUp' },
      { type: 'prompt', message: 'steer on mac', streamingBehavior: 'steer' },
      { type: 'prompt', message: 'queue on mac', streamingBehavior: 'followUp' },
      { type: 'abort' },
    ])

    // Fail closed if port holder changes between discovery (wayInto) and send/stop!
    const beforeSwap = posted.length
    helper.runLocal.mockImplementation(async () => `p9999\nn127.0.0.1:${String(server.port)}\n`)
    expect(await way!('after port swap')).toEqual({ code: 'window', why: 'closed', untouched: true })
    expect(await way!.stop!()).toEqual({ ok: false, code: 'window', why: 'closed' })
    expect(posted).toHaveLength(beforeSwap)
    expect(await wayInto('pi-web', {}, opts)).toBeUndefined()
    expect(await piRenameAvailable(home, opts.reader as never)).toBeUndefined()

    // Reject wildcard listener (*:<port>) on macOS (must bind 127.0.0.1:<port> explicitly)
    helper.runLocal.mockImplementation(async () => `p${String(server.nextPid)}\nn*:${String(server.port)}\n`)
    expect(await wayInto('pi-web', {}, opts)).toBeUndefined()
    expect(await piRenameAvailable(home, opts.reader as never)).toBeUndefined()

    // Fail closed when lsof is missing / timed out / empty / permission denied
    for (const bad of [undefined, '', 'p' + String(server.nextPid) + '\n']) {
      helper.runLocal.mockImplementation(async () => bad)
      expect(await wayInto('pi-web', {}, opts)).toBeUndefined()
      expect(await piRenameAvailable(home, opts.reader as never)).toBeUndefined()
    }
  })

  it('advertises images: true on Pi Web routes and forwards base64 images on text+image and image-only prompts', async () => {
    const home = dir(), path = file(join(home, '.pi', 'agent', 'sessions', 'img.jsonl'), '{}\n'), posted: unknown[] = []
    helper.runLocal.mockImplementation(async () => `  TCP    127.0.0.1:30141    0.0.0.0:0    LISTENING    4242\r\n`)
    vi.stubGlobal('fetch', async (url: string, { body }: { body?: string }) => {
      const answer = (value: object, code = 200): Response => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } })
      if (body !== undefined) { posted.push(JSON.parse(body)); return answer({ success: true }) }
      return answer(url.endsWith('/agent/running') ? { runningSessionIds: [], awaitingInputSessionIds: [] } : { running: false })
    })
    const row = { id: `pi-web:${ID}`, harness: 'pi-web', state: 'idle' }
    const route = (await nativeRoutes('pi-web', [row], { home, skip: [], current: () => true, reader: { piServer: () => server, reportedPath: () => path, log: () => path } } as never)).get(row.id)
    expect(route?.images).toBe(true)
    const pic = { type: 'image', data: Buffer.from('pngbytes').toString('base64'), mimeType: 'image/png' }
    expect(await route!('看这张图', { begun, since, mode: 'steer', images: [pic] } as never)).toEqual({ delivered: 'steered' })
    expect(await route!('', { begun, since, mode: 'steer', images: [pic] } as never)).toEqual({ delivered: 'steered' })
    expect(posted).toEqual([
      { type: 'prompt', message: '看这张图', streamingBehavior: 'steer', images: [pic] },
      { type: 'prompt', message: '', streamingBehavior: 'steer', images: [pic] },
    ])
    // Reject malformed image items fail-closed instead of silently dropping them and sending a partial prompt.
    const beforeBad = posted.length
    expect(await route!('坏图不发', { begun, since, mode: 'steer', images: [pic, { type: 'image', data: 123, mimeType: 'image/png' }] } as never)).toEqual({ code: 'image-lost', untouched: true })
    expect(posted).toHaveLength(beforeBad)
  })
})

it('reads no file outside its folder, and of Codex only what is shown of a talk', () => {
  const root = dir(), beside = file(join(dir(), 'one.jsonl')); expect(regularFile(root, beside)).toBeUndefined(); expect(regularFile(dirname(beside), beside)?.isFile()).toBe(true)
  const read = chatReader('codex'), payload = { type: 'agent_message', message: 'go on' }
  expect(read({ type: 'response_item', payload })).toEqual({}); expect(read({ type: 'event_msg', payload })).toMatchObject({ role: 'assistant', text: 'go on' })
})
