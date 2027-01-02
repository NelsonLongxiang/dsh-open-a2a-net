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
import type { ServerResponse } from 'node:http';
import type { IdempotencyStore } from './idempotency-store.ts';
import { type TaskDelegation } from './task-delegation.ts';
export declare const WIRE_ERROR_QUEUE_FULL = -32009;
export declare const DEFAULT_TARGET_QUEUE_CAP = 3;
/** The ledger fields the count reads. */
export interface QueueRow {
    readonly taskId?: string;
    readonly auth?: {
        readonly caller: string;
    };
    readonly sender?: {
        readonly id: string;
        readonly kind?: string;
    };
    readonly team: string;
    readonly peer: string;
    readonly startedAt?: number;
    readonly status: string;
    readonly direction?: string;
    readonly receiptExpected?: boolean;
    readonly answeredAt?: number;
    /** Its target acknowledged it: owed until the result, but no longer queued. */
    readonly acknowledgedAt?: number;
    readonly deliveredTo?: string;
    readonly delegations?: readonly TaskDelegation[];
    /** The seat that is handing it on, until it has arrived. */
    readonly handedBy?: string;
}
/** How many tasks are queued for `team` ({@link queueOf}). */
export declare function queuedFor(rows: readonly QueueRow[], team: string, takers?: ReadonlySet<string>): number;
/** Whether `me` sent this task: by who is noted as its sender, for several sessions may speak under the name of their host; by the name it came under only where nobody is noted. */
export declare const sentBy: (row: Pick<QueueRow, "auth" | "sender">, me: string | undefined) => boolean;
/** The refusal text when `team`'s queue is full, else undefined. `cap <= 0` disables the guard. With no `takers` there is
 * nobody here to wait for: the caller goes on to say so. */
export declare function queueFullRefusal(rows: readonly QueueRow[], team: string, message: string, cap: number, mailbox: boolean, ownTask: (taskId: string) => boolean, takers?: ReadonlySet<string>, who?: {
    readonly me?: string | undefined;
    readonly here?: boolean;
}): string | undefined;
/** #282 S1: the one next step for a full target queue. */
export declare const QUEUE_FULL_NEXT = "wait for a receipt from the target after it reconciles its outstanding tasks (a2a-net inbox / a2a_tasks), then send again with a new task id (a task you hand on keeps its own); do not resend in a loop";
/** Wire-face adapter in the flood guard's shape: a refused fresh key is FAILED, not stranded pending. */
export declare function createQueueGuard(rows: () => readonly QueueRow[], cap: () => number, ownTask: (taskId: string) => boolean, outcomes: Pick<IdempotencyStore, 'recordOutcome'>, recordActivity: (dir: 'in' | 'out', team: string, peer: string, ok: boolean) => void, reminder?: (taskId: string) => Record<string, unknown>, capacity?: () => boolean, capacityRefusal?: () => string, takers?: (team: string) => ReadonlySet<string> | undefined): (caller: string, message: string, team: string, taskId: string, mailbox: boolean, res: ServerResponse) => boolean;
