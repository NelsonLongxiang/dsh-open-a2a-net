/** Visible user/assistant text reader for Codex rollouts and Pi Web session trees. Read newest first. */
export type ChatKind = 'codex' | 'pi-web'
type Fields = Record<string, unknown>

/** What Codex asks its user without waiting for it: the call, and what it gave for each question, unchecked. */
export interface ChatAsk { readonly call: string; readonly questions: ReadonlyArray<{ readonly title?: unknown; readonly options?: unknown }> }

export interface ChatEntry {
  readonly at?: number
  readonly role?: 'user' | 'assistant'
  readonly text?: string
  readonly images?: number
  readonly state?: 'working' | 'idle' | 'stopped'
  readonly why?: 'error' | 'interrupted' | 'limit'
  readonly started?: boolean
  readonly asks?: ChatAsk
  /** The call whose questions stand before the user now. */
  readonly accepted?: string
  /** Which questions these words answer: the number of each (`codexQuestion`), or of a call with all it asked. */
  readonly replied?: readonly string[]
}

const fields = (x: unknown): Fields => typeof x === 'object' && x !== null ? x as Fields : {}
const visible = (phase: unknown): boolean => phase == null || phase === 'final_answer' || phase === 'commentary'
const instant = (x: unknown): number | undefined => {
  const n = typeof x === 'string' ? Date.parse(x) : x
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** Visible text only: files, reasoning, tool calls, results and metadata stay on the machine. */
const words = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value.trim() ? value : undefined
  const text = (Array.isArray(value) ? value : []).map(fields)
    .flatMap(p => (p.type === 'text' || p.type === 'Text') && typeof p.text === 'string' ? [p.text] : []).join('\n')
  return text.trim() ? text : undefined
}

const imageCount = (value: unknown): number =>
  Array.isArray(value) ? value.map(fields).filter(p => p.type === 'image').length : 0

const ASKS = 'request_user_input_async', ACCEPTED = '{"accepted":true}', REPLY = ['<send_user_message_question_reply>', '</send_user_message_question_reply>'] as const
const FROM_EDITOR = '# Context from my IDE setup:\n', ASKED_THERE = '\n## My request for Codex:\n'
/** How Codex numbers a question: by its call, and its place there. */
export const codexQuestion = (call: string, place: number): string => JSON.stringify([ASKS, call, place])

/** The words with which Codex's own window and app hand it answers. What Codex wrote itself is cut and kept from being read as the name of a tool, as they do it. */
export function codexReply(call: string, answers: ReadonlyArray<{ readonly place: number; readonly question: string; readonly answer: string }>): string {
  const inert = (text: string): string => JSON.stringify(text).replaceAll('$', '\\u0024').replaceAll('@', '\\u0040')
  const short = (text: string): string => {
    const bytes = Buffer.from(text)
    let end = Math.min(bytes.length, 512)
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
    return bytes.toString('utf8', 0, end).replace(/[\r\n]/g, ' ')
  }
  const rows = answers.map(({ place, question, answer }) => `{"answer":${JSON.stringify(answer)},"question":${inert(short(question))},"questionItemId":${inert(codexQuestion(call, place))}}`)
  return `${REPLY[0]}\n[${rows.join(',')}]\n${REPLY[1]}`
}

/** Words of the user: answers come in an envelope, and are shown as Codex shows them, each below its question. */
function told(text: string | undefined): Pick<ChatEntry, 'text' | 'replied'> {
  const all = (text ?? '').trim(), at = all.startsWith(FROM_EDITOR) ? all.lastIndexOf(ASKED_THERE) : -1, own = at < 0 ? all : all.slice(at + ASKED_THERE.length).trim()
  if (!own.startsWith(REPLY[0]) || !own.endsWith(REPLY[1])) return { text }
  try {
    const found: unknown = JSON.parse(own.slice(REPLY[0].length, -REPLY[1].length)), replies = (Array.isArray(found) ? found : [found]).map(fields)
    if (replies.length === 0 || !replies.every(r => typeof r.questionItemId === 'string' && typeof r.question === 'string' && typeof r.answer === 'string')) return { text }
    return { text: replies.map(r => `> ${String(r.question)}\n\n${String(r.answer)}`).join('\n\n'), replied: replies.map(r => String(r.questionItemId)) }
  } catch { return { text } }
}

/** The questions of a call, or that they were put to the user. What the window shows of them has a row of its own, but a session of an older Codex does not say there which call it was. */
function asked({ type, name, call_id: call, arguments: given, output }: Fields): Pick<ChatEntry, 'asks' | 'accepted'> {
  if (typeof call !== 'string') return {}
  if (type === 'function_call_output' && output === ACCEPTED) return { accepted: call }
  if (type !== 'function_call' || name !== ASKS) return {}
  try { return { asks: { call, questions: (fields(JSON.parse(String(given))).questions as unknown[]).map(fields) } } } catch { return {} }
}

/**
 * The line before words that are put into a turn of Codex beside a tool's result (`cli/codex-step.mjs`): the owner's, and an agent's, which have a line behind it that says
 * whose they are. Codex has such words as something that a program added, and not as its user's.
 */
const STEP_LEADS = ['（属主本人从网页发来的话，插在这一轮中间：）\n\n', '（从网页发来的话，插在这一轮中间：）\n\n'] as const
export const inStep = (text: string, agents: boolean): string => STEP_LEADS[agents ? 1 : 0] + text
/** The words without that line; undefined for what has none. */
export const fromStep = (text: string): string | undefined => { const lead = STEP_LEADS.find(line => text.startsWith(line)); return lead === undefined ? undefined : text.slice(lead.length) }
/** The words of a row that a hook put there so. */
export const saidInStep = ({ type, role, content }: Fields): string | undefined =>
  type === 'message' && role === 'developer' && Array.isArray(content) ? fromStep(content.map(part => fields(part).text).join('')) : undefined

/** What Codex says. Words it hands over while it works on, a question among them, say nothing of its turn. */
const says = (at: number | undefined, { phase, delivery }: Fields, text: string | undefined): ChatEntry =>
  ({ at, role: 'assistant', text, ...(delivery === 'async' ? {} : { state: phase === 'commentary' ? 'working' : 'idle' }) })

/** Keep only the normalized reason category, never raw provider error text. */
function failed(at: number | undefined, error: Fields): ChatEntry {
  const info = error.codex_error_info
  const code = typeof info === 'string' ? info : fields(info).type
  return { at, state: 'stopped', why: code === 'usage_limit_exceeded' ? 'limit' : 'error' }
}

/** Codex rollouts carry raw model input/output alongside event messages; read only visible event messages, what a call asks the user, and what was said into a turn. */
function codex(row: Fields): ChatEntry {
  const p = fields(row.payload), at = instant(row.timestamp) ?? instant(p.completed_at_ms)
  if (row.type === 'response_item') {
    const text = saidInStep(p)
    return text === undefined ? { at, ...asked(p) } : { at, role: 'user', text }
  }
  if (row.type !== 'event_msg') return {}
  switch (p.type) {
    case 'turn_started':
    case 'task_started': return { at, state: 'working', started: true }
    case 'turn_complete':
    case 'task_complete': return p.error == null ? { at, state: 'idle' } : failed(at, fields(p.error))
    case 'turn_aborted': return { at, state: 'stopped', why: 'interrupted' }
    case 'error': return failed(at, p)
    case 'user_message': return { at, role: 'user', ...told(words(p.message)), state: 'working' }
    case 'agent_message': return visible(p.phase) ? says(at, p, words(p.message)) : {}
    case 'item_completed': {
      const item = fields(p.item)
      if (item.type === 'UserMessage') return { at, role: 'user', ...told(words(item.content)), state: 'working' }
      return item.type === 'AgentMessage' && visible(item.phase) ? says(at, item, words(item.content)) : { at }
    }
    default: return {}
  }
}

/** Pi Web stores a parent-linked tree; each backward scan starts at the current leaf and follows parentId. */
export function chatReader(kind: ChatKind): (row: Fields) => ChatEntry {
  if (kind === 'codex') return codex
  let parent: string | null | undefined
  return row => {
    if (row.type === 'session' || parent === null || typeof row.id !== 'string' || !row.id) return {}
    if (parent !== undefined && row.id !== parent) return {}
    parent = typeof row.parentId === 'string' ? row.parentId : null
    if (row.type !== 'message') return {}
    const msg = fields(row.message), at = instant(msg.timestamp) ?? instant(row.timestamp)
    if (msg.role === 'user') {
      const imgs = imageCount(msg.content)
      return { at, role: 'user', text: words(msg.content), ...(imgs > 0 ? { images: imgs } : {}), state: 'working', started: true }
    }
    if (msg.role !== 'assistant') return {}
    const reply = { at, role: 'assistant' as const, text: words(msg.content) }
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
      return { ...reply, state: 'stopped', why: msg.stopReason === 'error' ? 'error' : 'interrupted' }
    }
    return { ...reply, state: msg.stopReason === 'toolUse' ? 'working' : 'idle' }
  }
}
