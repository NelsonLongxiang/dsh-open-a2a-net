/**
 * What the sessions this host has loaded ask of a person and nobody has answered yet. DSH puts every question of a session, every plan to look through and
 * every request for leave to whoever has its page open, by two events of its own, and the turn stands still until somebody answers or stops it.
 *
 * It is the owner's business: kept in memory only, and told on the owner's list alone, to whoever may read a session.
 * @module @nelsonlongxiang/dsh-open-a2a-net/owner-asks
 */
import type { OwnerMatter } from './machine-reports.ts'

/** What DSH says with either event, as far as it is read here. */
export interface Asking {
  readonly agent?: { readonly id?: unknown }
  readonly signal?: AbortSignal
  /** Questions, or a plan to look through, with the tool call they came by when DSH names it. */
  readonly questions?: ReadonlyArray<{ readonly question?: unknown; readonly intent?: { readonly callId?: unknown } }>
  readonly wait?: { readonly callId?: unknown }
  /** Leave for a tool: which, by which call, and what for. */
  readonly toolName?: unknown
  readonly callId?: unknown
  readonly reason?: unknown
}

/** On one line, and no longer than what another machine may tell of its sessions. */
function matterOf({ questions, wait, toolName, callId, reason }: Asking): OwnerMatter {
  const [parts, between] = Array.isArray(questions) ? [questions.map(asked => asked?.question), ' / '] : [[toolName, reason], ': ']
  const what = parts.filter(part => typeof part === 'string' && part !== '').join(between)
  const call = callId ?? wait?.callId ?? questions?.[0]?.intent?.callId
  return { what: [...what.replace(/\s+/g, ' ').trim()].slice(0, 500).join(''), since: Date.now(), ...(typeof call === 'string' ? { call } : {}) }
}

export class OwnerAsks {
  private readonly open = new Set<{ readonly id: unknown; readonly matter: OwnerMatter }>()

  /** What a session asks now, in the order it asked. */
  of(id: string): readonly OwnerMatter[] {
    return [...this.open].flatMap(asked => asked.id === id ? [asked.matter] : [])
  }

  /** Stands before all who may answer and answers nothing itself: what is asked is kept until one of them has, or it is taken back. */
  async during<T>(asking: Asking, answer: () => Promise<T>): Promise<T> {
    const asked = { id: asking.agent?.id, matter: matterOf(asking) }, over = (): void => { this.open.delete(asked) }
    this.open.add(asked)
    asking.signal?.addEventListener('abort', over)
    try { return await answer() } finally { over(); asking.signal?.removeEventListener('abort', over) }
  }
}
