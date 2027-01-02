/**
 * A made-up Codex with one session. Its record has the rows the real one writes (0.180.0), in either form of its history: `paginated`, or `legacy` as sessions of
 * older versions keep it. Its program takes words into the line of a session: `codex.exe queue --thread … --message=… --resume`. Nothing takes them out of there
 * but `takes()`, and the server its windows share once it is told to begin with them. `codex.exe app-server proxy` leads to that one, when there is one (`shares`).
 * `codex.exe app-server` alone is one for a single question (`alone`). Who puts words into the line there gives them a number of their own, and the record has them under it. After a tool it runs the hooks that were `trusted`, as the real one does.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const THREAD = '019b67d2-1071-70a6-b254-0123456789ab'
export const TWO = [{ title: 'Which harbour first?', options: ['The north one', 'The south one'] }, { title: 'Which day suits?', options: ['Monday', 'Friday'] }]
/** The words in which its window hands over an answer. */
export const reply = (...answers: ReadonlyArray<readonly [item: string, question: string, answer: string]>): string =>
  `<send_user_message_question_reply>\n${JSON.stringify(answers.map(([questionItemId, question, answer]) => ({ answer, question, questionItemId })))}\n</send_user_message_question_reply>`
export const place = (call: string, n: number): string => `["request_user_input_async","${call}",${String(n)}]`

/** Its hooks after a tool, as `hooks/list` tells them: what stands in hooks.json, and how its user has each, which stands in config.toml. That server has this function as well: it uses no name from outside. */
function hooksOf(read: (name: string) => any): Array<{ command: string; enabled: boolean; trustStatus: string }> {
  const its = read('config.toml')
  return (read('hooks.json').hooks?.PostToolUse ?? []).flatMap((group: any, at: number) => group.hooks.map((hook: any, n: number) => ({ key: `hooks.json:post_tool_use:${at}:${n}`, eventName: 'postToolUse', handlerType: hook.type, command: hook.command, source: 'user', enabled: its[hook.command] !== 'off', trustStatus: its[hook.command] === 'off' ? 'trusted' : its[hook.command] ?? 'untrusted' })))
}

/**
 * That server, for one connection: its greeting, frames in either direction, and the few requests of ours. It knows the session, the turn it is in by its record, and
 * the words in its line, which it takes up a moment after it said so, and not when the connection is gone by then. What stands in the file `shared` can make it say nothing (`silent`), let nobody in (`refuses`), take words out of the line and be gone before it says so (`loses`), or talk in small pieces, ask something itself and
 * answer only once its sign of life was answered (`pieces`).
 */
const SERVER = `
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [root, record, thread, way] = process.argv.slice(2), alone = way !== 'proxy', sign = join(root, alone ? 'alone' : 'shared'), manner = existsSync(sign) ? readFileSync(sign, 'utf8') : process.exit(1)
const row = (type, payload) => appendFileSync(record, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\\n'), line = join(root, 'line'), keyed = id => { try { return readFileSync(join(root, 'keys', id), 'utf8') } catch { return 'of-' + id } }, waits = () => readdirSync(line).filter(name => !name.endsWith('.new')).sort()
const user = (text, key) => row('event_msg', { type: 'item_completed', thread_id: thread, turn_id: 't', item: { type: 'UserMessage', id: 'u', client_id: key, content: [{ type: 'text', text, text_elements: [] }] } })
const turn = () => { let open; for (const { payload: { type, turn_id: id } } of readFileSync(record, 'utf8').trim().split('\\n').map(JSON.parse)) if (type === 'task_started') open = id; else if (type === 'task_complete' || type === 'turn_aborted') open = undefined; return open }
const send = (data, op = 1, last = 128) => { if (alone) { process.stdout.write(data + '\\n'); return } const long = data.length > 125, head = long ? Buffer.alloc(4) : Buffer.alloc(2); head[0] = last | op; head[1] = long ? 126 : data.length; if (long) head.writeUInt16BE(data.length, 2); for (const piece of manner === 'pieces' ? [head.subarray(0, 1), head.subarray(1), data.subarray(0, 3), data.subarray(3)] : [Buffer.concat([head, data])]) process.stdout.write(piece) }
const does = {
  initialize: () => { if (manner === 'refuses') throw new Error('not you'); return { userAgent: 'made up' } },
  'thread/loaded/list': () => ({ data: [thread], nextCursor: null }),
  'turn/steer': ({ expectedTurnId, input }) => { if (turn() !== expectedTurnId) throw new Error('expected active turn id'); user(input[0].text); return { turnId: expectedTurnId } },
  'turn/interrupt': ({ turnId }) => { if (turn() !== turnId) throw new Error('no active turn to interrupt'); row('event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' }); return {} },
  'thread/queue/list': ({ cursor, limit }) => { const all = waits(), from = Number(cursor ?? 0), to = from + limit; return { data: all.slice(from, to).map(id => ({ id, clientUserMessageId: keyed(id), input: [{ type: 'text', text: readFileSync(join(line, id), 'utf8'), text_elements: [] }] })), nextCursor: to < all.length ? String(to) : null } },
  // What stands in the file \`adds\`: it takes the words and is gone before it says so (\`lost\`), or before it takes them (\`never\`), or it says no (\`no\`).
  'thread/queue/add': ({ input, clientUserMessageId: key }) => {
    const how = existsSync(join(root, 'adds')) ? readFileSync(join(root, 'adds'), 'utf8') : '', id = '00000000-0000-4000-9000-' + String(Date.now() % 1e10).padStart(10, '0') + String(process.pid % 100).padStart(2, '0')
    appendFileSync(join(root, 'asked'), JSON.stringify(input[0].text) + '\\n'); if (how === 'no') throw new Error('not in this thread'); if (how === 'never') process.exit(0)
    mkdirSync(join(root, 'keys'), { recursive: true }); writeFileSync(join(root, 'keys', id), key); writeFileSync(join(line, id), input[0].text); if (how === 'lost') process.exit(0)
    return { queuedSubmission: { id, clientUserMessageId: key, input } }
  },
  'thread/queue/delete': ({ queuedSubmissionId: id }) => { const waited = waits().includes(id); if (waited) rmSync(join(line, id)); if (manner === 'loses') process.exit(0); return { deleted: waited } },
  'hooks/list': ({ cwds: [cwd] }) => ({ data: [{ cwd, warnings: [], errors: [], hooks: hooksOf(name => { try { return JSON.parse(readFileSync(join(root, name), 'utf8')) } catch { return {} } }) }] }),
  'thread/resume': () => { writeFileSync(join(root, 'opened'), ''); return {} },
  'thread/queue/start': () => { if (manner === 'closed' && !existsSync(join(root, 'opened'))) throw new Error('resume the thread before starting a queued message'); const [first] = waits(); if (first === undefined) throw new Error('queue is empty'); if (turn() !== undefined) throw new Error('thread already has an active or pending turn'); setTimeout(() => { row('event_msg', { type: 'task_started', turn_id: 't' + String(Date.now()) }); user(readFileSync(join(line, first), 'utf8'), keyed(first)); rmSync(join(line, first)) }, 300); return { turn: { id: 't' } } },
}
const hooksOf = ${String(hooksOf)}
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
process.stdin.on('end', () => { process.exit(0) }).on('data', piece => {
  rest = Buffer.concat([rest, piece])
  if (alone) { for (let end; (end = rest.indexOf(10)) >= 0; rest = rest.subarray(end + 1)) told(rest.toString('utf8', 0, end)); return }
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
  const user = (text: string, key?: string): number => legacy ? event({ type: 'user_message', ...(key === undefined ? {} : { client_id: key }), message: text, images: [], text_elements: [] }) : item({ type: 'UserMessage', id: 'u', ...(key === undefined ? {} : { client_id: key }), content: [{ type: 'text', text, text_elements: [] }] })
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
if [ "$1" = app-server ]; then exec "${process.execPath}" "${server}" "$CODEX_HOME" "${path}" ${THREAD} $2; fi
if [ "$2" = --help ]; then echo 'Usage: codex queue --thread <THREAD> --message <TEXT> [--resume]'; exit; fi
id=$(printf '00000000-0000-4000-8000-%012d' $$)
printf %s "\${4#--message=}" > "$CODEX_HOME/line/$id.new" && mv "$CODEX_HOME/line/$id.new" "$CODEX_HOME/line/$id"
echo "Queued message $id for thread $3."
`)
  chmodSync(program, 0o755)
  return {
    path, program, row, user,
    starts: (id = 't') => event({ type: 'task_started', turn_id: id }),
    ends: () => event({ type: 'task_complete', turn_id: 't' }),
    /** Its user stops the turn. */
    stops: () => event({ type: 'turn_aborted', turn_id: 't', reason: 'interrupted' }),
    /** A command runs in its turn. */
    runs: (call: string) => event({ type: 'custom_tool_call', id: 'ctc', status: 'completed', call_id: call, name: 'exec', input: 'const r = await tools.exec_command({ cmd: "sleep 60" }); text(r)' }, 'response_item'),
    /** What waits in its line is taken out of it, by somebody in Codex itself or for a turn. @returns the numbers it had there from whoever sent it. */
    drops: (): string[] => readdirSync(line).map(name => { rmSync(join(line, name)); return existsSync(join(root, 'keys', name)) ? readFileSync(join(root, 'keys', name), 'utf8') : `of-${name}` }),
    /** Whether its windows share a server that has the session open (not with `closed`), and how that one behaves. */
    shares: (manner: '' | 'silent' | 'refuses' | 'loses' | 'pieces' | 'closed' | false = ''): void => { if (manner === false) rmSync(join(root, 'shared'), { force: true }); else writeFileSync(join(root, 'shared'), manner) },
    /** Its program answers a question on its own as well, without that server. */
    alone: (): void => { writeFileSync(join(root, 'alone'), '') },
    /** Its user has a hook so: `trusted`, `modified`, `off`. */
    lets: (command: string, how = 'trusted'): void => { writeFileSync(join(root, 'config.toml'), JSON.stringify({ ...(existsSync(join(root, 'config.toml')) ? JSON.parse(readFileSync(join(root, 'config.toml'), 'utf8')) as object : {}), [command]: how })) },
    /**
     * A tool has run: the hooks its user has let run are asked, and what they say goes to its model and into its record. Of a `helper` the hook is told another record, and a turn
     * that is stopped meanwhile (`meanwhile`) leaves what was said unheard.
     */
    tool: async ({ helper = false, meanwhile }: { readonly helper?: boolean; readonly meanwhile?: () => void | Promise<void> } = {}): Promise<string[]> => {
      const open = (): string | undefined => { let id: string | undefined; for (const { payload } of readFileSync(path, 'utf8').trim().split('\n').map(one => JSON.parse(one) as { payload: { type?: string; turn_id?: string } })) if (payload.type === 'task_started') id = payload.turn_id; else if (payload.type === 'task_complete' || payload.type === 'turn_aborted') id = undefined; return id }
      const turn = open(), heard: string[] = []
      for (const { command, enabled, trustStatus } of hooksOf(name => existsSync(join(root, name)) ? JSON.parse(readFileSync(join(root, name), 'utf8')) : {})) {
        if (!enabled || trustStatus !== 'trusted') continue
        const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
        let out = '', wrong = ''
        child.stdout.on('data', piece => { out += String(piece) }); child.stderr.on('data', piece => { wrong += String(piece) })
        child.stdin.end(JSON.stringify({ session_id: THREAD, turn_id: turn, transcript_path: helper ? path.replace(THREAD, '019b67d2-2222-70a6-b254-0123456789ab') : path, cwd, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'call', ...(helper ? { agent_id: 'a', agent_type: 'worker' } : {}) }))
        const code = await new Promise(done => { child.on('close', done) })
        if (code !== 0 || wrong !== '') throw new Error(`a hook ended with ${String(code)}: ${wrong}`)
        await meanwhile?.()
        if (/[^ -~]/.test(out)) throw new Error('a hook said something in other signs than those of ASCII')
        const text = out === '' ? undefined : (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext
        if (text === undefined || open() !== turn) continue
        event({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: ['hooks.additional_context'] } }, 'response_item')
        heard.push(text)
      }
      return heard
    },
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
    takes: (): void => { for (const name of existsSync(line) ? readdirSync(line).filter(one => !one.endsWith('.new')) : []) { user(readFileSync(join(line, name), 'utf8'), existsSync(join(root, 'keys', name)) ? readFileSync(join(root, 'keys', name), 'utf8') : `of-${name}`); rmSync(join(line, name)) } },
    /** What becomes of words that are put into its line under a number: they arrive and no receipt comes (`lost`), neither does (`never`), or it says no (`no`). */
    adds: (how: '' | 'lost' | 'never' | 'no'): void => { writeFileSync(join(root, 'adds'), how) },
    /** What was sent there before arrives only now. */
    arrives: (text: string, key: string): void => { const id = '00000000-0000-4000-9000-00000000000a'; mkdirSync(join(root, 'keys'), { recursive: true }); writeFileSync(join(root, 'keys', id), key); writeFileSync(join(line, id), text) },
    /** The words that were to be put there so, in order. */
    asked: (): string[] => existsSync(join(root, 'asked')) ? readFileSync(join(root, 'asked'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string) : [],
  }
}
