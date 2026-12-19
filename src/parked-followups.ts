/**
 * #1416: A2A follow-ups left parked in an idle session's next-turn queue.
 *
 * The host wakes a session's driver only when a follow-up is queued. If the host
 * exits (an out-of-memory abort, a restart) or disposes the Agent while one waits,
 * the entry stays durably queued, and the reloaded Agent starts idle: no turn takes
 * it until some other waking input arrives, days later in practice. This module
 * reports such entries once they have stayed queued on an idle Agent for a grace
 * period, and wakes the driver on request. It never wakes one on its own: a parked
 * entry may be stale by now, so delivering it is the operator's decision.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { pendingMessage } from './followup-admission.ts'
import { readSeatStatus } from './user-sessions.ts'

/** Id prefix of the follow-ups `FollowupDelivery` queues. */
export const FOLLOWUP_ID_PREFIX = 'a2a-followup-'

/** One parked follow-up, as the state face reports it. */
export interface ParkedFollowupRow {
  readonly sessionId: string
  readonly messageId: string
  /** The A2A task the follow-up delivers, when it carries one. */
  readonly taskId?: string
  /** When this host first saw the entry queued on the idle Agent (ISO 8601). */
  readonly since: string
}

/**
 * The A2A follow-ups queued for one Agent's next turn, in queue order.
 * @param agent - the live Agent.
 * @returns the queued follow-ups; empty when the inbox cannot be read.
 */
export function queuedFollowups(agent: Agent): readonly UserMessage[] {
  let queue: unknown
  try {
    queue = (agent as { inbox?: { nextTurn?: unknown } }).inbox?.nextTurn
  } catch {
    // An inbox accessor that throws reads as an unknown queue: nothing is reported for it.
    return []
  }
  if (!Array.isArray(queue)) return []
  return (queue as readonly UserMessage[]).filter(message => String(message?.id ?? '').startsWith(FOLLOWUP_ID_PREFIX))
}

/** Tracks how long each follow-up has stayed queued on an idle Agent. */
export class ParkedFollowups {
  private readonly seen = new Map<string, Map<string, number>>()

  /**
   * @param graceMs - how long an entry must stay queued on an idle Agent before it is reported.
   * @param now - the clock.
   */
  constructor(private readonly graceMs: () => number, private readonly now: () => number = Date.now) {}

  /**
   * Observe the live Agents and return the follow-ups parked for at least the grace period.
   * An entry counts from the first observation that finds it queued on an idle Agent. A running
   * Agent, a consumed entry or an Agent that is no longer live forgets it.
   * @param agents - the live Agents by session id.
   * @returns the parked follow-ups, oldest observation first within each session.
   */
  observe(agents: ReadonlyMap<string, Agent>): ParkedFollowupRow[] {
    const now = this.now()
    const grace = Math.max(0, this.graceMs())
    const rows: ParkedFollowupRow[] = []
    for (const id of [...this.seen.keys()]) {
      if (!agents.has(id)) this.seen.delete(id)
    }
    for (const [id, agent] of agents) {
      const queued = readSeatStatus(agent) === 'idle' ? queuedFollowups(agent) : []
      if (queued.length === 0) {
        this.seen.delete(id)
        continue
      }
      const before = this.seen.get(id)
      const after = new Map<string, number>()
      for (const message of queued) {
        const messageId = String(message.id)
        const since = before?.get(messageId) ?? now
        after.set(messageId, since)
        if (now - since < grace) continue
        const taskId = (message.source as { taskId?: unknown } | undefined)?.taskId
        rows.push({ sessionId: id, messageId, ...(typeof taskId === 'string' ? { taskId } : {}), since: new Date(since).toISOString() })
      }
      this.seen.set(id, after)
    }
    return rows
  }
}

/** Outcome of waking one Agent for its parked follow-ups. */
export type ResumeOutcome =
  | { readonly ok: true; readonly woken: boolean; readonly parked: readonly string[] }
  | { readonly ok: false; readonly code: 'running' | 'inbox-unavailable' | 'requeue-failed'; readonly error: string }

/**
 * Wake an idle Agent whose next-turn queue holds A2A follow-ups. The host has no
 * wake-only call, so the last next-turn entry is taken out and queued again with
 * its own id, content and source: the queue keeps its order, and the waking
 * insertion starts the turn that takes every entry in order. If queueing it again
 * fails, the entry is put back at the end without waking.
 * @param agent - the live Agent.
 * @param taint - marks the session as having taken relay input, as a first delivery does.
 * @returns whether the driver was woken, and the follow-ups it will take.
 */
export function resumeParkedFollowups(agent: Agent, taint: () => void): ResumeOutcome {
  if (readSeatStatus(agent) !== 'idle') {
    return { ok: false, code: 'running', error: 'the session is running; its driver takes the queued follow-ups itself' }
  }
  const inbox = (agent as { inbox?: { nextTurn?: unknown; remove?: unknown; append?: unknown } }).inbox
  if (!Array.isArray(inbox?.nextTurn) || typeof inbox.remove !== 'function' || typeof inbox.append !== 'function' || typeof agent.followup !== 'function') {
    return { ok: false, code: 'inbox-unavailable', error: 'the host does not expose the session queue this needs' }
  }
  const parked = queuedFollowups(agent).map(message => String(message.id))
  if (parked.length === 0) return { ok: true, woken: false, parked }
  const queue = inbox.nextTurn as readonly UserMessage[]
  const last = queue[queue.length - 1]!
  taint()
  if (!(inbox.remove as (id: UserMessage['id']) => boolean)(last.id)) {
    return { ok: false, code: 'requeue-failed', error: 'the last queued entry was taken while this ran; read the state again' }
  }
  try {
    agent.followup(last)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    try {
      if (!pendingMessage(agent, String(last.id))) (inbox.append as (target: 'next-turn', message: UserMessage) => void)('next-turn', last)
    } catch (restore) {
      return { ok: false, code: 'requeue-failed', error: `${cause}; putting entry ${String(last.id)} back also failed: ${restore instanceof Error ? restore.message : String(restore)}` }
    }
    return { ok: false, code: 'requeue-failed', error: cause }
  }
  return { ok: true, woken: true, parked }
}
