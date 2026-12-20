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
 *  - every open ticket, every ticket that ended at or after the horizon, any ended ticket that still has undelivered inputs,
 *    a pending or running assignment or an open question, and any ended ticket whose id a kept ticket names;
 *  - every ticket the caller holds (`held`): the parts of a split whose parent is still in the document, and the parts of
 *    a split cleanup not released yet while its parent or its request is still there (#1505, #1510);
 *  - every pending outbox row, every row of a kept ticket, and the ticket and trigger a pending row names (it is delivered
 *    through them);
 *  - every decision of a kept ticket, and any decision on a thread with triggers waiting or an eval running;
 * Rows whose ticket or decision is already gone (an earlier run, a hand prune) are judged by the same age rule, so repeated
 * runs keep the document bounded.
 *  - every trigger waiting on a thread or in its running eval, named by a kept decision or a kept ticket, or whose disposition reaches a kept ticket
 *    or a kept decision; a disposition goes with its trigger;
 *  - every thread that is busy (pending triggers or running eval), recent (`lastAt ?? createdAt` at or after the horizon),
 *    subscribed by a kept ticket, or referenced by a kept decision, trigger, outbox row or kept ticket; provably dead
 *    per-request threads (such as one-shot `workbench:*` and `a2a:*` threads) older than the horizon go (#990);
 *  - a row whose timestamp cannot be read.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/state-retention
 */

import { latestAssignment, threadKey, type Decision, type Thread, type Ticket, type Trigger, type TriggerDisposition } from '../upstream/dsh-superagent/src/core/index.ts'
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
  /** Dead threads older than the horizon with no kept references (#990). Optional for legacy hand-built plans. */
  readonly threads?: readonly string[]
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

export function planStateRetention(input: RetentionInput, options: { readonly now: number; readonly keepMs: number; readonly held?: ReadonlySet<string> }): RetentionPlan {
  if (!Number.isFinite(options.keepMs) || options.keepMs < RETENTION_MIN_MS) throw new RangeError(`keepMs must be at least ${String(RETENTION_MIN_MS)} ms`)
  const horizon = options.now - options.keepMs

  // Tickets: ended before the horizon, and not named by any ticket that stays (a parent, a follow, an answer).
  // B2 (#1136 review): an ended ticket that still has undelivered inputs, a pending or running assignment, or an open
  // question is live work the engine wakes again; it is never a candidate.
  const idle = (t: Ticket): boolean => t.undelivered.length === 0 && t.attention === undefined && !['pending', 'running'].includes(latestAssignment(t)?.state ?? '')
  // #1505: a ticket the caller holds is never a candidate, so what it names stays too.
  const candidates = new Set(input.tickets.filter(t => t.ended !== undefined && older(t.ended.at, horizon) && idle(t) && options.held?.has(t.id) !== true).map(t => t.id))
  // B5 (#1136 second review): a pending outbox row is delivered later through its ticket and its trigger (a workbench reply
  // finds its proposer by `channel.address.trigger`, then by `ticket.origin.triggerId`; without them the host marks the row
  // sent and the reply is lost). So everything a pending row names, on any channel, counts as kept, and naming stays
  // transitive from there.
  const pendingText = input.outbox.filter(row => row.status === 'pending').map(row => JSON.stringify(row)).join('\n')
  let keptText = [pendingText, ...input.tickets.filter(t => !candidates.has(t.id)).map(t => JSON.stringify(t))].join('\n')
  // Naming is transitive: a candidate named by a kept ticket stays, and then what it names stays too.
  for (let changed = true; changed;) {
    changed = false
    for (const id of candidates) {
      if (!keptText.includes(JSON.stringify(id))) continue
      candidates.delete(id)
      keptText += '\n' + JSON.stringify(input.tickets.find(t => t.id === id))
      changed = true
    }
  }
  const goneTickets = candidates
  // B3 (#1136 review): decide by what is still kept, not by what this run removes, so rows whose ticket or decision an
  // earlier run (or a hand prune) already removed are collected too and the file stays bounded across runs.
  const keptTicketIds = new Set(input.tickets.filter(t => !goneTickets.has(t.id)).map(t => t.id))
  const keptTicket = (id: string | undefined): boolean => id !== undefined && keptTicketIds.has(id)

  // Outbox: never a pending row; a kept ticket's rows stay; a gone ticket's rows go; a row of no ticket goes once old.
  const outbox = input.outbox.filter(row => {
    if (row.status === 'pending') return false
    const ticketId = row.message.ticketId
    if (keptTicket(ticketId)) return false
    if (ticketId !== undefined && goneTickets.has(ticketId)) return true
    // No ticket, or a ticket no longer in the document: goes once its terminal time is old.
    return older(row.sentAt ?? row.droppedAt ?? row.queuedAt, horizon)
  }).map(row => row.message.id)

  // B1 (#1136 review): a trigger moves from `pending` into `evaluating` when its eval starts; both are live.
  const waiting = new Set(input.threads.flatMap(th => [...th.pending, ...(th.evaluating?.triggerIds ?? []), ...(th.evaluating?.primary !== undefined ? [th.evaluating.primary] : [])]))
  const busyThreads = new Set(input.threads.filter(th => th.pending.length > 0 || th.evaluating !== undefined).map(th => th.key))

  // Decisions: a gone ticket's go; one of no ticket goes once old, unless its thread has triggers waiting or one of its
  // triggers is waiting.
  // B4 (#1136 review): every decision passes the same gate, whatever ticket it names: a kept ticket's stays, a busy thread's
  // or a waiting trigger's stays, and the rest go only once old.
  const decisions = input.decisions.filter(d => {
    if (keptTicket(d.ticketId)) return false
    if (busyThreads.has(d.threadKey) || d.triggerIds.some(id => waiting.has(id))) return false
    return older(d.at, horizon)
  }).map(d => d.id)
  const goneDecisions = new Set(decisions)
  const keptDecisionIds = new Set(input.decisions.filter(d => !goneDecisions.has(d.id)).map(d => d.id))
  const keptDecisionTriggers = new Set(input.decisions.filter(d => !goneDecisions.has(d.id)).flatMap(d => d.triggerIds))

  // Triggers: old, not waiting, not named by a kept decision or a kept ticket, and their disposition reaches only gone work.
  const keptTicketText = keptText
  const disposition = new Map(input.dispositions.map(([id, d]) => [id, d]))
  const triggers = input.triggers.filter(tr => {
    if (!older(tr.at, horizon) || waiting.has(tr.id) || keptDecisionTriggers.has(tr.id) || keptTicketText.includes(JSON.stringify(tr.id))) return false
    const d = disposition.get(tr.id)
    if (d === undefined) return true
    if (d.decisionId !== undefined && keptDecisionIds.has(d.decisionId)) return false
    const reached = [...d.fanout, ...(d.context ?? []), ...(d.acked ?? []), ...(d.handbacks ?? []).map(h => h.ticketId)]
    return !reached.some(keptTicket)
  }).map(tr => tr.id)

  const goneTriggers = new Set(triggers)
  const goneOutbox = new Set(outbox)
  const keptDecisionThreads = new Set(input.decisions.filter(d => !goneDecisions.has(d.id)).map(d => d.threadKey))
  const keptTriggerThreads = new Set<string>()
  for (const tr of input.triggers) {
    if (goneTriggers.has(tr.id)) continue
    for (const ref of tr.threads) keptTriggerThreads.add(threadKey(ref))
    if (tr.channel?.thread !== undefined) keptTriggerThreads.add(tr.channel.thread)
  }
  const keptOutboxThreads = new Set<string>()
  for (const row of input.outbox) {
    if (goneOutbox.has(row.message.id)) continue
    if (row.message.channel.thread !== undefined) keptOutboxThreads.add(row.message.channel.thread)
  }
  // #990: prune provably dead threads (one-shot workbench/a2a request threads previously accumulated forever in state.json
  // and JsonRepositories.threadRows even across hourly retention runs). Fail-closed: keep any thread that is busy, recent,
  // unparseable, subscribed by a kept ticket, or named by any kept decision/trigger/outbox/ticket.
  const threads = input.threads.filter(th => {
    if (busyThreads.has(th.key)) return false
    if (!older(th.lastAt ?? th.createdAt, horizon)) return false
    if (th.subscriptions.some(keptTicket) || (th.context ?? []).some(keptTicket)) return false
    if (keptDecisionThreads.has(th.key) || keptTriggerThreads.has(th.key) || keptOutboxThreads.has(th.key)) return false
    if (keptTicketText.includes(JSON.stringify(th.key))) return false
    return true
  }).map(th => th.key)

  return { horizon: new Date(horizon).toISOString(), tickets: [...goneTickets], triggers, decisions, outbox, threads }
}

/** How much a plan removes, for a log line or a dry run. */
export function retentionCounts(plan: RetentionPlan): { tickets: number; triggers: number; decisions: number; outbox: number; threads: number } {
  return { tickets: plan.tickets.length, triggers: plan.triggers.length, decisions: plan.decisions.length, outbox: plan.outbox.length, threads: plan.threads?.length ?? 0 }
}
