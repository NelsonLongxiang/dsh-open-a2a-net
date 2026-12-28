/**
 * A made-up Codex with one session. Its record has the rows the real one writes (0.180.0), in either form of its history: `paginated`, or `legacy` as sessions of
 * older versions keep it. Its program takes words into the line of a session: `codex.exe queue --thread … --message=… --resume`. Nothing takes them out of there
 * but `takes()`.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const THREAD = '019b67d2-1071-70a6-b254-0123456789ab'
export const TWO = [{ title: 'Which harbour first?', options: ['The north one', 'The south one'] }, { title: 'Which day suits?', options: ['Monday', 'Friday'] }]
/** The words in which its window hands over an answer. */
export const reply = (...answers: ReadonlyArray<readonly [item: string, question: string, answer: string]>): string =>
  `<send_user_message_question_reply>\n${JSON.stringify(answers.map(([questionItemId, question, answer]) => ({ answer, question, questionItemId })))}\n</send_user_message_question_reply>`
export const place = (call: string, n: number): string => `["request_user_input_async","${call}",${String(n)}]`

export function codexAt(home: string, { legacy = false, cwd = '/demo' } = {}) {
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
  const program = join(home, 'codex.exe')
  writeFileSync(program, `#!/bin/sh
if [ "$2" = --help ]; then echo 'Usage: codex queue --thread <THREAD> --message <TEXT> [--resume]'; exit; fi
printf %s "\${4#--message=}" > "$CODEX_HOME/line/$$.new" && mv "$CODEX_HOME/line/$$.new" "$CODEX_HOME/line/$$"
echo "Queued message ${THREAD} for thread $3."
`)
  chmodSync(program, 0o755)
  return {
    path, program, row, user,
    starts: () => event({ type: 'task_started', turn_id: 't' }),
    ends: () => event({ type: 'task_complete', turn_id: 't' }),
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
