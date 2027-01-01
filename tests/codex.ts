/**
 * A made-up Codex with one session. Its record has the rows the real one writes (0.180.0), in either form of its history: `paginated`, or `legacy` as sessions of
 * older versions keep it. Its program takes words into the line of a session: `codex.exe queue --thread … --message=… --resume`. Nothing takes them out of there
 * but `takes()`, and the server its windows share once it is told to begin with them. `codex.exe app-server proxy` leads to that one, when there is one (`shares`).
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const THREAD = '019b67d2-1071-70a6-b254-0123456789ab'
export const TWO = [{ title: 'Which harbour first?', options: ['The north one', 'The south one'] }, { title: 'Which day suits?', options: ['Monday', 'Friday'] }]
/** The words in which its window hands over an answer. */
export const reply = (...answers: ReadonlyArray<readonly [item: string, question: string, answer: string]>): string =>
  `<send_user_message_question_reply>\n${JSON.stringify(answers.map(([questionItemId, question, answer]) => ({ answer, question, questionItemId })))}\n</send_user_message_question_reply>`
export const place = (call: string, n: number): string => `["request_user_input_async","${call}",${String(n)}]`

/**
 * That server, for one connection: its greeting, frames in either direction, and the few requests of ours. It knows the session, the turn it is in by its record, and
 * the words in its line, which it takes up a moment after it said so, and not when the connection is gone by then. What stands in the file `shared` can make it say nothing (`silent`), let nobody in (`refuses`), take words out of the line and be gone before it says so (`loses`), or talk in small pieces, ask something itself and
 * answer only once its sign of life was answered (`pieces`).
 */
const SERVER = `
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
const [root, record, thread] = process.argv.slice(2), manner = existsSync(join(root, 'shared')) ? readFileSync(join(root, 'shared'), 'utf8') : process.exit(1)
const row = (type, payload) => appendFileSync(record, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\\n'), line = join(root, 'line'), waits = () => readdirSync(line).filter(name => !name.endsWith('.new')).sort()
const user = text => row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text, text_elements: [] }] } })
const turn = () => { let open; for (const { payload: { type, turn_id: id } } of readFileSync(record, 'utf8').trim().split('\\n').map(JSON.parse)) if (type === 'task_started') open = id; else if (type === 'task_complete' || type === 'turn_aborted') open = undefined; return open }
const send = (data, op = 1, last = 128) => { const long = data.length > 125, head = long ? Buffer.alloc(4) : Buffer.alloc(2); head[0] = last | op; head[1] = long ? 126 : data.length; if (long) head.writeUInt16BE(data.length, 2); for (const piece of manner === 'pieces' ? [head.subarray(0, 1), head.subarray(1), data.subarray(0, 3), data.subarray(3)] : [Buffer.concat([head, data])]) process.stdout.write(piece) }
const does = {
  initialize: () => { if (manner === 'refuses') throw new Error('not you'); return { userAgent: 'made up' } },
  'thread/loaded/list': () => ({ data: [thread], nextCursor: null }),
  'turn/steer': ({ expectedTurnId, input }) => { if (turn() !== expectedTurnId) throw new Error('expected active turn id'); user(input[0].text); return { turnId: expectedTurnId } },
  'turn/interrupt': ({ turnId }) => { if (turn() !== turnId) throw new Error('no active turn to interrupt'); row('event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' }); return {} },
  'thread/queue/list': ({ cursor, limit }) => { const all = waits(), from = Number(cursor ?? 0), to = from + limit; return { data: all.slice(from, to).map(id => ({ id })), nextCursor: to < all.length ? String(to) : null } },
  'thread/queue/delete': ({ queuedSubmissionId: id }) => { const waited = waits().includes(id); if (waited) rmSync(join(line, id)); if (manner === 'loses') process.exit(0); return { deleted: waited } },
  'thread/queue/start': () => { const [first] = waits(); if (first === undefined) throw new Error('queue is empty'); if (turn() !== undefined) throw new Error('thread already has an active or pending turn'); setTimeout(() => { row('event_msg', { type: 'task_started', turn_id: 't' + String(Date.now()) }); user(readFileSync(join(line, first), 'utf8')); rmSync(join(line, first)) }, 300); return { turn: { id: 't' } } },
}
const told = text => {
  const { id, method, params } = JSON.parse(text)
  if (method === 'initialized') ready = true
  if (id === undefined || (manner === 'silent' && method !== 'initialize')) return
  if (!ready && method !== 'initialize') { send(Buffer.from(JSON.stringify({ id, error: { code: -32600, message: 'not initialized' } }))); return }
  if (params.threadId !== undefined && params.threadId !== thread) { send(Buffer.from(JSON.stringify({ id, error: { code: -32600, message: 'thread not found' } }))); return }
  const answer = () => { try { send(Buffer.from(JSON.stringify({ id, result: does[method](params) }))) } catch (error) { send(Buffer.from(JSON.stringify({ id, error: { code: -32600, message: error.message } }))) } }
  if (manner !== 'pieces') { answer(); return }
  const asks = Buffer.from(JSON.stringify({ id, method: 'item/tool/requestUserInput', params: { more: 'x'.repeat(300) } }))
  owed = answer; send(asks.subarray(0, 90), 1, 0); send(Buffer.from('you there'), 9); send(asks.subarray(90), 0)
}
let rest = Buffer.alloc(0), up = false, ready = false, owed
process.stdin.on('data', piece => {
  rest = Buffer.concat([rest, piece])
  if (!up) { const end = rest.indexOf('\\r\\n\\r\\n'); if (end < 0) return; up = true; rest = rest.subarray(end + 4); process.stdout.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\n\\r\\n') }
  while (rest.length >= 2) {
    const short = rest[1] & 127, from = short === 127 ? 10 : short === 126 ? 4 : 2; if (rest.length < from + 4) return
    const length = short === 127 ? Number(rest.readBigUInt64BE(2)) : short === 126 ? rest.readUInt16BE(2) : short; if (rest.length < from + 4 + length) return
    const mask = rest.subarray(from, from + 4), data = Buffer.from(rest.subarray(from + 4, from + 4 + length)); for (let n = 0; n < length; n++) data[n] ^= mask[n % 4]
    const op = rest[0] & 15; rest = rest.subarray(from + 4 + length)
    if (op === 8) process.exit(0); if (op === 1) told(data.toString('utf8')); if (op === 10 && data.toString('utf8') === 'you there') owed()
  }
})`

export function codexAt(home: string, { legacy = false, cwd = '/demo', name = 'codex.exe' } = {}) {
  const root = join(home, '.codex'), folder = join(root, 'sessions', '2026', '01', '05'), path = join(folder, `rollout-2026-01-05T08-00-00-${THREAD}.jsonl`), line = join(root, 'line')
  let writes = path
  let at = Date.parse('2026-01-05T08:00:00Z')
  const row = (type: string, payload: object): string => `${JSON.stringify({ timestamp: new Date(at += 1000).toISOString(), type, payload })}\n`
  const event = (payload: object, type = 'event_msg'): number => { appendFileSync(writes, row(type, payload)); return at }
  const item = (value: object): number => event({ type: 'item_completed', thread_id: THREAD, item: value })
  const user = (text: string): number => legacy ? event({ type: 'user_message', message: text, images: [], text_elements: [] }) : item({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text, text_elements: [] }] })
  const agent = (id: string, text: string, more: object): number => legacy ? event({ type: 'agent_message', message: text, memory_citation: null, ...more }) : item({ type: 'AgentMessage', id, content: [{ type: 'Text', text }], ...more })
  /** The two rows of a call by which it asks: the call, and what its model got back. */
  const calls = (call: string, given: object): number => event({ type: 'function_call', id: 'fc', name: 'request_user_input_async', arguments: JSON.stringify(given), call_id: call }, 'response_item')
  const answers = (call: string, output: string): number => event({ type: 'function_call_output', id: 'fco', call_id: call, output }, 'response_item')
  mkdirSync(folder, { recursive: true }); mkdirSync(line)
  writeFileSync(join(root, 'session_index.jsonl'), `${JSON.stringify({ id: THREAD, thread_name: 'Harbours' })}\n`)
  writeFileSync(path, row('session_meta', { id: THREAD, cwd, source: 'vscode', thread_source: 'user', history_mode: legacy ? 'legacy' : 'paginated' }))
  // Its program: the words come as one argument, and a receipt goes back.
  const program = join(home, name), server = join(home, 'codex-server.mjs')
  writeFileSync(server, SERVER)
  writeFileSync(program, `#!/bin/sh
if [ "$1" = login ]; then exit 0; fi
if [ "$1" = app-server ]; then exec "${process.execPath}" "${server}" "$CODEX_HOME" "${path}" ${THREAD}; fi
if [ "$2" = --help ]; then echo 'Usage: codex queue --thread <THREAD> --message <TEXT> [--resume]'; exit; fi
id=$(printf '00000000-0000-4000-8000-%012d' $$)
printf %s "\${4#--message=}" > "$CODEX_HOME/line/$id.new" && mv "$CODEX_HOME/line/$id.new" "$CODEX_HOME/line/$id"
echo "Queued message $id for thread $3."
`)
  chmodSync(program, 0o755)
  return {
    path, program, row, user,
    starts: () => event({ type: 'task_started', turn_id: 't' }),
    ends: () => event({ type: 'task_complete', turn_id: 't' }),
    /** A command runs in its turn. */
    runs: (call: string) => event({ type: 'custom_tool_call', id: 'ctc', status: 'completed', call_id: call, name: 'exec', input: 'const r = await tools.exec_command({ cmd: "sleep 60" }); text(r)' }, 'response_item'),
    /** Somebody takes out what waits in its line, in Codex itself. */
    drops: (): void => { for (const name of readdirSync(line)) rmSync(join(line, name)) },
    /** Whether its windows share a server that has the session open, and how that one behaves. */
    shares: (manner: '' | 'silent' | 'refuses' | 'loses' | 'pieces' | false = ''): void => { if (manner === false) rmSync(join(root, 'shared'), { force: true }); else writeFileSync(join(root, 'shared'), manner) },
    says: (text: string) => agent('m', text, { phase: 'commentary' }),
    calls, answers,
    /** From here on its record is another file. */
    goes: (to: string): void => { writes = to },
    /** It asks, and works on. */
    asks: (call: string, questions: ReadonlyArray<{ readonly title: string; readonly options?: readonly string[] | null }> = TWO): number => {
      const asked = calls(call, { questions })
      agent(call, questions.map(({ title, options }) => [title, ...(options ?? []).map(option => `- ${option}`)].join('\n')).join('\n\n'), { phase: 'final_answer', delivery: 'async', questions })
      answers(call, '{"accepted":true}')
      return asked
    },
    /** What waits in its line, without taking it. */
    waits: (): string[] => readdirSync(line).filter(name => !name.endsWith('.new')).map(name => readFileSync(join(line, name), 'utf8')),
    /** A session at rest takes up its line, one after the other. */
    takes: (): void => { for (const name of existsSync(line) ? readdirSync(line).filter(one => !one.endsWith('.new')) : []) { user(readFileSync(join(line, name), 'utf8')); rmSync(join(line, name)) } },
  }
}
