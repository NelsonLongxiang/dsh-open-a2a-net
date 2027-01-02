import { parseReceipt } from "./receipt.js";
import { activeDelegationHolder } from "./task-delegation.js";
export const WIRE_ERROR_QUEUE_FULL = -32009;
export const DEFAULT_TARGET_QUEUE_CAP = 3;
/** The receipt-owing tasks this host holds pending and unanswered for `team`, each with the seat that holds it now: one that
 * was handed on is its new holder's, and on its way there it is both's, for it comes back if nobody takes it. `takers` are
 * the seats that can take what the team is sent. What anybody else still holds of a canvas (the sender, a member who is
 * archived or left) is no queue of theirs. */
function queueOf(rows, team, takers) {
    return rows.filter(row => {
        if (row.status !== 'pending' || row.receiptExpected === false || row.answeredAt !== undefined || row.acknowledgedAt !== undefined || (row.direction !== 'inbound' && row.peer !== 'local'))
            return false;
        return [activeDelegationHolder(row).holder, row.handedBy].some(seat => seat !== undefined && (seat === team || (row.team === team && (takers === undefined || takers.has(seat)))));
    });
}
/** How many tasks are queued for `team` ({@link queueOf}). */
export function queuedFor(rows, team, takers) {
    return queueOf(rows, team, takers).length;
}
/** Whether `me` sent this task: by who is noted as its sender, for several sessions may speak under the name of their host; by the name it came under only where nobody is noted. */
export const sentBy = (row, me) => me !== undefined && (row.sender?.id ?? row.auth?.caller) === me;
/** What is in the way, the oldest first: `who` is told which are its own, and who sent the others when it is on this host; to another host only how old they are. */
function inTheWay(rows, { me, here, now }) {
    const age = (row) => row.startedAt === undefined ? '' : `, ${String(Math.max(0, Math.floor((now - row.startedAt) / 60_000)))} min`;
    const mine = rows.some(row => sentBy(row, me) && row.taskId !== undefined);
    const named = [...rows].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).slice(0, 10).map(row => sentBy(row, me) ? `${row.taskId ?? 'one'} (yours${age(row)})` : `${here ? row.taskId ?? 'one' : 'one'} (from ${here ? row.sender?.id ?? row.auth?.caller ?? 'somebody else' : 'somebody else'}${age(row)})`);
    return ` In the way: ${named.join('; ')}.${mine ? ' One of yours that is no longer needed, or that this one replaces: take it back with `a2a-net task cancel <task_id>`, and its place is free.' : ''}`;
}
/** The refusal text when `team`'s queue is full, else undefined. `cap <= 0` disables the guard. With no `takers` there is
 * nobody here to wait for: the caller goes on to say so. */
export function queueFullRefusal(rows, team, message, cap, mailbox, ownTask, takers, who = {}) {
    // A config without the key (old patch layer, test harness) gets the shipped default, not "no cap".
    const limit = typeof cap === 'number' && Number.isFinite(cap) ? cap : DEFAULT_TARGET_QUEUE_CAP;
    if (limit <= 0 || mailbox || takers?.size === 0)
        return undefined;
    const receipt = parseReceipt(message);
    if (receipt !== null && receipt.taskId !== '' && ownTask(receipt.taskId))
        return undefined;
    const held = queueOf(rows, team, takers), queued = held.length;
    if (queued < limit)
        return undefined;
    return `target-queue-full (gh#224): "${team}" already has ${String(queued)} task(s) not yet answered by the target (cap ${String(limit)}) — nothing was delivered.${inTheWay(held, { me: who.me, here: who.here === true, now: Date.now() })} Wait for a receipt from it (a2a inbox / a2a_tasks), or send again later with a NEW task id (this one is recorded as failed); do not resend in a loop. A task you hand on keeps its id, and stays yours until it is taken: hand it on again later, or to another member. A task that never gets a receipt turns dead after taskStaleTtlMs and stops counting.`;
}
/** #282 S1: the one next step for a full target queue. */
export const QUEUE_FULL_NEXT = 'wait for a receipt from the target after it reconciles its outstanding tasks (a2a-net inbox / a2a_tasks), then send again with a new task id (a task you hand on keeps its own); do not resend in a loop';
/** Wire-face adapter in the flood guard's shape: a refused fresh key is FAILED, not stranded pending. */
export function createQueueGuard(rows, cap, ownTask, outcomes, recordActivity, reminder = () => ({}), capacity = () => true, capacityRefusal = () => 'receipt-protected capacity is full; no new work delivered; retained results require reconciliation', takers = () => undefined) {
    return (caller, message, team, taskId, mailbox, res) => {
        const receipt = parseReceipt(message);
        const protectedRefusal = !mailbox && !ownTask(taskId) && !(receipt && ownTask(receipt.taskId)) && !capacity() ? capacityRefusal() : undefined;
        const error = protectedRefusal ?? queueFullRefusal(rows(), team, message, cap(), mailbox, ownTask, takers(team), { me: caller });
        if (error === undefined)
            return false;
        outcomes.recordOutcome(taskId, { status: 'failed', error });
        recordActivity('in', team, caller, false);
        const visible = queueOf(rows(), team, takers(team)).filter(row => sentBy(row, caller)).slice(0, 3).map(row => ({ taskId: row.taskId, ...reminder(row.taskId ?? '') }));
        const payload = JSON.stringify({ occupyingTasks: visible, error, reason: 'target-queue-full', code: WIRE_ERROR_QUEUE_FULL, task_id: taskId, team, delivered: false, task_status: 'TASK_STATE_FAILED', next: QUEUE_FULL_NEXT });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
        res.end(payload);
        return true;
    };
}
