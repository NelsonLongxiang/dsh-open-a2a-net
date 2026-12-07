/**
 * #990: which rows of a team's state document can go once they are old and nothing live points at them.
 *
 * The team state file only grows (12-07 reading: 22.7 MB with 1597 tickets, 3564 triggers, 3559 decisions, 2477 outbox
 * rows); restarting stalled on it until the ended entries older than two days were removed by hand (down to 2.5 MB, ready
 * in 4 s). This module plans that cut so it can be done safely and repeatably. It only plans; `JsonRepositories.prune`
 * applies a plan in one atomic write. Nothing runs it on its own yet: when and with which horizon is the next slice, and
 * the horizon is the owner's to set.
 *
 * Read-side trimming (#1088 / #1122: `only`, `summary=1`) shrinks what a reader is sent; this shrinks what is kept.
 *
 * Kept, whatever its age (fail closed — a row is dropped only when it is provably dead):
 *  - every open ticket, every ticket that ended at or after the horizon, and any ended ticket whose id a kept ticket names;
 *  - every pending outbox row, and every row of a kept ticket;
 *  - every decision of a kept ticket, and any decision on a thread with triggers waiting;
 *  - every trigger waiting on a thread, named by a kept decision or a kept ticket, or whose disposition reaches a kept ticket
 *    or a kept decision; a disposition goes with its trigger;
 *  - every thread (their count stays small; dropped ids left in a thread's lists are ended work and resolve to nothing).
 *  - a row whose timestamp cannot be read.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/state-retention
 */

import type { Decision, Thread, Ticket, Trigger, TriggerDisposition } from '../upstream/dsh-superagent/src/core/index.ts'
import type { StoredMessage } from './store.ts'

/** The rows a plan reads: the same arrays the state document holds. */
export interface RetentionInput {
  readonly tickets: readonly Ticket[]
  readonly triggers: readonly Trigger[]
  readonly dispositions: ReadonlyArray<readonly [string, TriggerDisposition]>
  readonly decisions: readonly Decision[]
  readonly outbox: readonly StoredMessage[]
  readonly threads: readonly Thread[]
}

export interface RetentionPlan {
  /** Rows older than this instant may go (ISO). */
  readonly horizon: string
  readonly tickets: readonly string[]
  readonly triggers: readonly string[]
  readonly decisions: readonly string[]
  readonly outbox: readonly string[]
}

const DAY = 24 * 60 * 60 * 1000
/** The smallest horizon a caller may ask for: one day, so an hour's mistake cannot empty a working team. */
export const RETENTION_MIN_MS = DAY

/** Strictly older than the horizon; a timestamp that does not parse is never old. */
const older = (at: string | undefined, horizon: number): boolean => {
  if (typeof at !== 'string') return false
  const t = Date.parse(at)
  return Number.isFinite(t) && t < horizon
}

export function planStateRetention(input: RetentionInput, options: { readonly now: number; readonly keepMs: number }): RetentionPlan {
  if (!Number.isFinite(options.keepMs) || options.keepMs < RETENTION_MIN_MS) throw new RangeError(`keepMs must be at least ${String(RETENTION_MIN_MS)} ms`)
  const horizon = options.now - options.keepMs

  // Tickets: ended before the horizon, and not named by any ticket that stays (a parent, a follow, an answer).
  const candidates = new Set(input.tickets.filter(t => t.ended !== undefined && older(t.ended.at, horizon)).map(t => t.id))
  let keptText = input.tickets.filter(t => !candidates.has(t.id)).map(t => JSON.stringify(t)).join('\n')
  // Naming is transitive: a candidate named by a kept ticket stays, and then what it names stays too.
  for (let changed = true; changed;) {
    changed = false
    for (const id of candidates) {
      if (!keptText.includes(id)) continue
      candidates.delete(id)
      keptText += '\n' + JSON.stringify(input.tickets.find(t => t.id === id))
      changed = true
    }
  }
  const goneTickets = candidates
  const keptTicket = (id: string | undefined): boolean => id !== undefined && !goneTickets.has(id)

  // Outbox: never a pending row; a kept ticket's rows stay; a gone ticket's rows go; a row of no ticket goes once old.
  const outbox = input.outbox.filter(row => {
    if (row.status === 'pending') return false
    const ticketId = row.message.ticketId
    if (ticketId !== undefined) return goneTickets.has(ticketId)
    return older(row.sentAt ?? row.droppedAt ?? row.queuedAt, horizon)
  }).map(row => row.message.id)

  const waiting = new Set(input.threads.flatMap(th => th.pending))
  const busyThreads = new Set(input.threads.filter(th => th.pending.length > 0).map(th => th.key))

  // Decisions: a gone ticket's go; one of no ticket goes once old, unless its thread has triggers waiting or one of its
  // triggers is waiting.
  const decisions = input.decisions.filter(d => {
    if (d.ticketId !== undefined) return goneTickets.has(d.ticketId)
    if (busyThreads.has(d.threadKey) || d.triggerIds.some(id => waiting.has(id))) return false
    return older(d.at, horizon)
  }).map(d => d.id)
  const goneDecisions = new Set(decisions)
  const keptDecisionTriggers = new Set(input.decisions.filter(d => !goneDecisions.has(d.id)).flatMap(d => d.triggerIds))

  // Triggers: old, not waiting, not named by a kept decision or a kept ticket, and their disposition reaches only gone work.
  const keptTicketText = keptText
  const disposition = new Map(input.dispositions.map(([id, d]) => [id, d]))
  const triggers = input.triggers.filter(tr => {
    if (!older(tr.at, horizon) || waiting.has(tr.id) || keptDecisionTriggers.has(tr.id) || keptTicketText.includes(tr.id)) return false
    const d = disposition.get(tr.id)
    if (d === undefined) return true
    if (d.decisionId !== undefined && !goneDecisions.has(d.decisionId)) return false
    const reached = [...d.fanout, ...(d.context ?? []), ...(d.acked ?? []), ...(d.handbacks ?? []).map(h => h.ticketId)]
    return !reached.some(keptTicket)
  }).map(tr => tr.id)

  return { horizon: new Date(horizon).toISOString(), tickets: [...goneTickets], triggers, decisions, outbox }
}

/** How much a plan removes, for a log line or a dry run. */
export function retentionCounts(plan: RetentionPlan): { tickets: number; triggers: number; decisions: number; outbox: number } {
  return { tickets: plan.tickets.length, triggers: plan.triggers.length, decisions: plan.decisions.length, outbox: plan.outbox.length }
}
