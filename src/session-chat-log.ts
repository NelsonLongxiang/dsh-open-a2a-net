/** Visible user/assistant text reader for Codex rollouts and Pi Web session trees. Read newest first. */
export type ChatKind = 'codex' | 'pi-web'
type Fields = Record<string, unknown>

export interface ChatEntry {
  readonly at?: number
  readonly role?: 'user' | 'assistant'
  readonly text?: string
  readonly state?: 'working' | 'idle' | 'stopped'
  readonly why?: 'error' | 'interrupted' | 'limit'
  readonly started?: boolean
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

/** Keep only the normalized reason category, never raw provider error text. */
function failed(at: number | undefined, error: Fields): ChatEntry {
  const info = error.codex_error_info
  const code = typeof info === 'string' ? info : fields(info).type
  return { at, state: 'stopped', why: code === 'usage_limit_exceeded' ? 'limit' : 'error' }
}

/** Codex rollouts carry raw model input/output alongside event messages; read only visible event messages. */
function codex(row: Fields): ChatEntry {
  if (row.type !== 'event_msg') return {}
  const p = fields(row.payload), at = instant(row.timestamp) ?? instant(p.completed_at_ms)
  switch (p.type) {
    case 'turn_started':
    case 'task_started': return { at, state: 'working', started: true }
    case 'turn_complete':
    case 'task_complete': return p.error == null ? { at, state: 'idle' } : failed(at, fields(p.error))
    case 'turn_aborted': return { at, state: 'stopped', why: 'interrupted' }
    case 'error': return failed(at, p)
    case 'user_message': return { at, role: 'user', text: words(p.message), state: 'working' }
    case 'agent_message': return visible(p.phase) ? { at, role: 'assistant', text: words(p.message), state: p.phase === 'commentary' ? 'working' : 'idle' } : {}
    case 'item_completed': {
      const item = fields(p.item)
      if (item.type === 'UserMessage') return { at, role: 'user', text: words(item.content), state: 'working' }
      if (item.type === 'AgentMessage' && visible(item.phase)) {
        return { at, role: 'assistant', text: words(item.content), state: item.phase === 'commentary' ? 'working' : 'idle' }
      }
      return { at }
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
    if (msg.role === 'user') return { at, role: 'user', text: words(msg.content), state: 'working', started: true }
    if (msg.role !== 'assistant') return {}
    const reply = { at, role: 'assistant' as const, text: words(msg.content) }
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
      return { ...reply, state: 'stopped', why: msg.stopReason === 'error' ? 'error' : 'interrupted' }
    }
    return { ...reply, state: msg.stopReason === 'toolUse' ? 'working' : 'idle' }
  }
}
