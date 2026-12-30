// @vitest-environment node
/** Only the two speakers in the selected conversation belong on the owner's page. All files here are synthetic. */
import { appendFileSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, toNamespacedPath } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { mkdtempSync } from '../temp-dirs.ts'
import { eventsPageOf, plainLinesBack, type EventsPage } from '../../src/session-events-page.ts'
import { codexTurn, indexedReader } from '../../src/reported-chats.ts'
import { readMachineReport, REPORT_BODY_MAX_BYTES, type MachineReport } from '../../src/machine-reports.ts'
import { additionalSessions, SESSIONS_MAX } from '../../src/report-limits.ts'

const ID = '019b67d2-1071-70a6-b254-0123456789ab'
const AT = Date.parse('2026-01-05T08:00:00Z')
const time = (n: number) => new Date(AT + n).toISOString()
const reader = (kind: 'codex' | 'pi-web') => indexedReader(kind, (cwd, skip) => cwd.split(/[\\/]/).some(word => skip.includes(word)))
const home = () => mkdtempSync(join(tmpdir(), 'chat-report-'))
function file(path: string, data: unknown): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
  return path
}
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
const codexPath = (dir: string, id = ID) => join(dir, '.codex', 'sessions', '2026', '01', '05', `rollout-2026-01-05T08-00-00-${id}.jsonl`)
const piPath = (dir: string) => join(dir, '.pi', 'agent', 'sessions', '--demo--', `2026-01-05T08-00-00-000Z_${ID}.jsonl`)
const event = (n: number, payload: object) => ({ timestamp: time(n), type: 'event_msg', payload })
const item = (n: number, value: object) => event(n, { type: 'item_completed', thread_id: ID, item: value })
const meta = { timestamp: time(0), type: 'session_meta', payload: { id: ID, cwd: '/demo', source: 'vscode', thread_source: 'user', history_mode: 'paginated' } }
const piHeader = { type: 'session', id: ID, version: 3, timestamp: time(0), cwd: '/demo' }
const pi = (n: number, parentId: string | null, role: string, content: unknown, stopReason?: string) =>
  ({ type: 'message', id: String(n), parentId, timestamp: time(n), message: { role, content, timestamp: AT + n, stopReason } })
const options = { chars: 4000, limit: 10 }
const words = (page: EventsPage) => page.events.map(({ type, data }) => [type, ((data.message ?? data) as any).content[0].text])

it('a resumed Codex desktop thread is keyed by its thread id and serves only its current file', async () => {
  const dir = home(), source = reader('codex'), root = join(dir, '.codex')
  const part = '019b67d2-1071-70a6-b254-0123456789ff'
  file(join(root, 'session_index.jsonl'), lines({ id: ID, thread_name: 'Review' }))
  const old = file(codexPath(dir), lines(meta, event(1, { type: 'agent_message', message: 'old' })))
  const next = file(codexPath(dir, ID + '_' + part), lines(meta, event(2, { type: 'agent_message', message: 'resumed' })))
  const db = new DatabaseSync(join(root, 'state_5.sqlite'))
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, archived INTEGER, rollout_path TEXT)')
    db.prepare('INSERT INTO threads VALUES(?, 0, ?)').run(ID, old)
    expect(await source.sessions(dir)).toMatchObject([{ id: 'codex:' + ID, said: { text: 'old' } }])
    expect(source.log(dir, ID)).toBe(old); expect(source.folder(ID)).toBe('/demo'); expect(source.folder(part)).toBeUndefined()
    const current = db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?')
    current.run(toNamespacedPath(next), ID)
    // The previous file may be touched after the new one was selected.
    appendFileSync(old, lines(event(3, { type: 'agent_message', message: 'stale' })))
    expect(source.log(dir, ID)).toBeUndefined()
    expect(await source.sessions(dir)).toMatchObject([{ id: 'codex:' + ID, said: { text: 'resumed' } }])
    expect(source.log(dir, ID)).toBe(next)
    expect(source.log(dir, part)).toBeUndefined()
    expect(words(eventsPageOf.codex!(source.log(dir, ID)!, options))).toEqual([['assistant/message', 'resumed']])
    db.exec('UPDATE threads SET archived = 1')
    expect(source.log(dir, ID)).toBeUndefined()
    expect(await source.sessions(dir)).toEqual([])
    db.exec('UPDATE threads SET archived = 0')
    current.run(file(join(dir, 'outside.jsonl'), lines(meta)), ID)
    expect(await source.sessions(dir)).toEqual([])
    current.run(next, ID)
    file(next, lines({ ...meta, payload: { ...meta.payload, id: part } }))
    expect(await source.sessions(dir)).toEqual([])
  } finally { db.close() }
})

it('recognizes a standalone continuation without treating its suffix as a second Codex thread', async () => {
  const dir = home(), source = reader('codex'), part = '019b67d2-1071-70a6-b254-0123456789ff'
  file(join(dir, '.codex', 'thread-writer-locks', ID + '.lock'), '')
  file(join(dir, '.codex', 'thread-writer-locks', part + '.lock'), '')
  const log = file(codexPath(dir, ID + '_' + part), lines(meta, event(1, { type: 'agent_message', message: 'continued' })))
  expect(await source.sessions(dir)).toMatchObject([{ id: 'codex:' + ID, said: { text: 'continued' } }])
  expect(source.log(dir, ID)).toBe(log)
  file(log, lines({ ...meta, payload: { ...meta.payload, id: part } }))
  expect(await source.sessions(dir)).toEqual([])
  file(codexPath(dir, ID + '_bogus'), lines(meta))
  file(codexPath(dir, ID + '_' + part + '_' + ID), lines(meta))
  expect(await source.sessions(dir)).toEqual([])
  file(join(dir, '.codex', 'state_5.sqlite'), 'unreadable')
  file(log, lines(meta))
  await expect(source.sessions(dir)).rejects.toThrow()
})

it('Codex pages use completed public messages exactly once and never repeat raw model input, tools or reasoning', () => {
  const log = file(codexPath(home()), lines(meta, event(1, { type: 'task_started' }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'private context' }] } },
    item(2, { type: 'UserMessage', content: [{ type: 'text', text: '哪些颜色？' }, { type: 'image', url: 'private image' }] }),
    item(3, { type: 'Reasoning', content: [{ type: 'Text', text: 'private notes' }] }),
    item(4, { type: 'CommandExecution', output: 'private output' }),
    item(5, { type: 'AgentMessage', phase: 'commentary', content: [{ type: 'Text', text: '正在核对' }] }),
    item(6, { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: '蓝色\n绿色' }] }),
    event(7, { type: 'task_complete', last_agent_message: '蓝色\n绿色' })))
  const read = eventsPageOf.codex!, all = read(log, options)
  expect(words(all)).toEqual([['user/message', '哪些颜色？'], ['assistant/message', '正在核对'], ['assistant/message', '蓝色\n绿色']])
  expect(JSON.stringify(all)).not.toContain('private')
  const last = read(log, { ...options, limit: 1, chars: 2 })
  expect(words(last)).toEqual([['assistant/message', '蓝色']])
  expect(read(log, { ...options, before: last.next }).events).toEqual(all.events.slice(0, 2))
  expect(words(read(log, { ...options, limit: 1, before: last.next! + 1, skip: 2 }))).toEqual([['assistant/message', '\n绿色']])
})

it('the plain Codex event stream omits its duplicate response items and survives a partial trailing write', () => {
  const log = file(codexPath(home()), lines(meta, event(1, { type: 'user_message', message: 'first' }),
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'twice' }] } },
    event(2, { type: 'agent_message', message: 'second' }),
    event(3, { type: 'agent_message', phase: 'analysis', message: 'private' })) + '{"unfinished":')
  expect(words(eventsPageOf.codex!(log, options))).toEqual([['user/message', 'first'], ['assistant/message', 'second']])
})

it('reports a failed Codex completion as stopped, preserving the last public reply and withholding error details', async () => {
  const dir = home(), log = file(codexPath(dir), lines(meta, event(1, { type: 'agent_message', message: 'last reply' }),
    event(2, { type: 'turn_started' })))
  file(join(dir, '.codex', 'thread-writer-locks', ID + '.lock'), '')
  const source = reader('codex')
  expect(await source.sessions(dir)).toMatchObject([{ state: 'working', since: AT + 2 }])
  const error = { message: 'private upstream response', codex_error_info: 'usage_limit_exceeded' }
  appendFileSync(log, lines(event(3, { type: 'error', ...error })))
  expect(await source.sessions(dir)).toMatchObject([{ state: 'stopped', why: 'limit' }])
  appendFileSync(log, lines(event(4, { type: 'task_complete', error })))
  const rows = await source.sessions(dir)
  expect(rows).toMatchObject([{ state: 'stopped', why: 'limit', said: { text: 'last reply', at: AT + 1 } }])
  expect(JSON.stringify(rows)).not.toContain('private')
  appendFileSync(log, lines(event(5, { type: 'turn_complete', error: { message: 'private failure' } })))
  expect(await source.sessions(dir)).toMatchObject([{ state: 'stopped', why: 'error' }])
  appendFileSync(log, lines(event(6, { type: 'turn_complete', error: null })))
  expect(await source.sessions(dir)).toMatchObject([{ state: 'idle' }])
  expect(words(eventsPageOf.codex!(log, options))).toEqual([['assistant/message', 'last reply']])
})

it('a limited preview skips a large attachment crossing its byte boundary without changing page offsets', () => {
  const prefix = lines(meta, { type: 'response_item', image: 'x'.repeat(5 * 1024 * 1024) })
  const last = lines(event(1, { type: 'agent_message', message: '检查完成' }))
  const log = file(codexPath(home()), prefix + last)
  expect([...plainLinesBack(log, undefined, Buffer.byteLength(last))]).toEqual([{ at: Buffer.byteLength(prefix), text: last.trim() }])
  expect([...plainLinesBack(log, undefined, 12)]).toEqual([])
  expect(words(eventsPageOf.codex!(log, options))).toEqual([['assistant/message', '检查完成']])
})

it('limits the list and reply by source, keeps open threads, and rejects a log that acquired a hard link', async () => {
  const dir = home(), text = '🌱'.repeat(2001), ids = Array.from({ length: 34 }, (_, i) => ID.slice(0, -2) + String(i).padStart(2, '0'))
  file(join(dir, '.codex', 'session_index.jsonl'), lines(...ids.map(id => ({ id, thread_name: 'demo' }))))
  for (const id of ids) file(codexPath(dir, id), lines({ ...meta, payload: { ...meta.payload, id } },
    event(1, { type: 'agent_message', message: text })))
  const open = ids[0]!
  file(join(dir, '.codex', 'thread-writer-locks', open + '.lock'), '')
  const source = reader('codex'), rows = await source.sessions(dir)
  expect(rows).toHaveLength(32)
  expect(rows[0]).toMatchObject({ id: 'codex:' + open, said: { text: '🌱'.repeat(2000) } })
  expect(source.log(dir, open)).toBe(codexPath(dir, open))
  linkSync(codexPath(dir, open), join(dir, 'alias'))
  expect(source.log(dir, open)).toBeUndefined()
  expect(await source.sessions(dir, [], open)).toEqual([])
})

it('the end of a Codex log tells the turn it is in, and whether a command runs in it', () => {
  const path = join(home(), 'log.jsonl'), of = (...rows: object[]): unknown => { writeFileSync(path, lines(meta, ...rows)); return codexTurn(path) }
  const starts = (turn_id = 'a'): object => event(1, { type: 'task_started', turn_id }), raw = (payload: object): object => ({ timestamp: time(2), type: 'response_item', payload })
  const runs = raw({ type: 'custom_tool_call', call_id: 'c', name: 'exec', input: 'const r = await tools.exec_command({ cmd: "x" })' }), done = raw({ type: 'custom_tool_call_output', call_id: 'c', output: 'aborted' }), late = event(9, { type: 'item_completed', turn_id: 'a', item: {} })
  expect([of(), of(starts()), of(starts(), runs), of(starts(), runs, done), of(starts(), late)]).toEqual([undefined, { id: 'a', runs: false }, { id: 'a', runs: true }, { id: 'a', runs: false }, { id: 'a', runs: false }])
  // What a turn began beside the talk is written down after its end, and is no sign that it goes on.
  for (const type of ['task_complete', 'turn_complete', 'turn_aborted', 'task_aborted']) { const ends = event(3, { type, turn_id: 'a' }); expect([of(starts(), runs, ends), of(starts(), runs, ends, late), of(starts(), ends, starts('b'))], type).toEqual([undefined, undefined, { id: 'b', runs: false }]) }
  for (const [call, is] of [[{ type: 'function_call', name: 'shell', arguments: '{}' }, true], [{ type: 'custom_tool_call', name: 'exec', input: 'await tools.apply_patch("x")' }, false], [{ type: 'function_call', name: 'view_image', arguments: '{}' }, false]] as const) expect(of(starts(), raw({ ...call, call_id: 'd' })), call.name).toEqual({ id: 'a', runs: is })
  // It began further back than is read here: the rows of its requests to the model tell it, and not what an earlier turn began.
  const long = event(4, { type: 'item_completed', item: { text: 'x'.repeat(5 * 1024 * 1024) } }), request = { timestamp: time(5), type: 'token_usage_record', payload: { turn_id: 'b' } }
  expect([of(starts('b'), long, request), of(starts('b'), long, request, late), of(starts('b'), long, late)]).toEqual([{ id: 'b', runs: false }, { id: 'b', runs: false }, undefined])
})

it('Pi Web follows the current branch across pages, through non-message entries, includes steps by default, and strips them with said=true', () => {
  const log = file(piPath(home()), lines(piHeader, pi(1, null, 'user', '保留'),
    pi(2, '1', 'assistant', 'abandoned branch'), pi(3, '1', 'user', [{ type: 'text', text: '重试' }]),
    { type: 'message', id: '4', parentId: '3', timestamp: time(4), message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'tool output' }], timestamp: AT + 4 } },
    { type: 'model_change', id: '5', parentId: '4' },
    pi(6, '5', 'assistant', [{ type: 'thinking', thinking: 'plan next' }, { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } }, { type: 'text', text: '收到' }], 'stop')))
  const read = eventsPageOf['pi-web']!, all = read(log, options)
  expect(all.events.map(e => e.type)).toEqual(['user/message', 'user/message', 'tool/result', 'assistant/message'])
  expect(JSON.stringify(all)).not.toContain('abandoned branch')
  const saidAll = read(log, { ...options, said: true })
  expect(words(saidAll)).toEqual([['user/message', '保留'], ['user/message', '重试'], ['assistant/message', '收到']])
  expect(JSON.stringify(saidAll)).not.toContain('plan next')
  expect(JSON.stringify(saidAll)).not.toContain('tool output')
  const last = read(log, { ...options, limit: 2, said: true })
  expect(read(log, { ...options, before: last.next }).events).toEqual(all.events.slice(0, 1))
  appendFileSync(log, lines(pi(7, '1', 'assistant', '新分支', 'stop'),
    { type: 'message', message: { role: 'assistant', content: 'no branch id' } }))
  expect(words(read(log, options))).toEqual([['user/message', '保留'], ['assistant/message', '新分支']])
  expect(JSON.stringify(read(log, options))).not.toContain('no branch id')
})

function indexPi(dir: string, path: string): void {
  const info = { path, name: 'Side project', id: ID, firstMessage: 'private title fallback' }
  file(join(dir, '.pi', 'agent', 'pi-web-session-index.json'), { version: 1, entries: { [path]: { info } } })
}

it('only enabled readers report and each log must still belong to the reported conversation at read time', async () => {
  const dir = home(), log = file(codexPath(dir), lines(meta,
    item(1, { type: 'AgentMessage', content: [{ type: 'Text', text: 'ready' }], phase: 'final_answer' }),
    event(2, { type: 'task_started' }), item(3, { type: 'Reasoning', text: 'private' })))
  file(join(dir, '.codex', 'thread-writer-locks', ID + '.lock'), '')
  file(join(dir, '.codex', 'session_index.jsonl'), lines({ id: ID, thread_name: 'old' }, { id: ID, thread_name: 'Code review' }))
  const source = reader('codex')
  expect(source.log(dir, ID)).toBeUndefined()
  const rows = await source.sessions(dir)
  expect(rows).toEqual([expect.objectContaining({ id: 'codex:' + ID, name: 'Code review', harness: 'codex', state: 'working', since: AT + 2, said: { text: 'ready', at: AT + 1 } })])
  expect(JSON.stringify(rows)).not.toContain(dir)
  expect(source.log(dir, ID)).toBe(log)
  expect(source.log(dir, '../' + ID)).toBeUndefined()
  appendFileSync(log, lines(event(4, { type: 'turn_aborted' })))
  expect(await source.sessions(dir, [], ID)).toMatchObject([{ state: 'stopped', why: 'interrupted' }])
  file(log, lines({ ...meta, payload: { ...meta.payload, id: 'another' } }))
  expect(source.log(dir, ID)).toBeUndefined()
  expect(await source.sessions(dir)).toEqual([])
  file(log, lines({ ...meta, payload: { ...meta.payload, thread_source: 'subagent' } }))
  expect(await source.sessions(dir)).toEqual([])
})

it('a second local Pi Web file with the same id invalidates the old route and neither is offered', async () => {
  const dir = home(), source = reader('pi-web')
  const first = file(piPath(dir), lines(piHeader)), second = file(piPath(dir).replace('--demo--', '--other--'), lines(piHeader))
  indexPi(dir, first)
  expect(source.reportedPath(dir, ID)).toBeUndefined()
  expect(await source.sessions(dir)).toHaveLength(1)
  expect(source.reportedPath(dir, ID)).toBe(first)
  expect(source.reportedPath(join(dir, 'other'), ID)).toBeUndefined()
  const entries = Object.fromEntries([first, second].map(path => [path, { info: { path, id: ID } }]))
  file(join(dir, '.pi', 'agent', 'pi-web-session-index.json'), { version: 1, entries })
  expect(source.log(dir, ID)).toBeUndefined()
  expect(await source.sessions(dir)).toEqual([])
  expect(source.reportedPath(dir, ID)).toBeUndefined()
})

it('Pi Web ignores foreign, linked, missing and archived paths, and rechecks access after a report', async () => {
  const dir = home(), inside = piPath(dir), data = lines(piHeader, pi(1, null, 'assistant', 'ready', 'stop'))
  const outside = file(join(dir, 'elsewhere', 'private.jsonl'), data)
  const source = reader('pi-web')
  indexPi(dir, outside)
  expect(await source.sessions(dir)).toEqual([])
  indexPi(dir, inside)
  expect(await source.sessions(dir)).toEqual([])
  file(inside, data)
  expect(await source.sessions(dir)).toMatchObject([{ id: 'pi-web:' + ID, name: 'Side project', harness: 'pi-web', state: 'idle', said: { text: 'ready', at: AT + 1 } }]); expect(source.asks(ID)).toBeUndefined(); expect(source.folder(ID)).toBe('/demo')
  expect(source.log(dir, ID)).toBe(inside)
  const state = join(dir, '.pi', 'agent', 'pi-web-session-state.json')
  file(state, { sessions: { [ID]: { archivedAt: AT + 2 } } })
  expect(source.log(dir, ID)).toBeUndefined()
  expect(await source.sessions(dir)).toEqual([])
  file(state, { sessions: {} })
  expect(await source.sessions(dir)).toHaveLength(1)
  renameSync(dirname(inside), join(dir, 'moved'))
  symlinkSync(join(dir, 'moved'), dirname(inside), 'junction')
  expect(source.log(dir, ID)).toBeUndefined()
  expect(await source.sessions(dir)).toEqual([])
})

it('uses Pi Web’s local running and waiting ids without sending a session id or following a redirect', async () => {
  const dir = home(), path = file(piPath(dir), lines(piHeader, pi(1, null, 'user', 'check'), pi(2, '1', 'assistant', 'done', 'stop')))
  indexPi(dir, path)
  const source = reader('pi-web')
  const calls: unknown[] = []
  let mode = 'working'
  const api = createServer((req, res) => {
    calls.push([req.method, req.url, req.headers.authorization, req.headers.cookie])
    if (mode === 'redirect') { res.writeHead(302, { Location: '/elsewhere' }); res.end(); return }
    if (mode === 'archive') file(join(dir, '.pi', 'agent', 'pi-web-session-state.json'), { sessions: { [ID]: { archivedAt: AT + 3 } } })
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ runningSessionIds: [ID], awaitingInputSessionIds: mode === 'waiting' ? [ID] : [] }))
  }).listen(0, '127.0.0.1')
  try {
    await once(api, 'listening')
    const address = api.address()
    if (!address || typeof address === 'string') throw Error('no test port')
    file(join(dir, '.pi', 'agent', 'pi-web-run', `${process.pid}.json`),
      { pid: process.pid, port: address.port, url: 'https://invalid.example', hostname: 'invalid.example', token: 'private' })
    const [working] = await source.sessions(dir)
    expect(working).toMatchObject({ state: 'working', said: { text: 'done' } })
    expect(working?.since).toBeUndefined() // the completed turn's start is not the new one
    mode = 'waiting'
    expect(await source.sessions(dir, [], ID)).toMatchObject([{ state: 'stopped', why: 'dialog' }])
    mode = 'redirect'
    expect(await source.sessions(dir, [], ID)).toMatchObject([{ state: 'idle' }])
    mode = 'archive'
    expect(await source.sessions(dir)).toEqual([])
    expect(source.log(dir, ID)).toBeUndefined()
    expect(calls).toEqual(Array(4).fill(['GET', '/api/agent/running', undefined, undefined]))
  } finally {
    api.closeAllConnections()
    await new Promise<void>(done => api.close(() => done()))
  }
})

it('both indexed sources respect folder exclusions on each report and recheck them before serving a page', async () => {
  const dir = home(), codex = reader('codex'), piWeb = reader('pi-web')
  file(join(dir, '.codex', 'session_index.jsonl'), lines({ id: ID, thread_name: 'Inventory' }))
  indexPi(dir, piPath(dir))
  for (const [source, path, header] of [[codex, codexPath(dir), meta], [piWeb, piPath(dir), piHeader]] as const) {
    file(path, lines(header))
    expect(await source.sessions(dir, ['trial'])).toHaveLength(1)
    const moved = (cwd: string) => 'payload' in header ? { ...header, payload: { ...header.payload, cwd } } : { ...header, cwd }
    for (const cwd of ['/work/trial/x', 'D:\\work\\trial\\x', '']) {
      file(path, lines(moved(cwd)))
      expect(source.log(dir, ID)).toBeUndefined()
      expect(await source.sessions(dir, ['trial'])).toEqual([])
    }
    file(path, lines(moved('/work/trial-balances')))
    expect(await source.sessions(dir, ['trial'])).toHaveLength(1)
  }
})

it('a report cannot grant a read-only source typing, opening or held session controls', () => {
  const sessions = ['claude-code', 'antigravity', 'codex', 'pi-web'].map(harness => ({
    harness, id: harness + ':' + ID, name: 'Inbox', state: 'idle', say: true, mute: 'off',
  }))
  const input = { machine: { id: '001122334455', name: 'laptop' }, home: 'abcdefabcdef', opens: sessions.map(r => r.harness), folders: ['/work'] }
  const closed = sessions.map(({ id, name }) => ({ id, name, folder: '/work', at: AT }))
  const result = readMachineReport({ ...input, closed, sessions: [
    ...sessions, ...sessions.slice(2).map(r => ({ ...r, id: r.id + '-held', folder: '/work', asksFirst: true })),
  ] })
  if (typeof result === 'string') throw Error(result)
  expect(result.report.opens).toEqual(['claude-code', 'antigravity'])
  expect(result.report.closed).toEqual(closed.slice(0, 2))
  expect(result.report.sessions.map(r => r.say)).toEqual([true, true, undefined, undefined])
  for (const chat of result.report.sessions.slice(2)) expect(chat).not.toHaveProperty('mute')
  expect(result.left).toEqual([{ at: 4, field: 'held' }, { at: 5, field: 'held' }])
  const noOpen = readMachineReport({ ...input, sessions: [], opens: ['codex', 'pi-web'] })
  expect(noOpen).toMatchObject({ report: { sessions: [] } })
  expect(noOpen).not.toHaveProperty('report.opens')
})

it('keeps the existing windows and controls first, sharing the remaining rows between read-only sources', () => {
  const make = (harness: string, i: number) => ({ harness, name: '会话', id: harness + ':' + i, state: 'idle' })
  const base: MachineReport = {
    machine: { id: '112233445566', name: 'desk' }, home: 'aabbccddeeff',
    sessions: Array.from({ length: SESSIONS_MAX - 3 }, (_, i) => ({ ...make(i % 2 ? 'claude-code' : 'antigravity', i), say: true })),
    opens: ['claude-code', 'antigravity'], folders: ['/work'],
  }
  const sources = ['codex', 'pi-web'].map(name => [make(name, 1), make(name, 2)])
  const extra = additionalSessions(base, sources)
  expect(extra.map(row => row.id)).toEqual(['codex:1', 'pi-web:1', 'codex:2'])
  expect(base.sessions).toHaveLength(SESSIONS_MAX - 3)
  const full = { ...base, sessions: [...base.sessions, ...extra] }
  expect(additionalSessions(full, sources)).toEqual([])
  expect(readMachineReport(full)).toMatchObject({ report: full, left: [] })
})

it('counts escaped JSON, UTF-8 bytes, open folders and commas before compression so added chats cannot sink a report', () => {
  const name = '同步'
  const row = (harness: string, i: number, text: string) => ({ harness, id: harness + ':' + i, name, state: 'idle', said: { at: AT, text } })
  const windows = Array.from({ length: 160 }, (_, i) => row(i % 2 ? 'claude-code' : 'antigravity', i, '\u0001'.repeat(1900)))
  const base: MachineReport = { machine: { id: '112233445566', name }, home: 'aabbccddeeff', sessions: windows, folders: ['/工作目录'] }
  const sources = ['codex', 'pi-web'].map(h => Array.from({ length: 32 }, (_, i) => row(h, i, '🍎'.repeat(2000))))
  const size = (extra: MachineReport['sessions']) => Buffer.byteLength(JSON.stringify({ ...base, sessions: [...windows, ...extra] }))
  expect(size(sources.flat())).toBeGreaterThan(REPORT_BODY_MAX_BYTES)
  const extra = additionalSessions(base, sources)
  expect(extra.length).toBeGreaterThan(1)
  expect(extra.length).toBeLessThan(SESSIONS_MAX - windows.length)
  expect(size(extra)).toBeLessThanOrEqual(REPORT_BODY_MAX_BYTES)
  expect(size([...extra, row('pi-web', 99, '🍎'.repeat(2000))])).toBeGreaterThan(REPORT_BODY_MAX_BYTES)
  expect(readMachineReport({ ...base, sessions: [...windows, ...extra] })).toMatchObject({ left: [] })
})
