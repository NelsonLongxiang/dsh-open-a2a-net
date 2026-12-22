/** gh#224 per-target queue cap (owner 2026-11-03: "at most 3 queued"). The flood guard (gh#91)
 * bounds a sender's RATE; a slow, steady sender can still pile a dozen unanswered tasks onto one
 * busy session. This counts what the target already owes and refuses a NEW delivery once the
 * count reaches the cap, visibly and before anything is steered or booked.
 *
 * Counted ("queued for T"): unanswered rows this host's ledger still holds pending that expect a
 * receipt and that T has now ({@link queueOf}) — inbound rows born at /a2a/direct, and same-host
 * routes (peer 'local'). Never refused: a receipt for a task this host's ledger holds
 * (terminal; refusing one strands that row — a genuine receipt always returns to the host that
 * booked its task, so a '[A2A receipt]' header naming an unknown id is ordinary traffic and is
 * counted), and deliveries into a CLI mailbox (its own 64-mail bound applies). A canvas team is
 * one target: a full queue refuses the team as addressed, remote members included.
 */
import type { ServerResponse } from 'node:http'
import type { IdempotencyStore } from './idempotency-store.ts'
import { parseReceipt } from './receipt.ts'
import { activeDelegationHolder, type TaskDelegation } from './task-delegation.ts'

export const WIRE_ERROR_QUEUE_FULL = -32009
export const DEFAULT_TARGET_QUEUE_CAP = 3

/** The ledger fields the count reads. */
export interface QueueRow {
  readonly taskId?: string
  readonly auth?: {readonly caller:string}
  readonly sender?: {readonly id:string}
  readonly team: string
  readonly peer: string
  readonly status: string
  readonly direction?: string
  readonly receiptExpected?: boolean
  readonly answeredAt?: number
  /** Its target acknowledged it: owed until the result, but no longer queued. */
  readonly acknowledgedAt?: number
  readonly deliveredTo?: string
  readonly delegations?: readonly TaskDelegation[]
  /** The seat that is handing it on, until it has arrived. */
  readonly handedBy?: string
}

/** The receipt-owing tasks this host holds pending and unanswered for `team`, each with the seat that holds it now: one that
 * was handed on is its new holder's, and on its way there it is both's, for it comes back if nobody takes it. `takers` are
 * the seats that can take what the team is sent. What anybody else still holds of a canvas (the sender, a member who is
 * archived or left) is no queue of theirs. */
function queueOf(rows: readonly QueueRow[], team: string, takers?: ReadonlySet<string>): readonly QueueRow[] {
  return rows.filter(row => {
    if (row.status !== 'pending' || row.receiptExpected === false || row.answeredAt !== undefined || row.acknowledgedAt !== undefined || (row.direction !== 'inbound' && row.peer !== 'local')) return false
    return [activeDelegationHolder(row).holder, row.handedBy].some(seat => seat !== undefined && (seat === team || (row.team === team && (takers === undefined || takers.has(seat)))))
  })
}

/** How many tasks are queued for `team` ({@link queueOf}). */
export function queuedFor(rows: readonly QueueRow[], team: string, takers?: ReadonlySet<string>): number {
  return queueOf(rows, team, takers).length
}

/** The refusal text when `team`'s queue is full, else undefined. `cap <= 0` disables the guard. With no `takers` there is
 * nobody here to wait for: the caller goes on to say so. */
export function queueFullRefusal(rows: readonly QueueRow[], team: string, message: string, cap: number, mailbox: boolean, ownTask: (taskId: string) => boolean, takers?: ReadonlySet<string>): string | undefined {
  // A config without the key (old patch layer, test harness) gets the shipped default, not "no cap".
  const limit = typeof cap === 'number' && Number.isFinite(cap) ? cap : DEFAULT_TARGET_QUEUE_CAP
  if (limit <= 0 || mailbox || takers?.size === 0) return undefined
  const receipt = parseReceipt(message)
  if (receipt !== null && receipt.taskId !== '' && ownTask(receipt.taskId)) return undefined
  const queued = queuedFor(rows, team, takers)
  if (queued < limit) return undefined
  return `target-queue-full (gh#224): "${team}" already has ${String(queued)} task(s) not yet answered by the target (cap ${String(limit)}) — nothing was delivered. Wait for a receipt from it (a2a inbox / a2a_tasks), or send again later with a NEW task id (this one is recorded as failed); do not resend in a loop. A task you hand on keeps its id, and stays yours until it is taken: hand it on again later, or to another member. A task that never gets a receipt turns dead after taskStaleTtlMs and stops counting.`
}

/** #282 S1: the one next step for a full target queue. */
export const QUEUE_FULL_NEXT = 'wait for a receipt from the target after it reconciles its outstanding tasks (a2a-net inbox / a2a_tasks), then send again with a new task id (a task you hand on keeps its own); do not resend in a loop'

/** Wire-face adapter in the flood guard's shape: a refused fresh key is FAILED, not stranded pending. */
export function createQueueGuard(
  rows: () => readonly QueueRow[],
  cap: () => number,
  ownTask: (taskId: string) => boolean,
  outcomes: Pick<IdempotencyStore, 'recordOutcome'>,
  recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void,
  reminder: (taskId:string)=>Record<string,unknown> = () => ({}),
  capacity:()=>boolean=()=>true,
  capacityRefusal:()=>string=()=>'receipt-protected capacity is full; no new work delivered; retained results require reconciliation',
  takers: (team: string) => ReadonlySet<string> | undefined = () => undefined,
): (caller: string, message: string, team: string, taskId: string, mailbox: boolean, res: ServerResponse) => boolean {
  return (caller, message, team, taskId, mailbox, res) => {
    const receipt=parseReceipt(message)
    const protectedRefusal=!mailbox&&!ownTask(taskId)&&!(receipt&&ownTask(receipt.taskId))&&!capacity()?capacityRefusal():undefined
    const error = protectedRefusal??queueFullRefusal(rows(), team, message, cap(), mailbox, ownTask, takers(team))
    if (error === undefined) return false
    outcomes.recordOutcome(taskId, { status: 'failed', error })
    recordActivity('in', team, caller, false)
    const visible = queueOf(rows(), team, takers(team)).filter(row=>row.auth?.caller===caller||row.sender?.id===caller).slice(0,3).map(row=>({taskId:row.taskId,...reminder(row.taskId??'')}))
    const payload = JSON.stringify({ occupyingTasks: visible, error, reason: 'target-queue-full', code: WIRE_ERROR_QUEUE_FULL, task_id: taskId, team, delivered: false, task_status: 'TASK_STATE_FAILED', next: QUEUE_FULL_NEXT })
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
    res.end(payload)
    return true
  }
}
