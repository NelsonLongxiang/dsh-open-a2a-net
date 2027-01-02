import { pendingMessage } from "./followup-admission.js";
import { sessionEventsView } from "./session-events.js";
import { readSeatStatus } from "./user-sessions.js";
/** Id prefix of the follow-ups `FollowupDelivery` queues. */
export const FOLLOWUP_ID_PREFIX = 'a2a-followup-';
/** Maximum automatic resumes per message across restarts before leaving it parked for a person. */
export const MAX_INTERRUPTED_RESUMES = 2;
/**
 * The A2A follow-ups queued for one Agent's next turn, in queue order.
 * @param agent - the live Agent.
 * @returns the queued follow-ups; empty when the inbox cannot be read.
 */
export function queuedFollowups(agent) {
    let queue;
    try {
        queue = agent.inbox?.nextTurn;
    }
    catch {
        // An inbox accessor that throws reads as an unknown queue: nothing is reported for it.
        return [];
    }
    if (!Array.isArray(queue))
        return [];
    return queue.filter(message => String(message?.id ?? '').startsWith(FOLLOWUP_ID_PREFIX));
}
/** Tracks how long each follow-up has stayed queued on an idle Agent. */
export class ParkedFollowups {
    graceMs;
    now;
    seen = new Map();
    /**
     * @param graceMs - how long an entry must stay queued on an idle Agent before it is reported.
     * @param now - the clock.
     */
    constructor(graceMs, now = Date.now) {
        this.graceMs = graceMs;
        this.now = now;
    }
    /**
     * Observe the live Agents and return the follow-ups parked for at least the grace period.
     * An entry counts from the first observation that finds it queued on an idle Agent. A running
     * Agent, a consumed entry or an Agent that is no longer live forgets it.
     * @param agents - the live Agents by session id.
     * @returns the parked follow-ups, oldest observation first within each session.
     */
    observe(agents) {
        const now = this.now();
        const grace = Math.max(0, this.graceMs());
        const rows = [];
        for (const id of [...this.seen.keys()]) {
            if (!agents.has(id))
                this.seen.delete(id);
        }
        for (const [id, agent] of agents) {
            const queued = readSeatStatus(agent) === 'idle' ? queuedFollowups(agent) : [];
            if (queued.length === 0) {
                this.seen.delete(id);
                continue;
            }
            const before = this.seen.get(id);
            const after = new Map();
            for (const message of queued) {
                const messageId = String(message.id);
                const since = before?.get(messageId) ?? now;
                after.set(messageId, since);
                if (now - since < grace)
                    continue;
                const taskId = message.source?.taskId;
                rows.push({ sessionId: id, messageId, ...(typeof taskId === 'string' ? { taskId } : {}), since: new Date(since).toISOString() });
            }
            this.seen.set(id, after);
        }
        return rows;
    }
}
/**
 * Low-level wake for an idle Agent whose next-turn queue is non-empty: takes out the
 * last next-turn entry and queues it again with its own id, content and source so the
 * queue keeps its exact order and the waking insertion starts a turn. On throw, restores
 * the entry at the end without waking.
 */
function wakeQueuedTurn(agent, taint) {
    if (readSeatStatus(agent) !== 'idle') {
        return { ok: false, code: 'running', error: 'the session is running; its driver takes the queued follow-ups itself' };
    }
    const inbox = agent.inbox;
    if (!Array.isArray(inbox?.nextTurn) || typeof inbox.remove !== 'function' || typeof inbox.append !== 'function' || typeof agent.followup !== 'function') {
        return { ok: false, code: 'inbox-unavailable', error: 'the host does not expose the session queue this needs' };
    }
    const queue = inbox.nextTurn;
    if (queue.length === 0)
        return { ok: true, woken: false };
    const last = queue[queue.length - 1];
    taint?.();
    if (!inbox.remove(last.id)) {
        return { ok: false, code: 'requeue-failed', error: 'the last queued entry was taken while this ran; read the state again' };
    }
    try {
        agent.followup(last);
    }
    catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        try {
            if (!pendingMessage(agent, String(last.id)))
                inbox.append('next-turn', last);
        }
        catch (restore) {
            return { ok: false, code: 'requeue-failed', error: `${cause}; putting entry ${String(last.id)} back also failed: ${restore instanceof Error ? restore.message : String(restore)}` };
        }
        return { ok: false, code: 'requeue-failed', error: cause };
    }
    return { ok: true, woken: true };
}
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
export function resumeParkedFollowups(agent, taint) {
    if (readSeatStatus(agent) !== 'idle') {
        return { ok: false, code: 'running', error: 'the session is running; its driver takes the queued follow-ups itself' };
    }
    const inbox = agent.inbox;
    if (!Array.isArray(inbox?.nextTurn) || typeof inbox.remove !== 'function' || typeof inbox.append !== 'function' || typeof agent.followup !== 'function') {
        return { ok: false, code: 'inbox-unavailable', error: 'the host does not expose the session queue this needs' };
    }
    const parked = queuedFollowups(agent).map(message => String(message.id));
    if (parked.length === 0)
        return { ok: true, woken: false, parked };
    const woke = wakeQueuedTurn(agent, taint);
    return woke.ok ? { ok: true, woken: woke.woken, parked } : woke;
}
const isRecord = (v) => v !== null && typeof v === 'object';
const isRelayMessage = (message) => {
    const id = String(message?.id ?? '');
    const kind = message?.source?.kind;
    return id.startsWith(FOLLOWUP_ID_PREFIX) || kind === 'a2a-relay';
};
const isGoalMessage = (message) => message?.source?.kind === 'goal';
function scanInterruptedClaims(events) {
    const queues = { 'next-turn': [], 'next-step': [] };
    let pending = [];
    let lastTurnEnded = false;
    let lastEligibleReason = false;
    let lastReturned = [];
    const interruptedCounts = new Map();
    for (let i = 0; i < events.length; i += 1) {
        const ev = events.at(i);
        if (!isRecord(ev) || typeof ev.type !== 'string')
            continue;
        const data = isRecord(ev.data) ? ev.data : undefined;
        switch (ev.type) {
            case 'agent/inbox/spliced': {
                if (data === undefined)
                    break;
                const target = data.target === 'next-turn' || data.target === 'next-step' ? data.target : undefined;
                if (target === undefined)
                    break;
                const queue = queues[target];
                const rawStart = typeof data.start === 'number' && Number.isFinite(data.start) ? Math.trunc(data.start) : queue.length;
                const start = rawStart < 0 ? Math.max(queue.length + rawStart, 0) : Math.min(rawStart, queue.length);
                const rawDel = typeof data.removedCount === 'number' && Number.isFinite(data.removedCount) ? Math.trunc(data.removedCount) : 0;
                const del = Math.min(Math.max(rawDel, 0), queue.length - start);
                const inserted = Array.isArray(data.inserted)
                    ? data.inserted.flatMap(item => isRecord(item) && typeof item.id === 'string' ? [item.id] : [])
                    : [];
                const removed = queue.splice(start, del, ...inserted);
                if (removed.length > 0) {
                    if (data.outcome !== 'canceled') {
                        pending.push(...removed);
                    }
                    else {
                        const discarded = new Set(removed);
                        for (const id of inserted)
                            discarded.delete(id);
                        pending = pending.filter(id => !discarded.has(id));
                    }
                }
                break;
            }
            case 'step/start':
                pending = [];
                break;
            case 'session/end-seed':
                if (data?.inherited === true)
                    pending = [];
                break;
            case 'turn/start':
                lastTurnEnded = false;
                lastEligibleReason = false;
                lastReturned = [];
                break;
            case 'turn/end': {
                const reason = isRecord(data?.reason) ? data.reason : undefined;
                const kind = reason?.kind;
                const by = isRecord(reason?.reason) ? reason.reason.kind : undefined;
                const eligible = kind === 'interrupted' || (kind === 'aborted' && by === 'disposed');
                lastTurnEnded = true;
                if (eligible && pending.length > 0) {
                    for (const id of pending)
                        interruptedCounts.set(id, (interruptedCounts.get(id) ?? 0) + 1);
                    lastEligibleReason = true;
                    lastReturned = [...pending];
                }
                else {
                    lastEligibleReason = false;
                    lastReturned = [];
                }
                pending = [];
                break;
            }
            default:
                break;
        }
    }
    return { hadInterruptedReturn: lastTurnEnded && lastEligibleReason && lastReturned.length > 0, lastReturned, interruptedCounts };
}
function classifyReturnedBatch(scan, nextTurn) {
    if (!scan.hadInterruptedReturn || nextTurn.length === 0) {
        return { eligible: [], exhausted: [], needsTaint: false, maxAttempts: 0 };
    }
    const returnedSet = new Set(scan.lastReturned);
    const matched = nextTurn.filter(message => returnedSet.has(String(message?.id ?? '')) && !isGoalMessage(message));
    if (matched.length === 0)
        return { eligible: [], exhausted: [], needsTaint: false, maxAttempts: 0 };
    const eligible = [];
    const exhausted = [];
    let needsTaint = false;
    let maxAttempts = 0;
    for (const message of matched) {
        const id = String(message.id);
        const count = scan.interruptedCounts.get(id) ?? 1;
        if (count > maxAttempts)
            maxAttempts = count;
        if (count <= MAX_INTERRUPTED_RESUMES) {
            eligible.push(id);
            if (isRelayMessage(message))
                needsTaint = true;
        }
        else {
            exhausted.push(id);
        }
    }
    return { eligible, exhausted, needsTaint, maxAttempts };
}
/**
 * Replay the durable inbox splice & turn-boundary history (matching DSH's `inboxProjectionDefinition`)
 * to identify messages that were claimed by the latest turn before `step/start`, ended in `interrupted`
 * or `aborted/disposed`, and are still waiting in `nextTurn`. Also counts how many times each message id
 * was claimed and interrupted/disposed across the full log (persists across host restarts).
 */
export function interruptedReturnedBatch(events, nextTurn) {
    return classifyReturnedBatch(scanInterruptedClaims(events), nextTurn);
}
/**
 * Puts words back into a session's queue, behind what waits there, and begins a turn with them when it is at rest.
 * @param wake - whether to begin one; what is not woken for waits there as said.
 */
export function putBack(agent, messages, wake, taint) {
    for (const message of messages)
        if (!pendingMessage(agent, String(message.id)))
            agent.inbox.append('next-turn', message);
    if (!wake || readSeatStatus(agent) !== 'idle')
        return;
    const woke = wakeQueuedTurn(agent, messages.some(isRelayMessage) ? taint : undefined);
    if (!woke.ok && woke.code !== 'running')
        throw new Error(woke.error);
}
/**
 * Resume an idle Agent on load when its last turn ended in `interrupted` or `aborted/disposed`
 * before `step/start` and returned claimed non-goal message(s) to `nextTurn`.
 * Never resumes user-stopped turns, already-parked un-claimed A2A follow-ups, goal rounds,
 * sessions with an armed goal, or a batch where any returned message has exceeded {@link MAX_INTERRUPTED_RESUMES}.
 */
export function resumeInterruptedTurn(agent, opts = {}) {
    if (readSeatStatus(agent) !== 'idle')
        return { ok: true, woken: false, reason: 'running' };
    if (opts.goalRunning === true)
        return { ok: true, woken: false, reason: 'goal-running' };
    const inbox = agent.inbox;
    if (!Array.isArray(inbox?.nextTurn))
        return { ok: true, woken: false, reason: 'none-queued' };
    const nextTurn = inbox.nextTurn;
    if (nextTurn.length === 0)
        return { ok: true, woken: false, reason: 'none-queued' };
    const events = sessionEventsView(agent.session);
    const scan = scanInterruptedClaims(events);
    if (!scan.hadInterruptedReturn)
        return { ok: true, woken: false, reason: 'no-interrupted-return' };
    const { eligible, exhausted, needsTaint, maxAttempts } = classifyReturnedBatch(scan, nextTurn);
    if (exhausted.length > 0)
        return { ok: true, woken: false, reason: 'retry-limit', ids: exhausted };
    if (eligible.length === 0)
        return { ok: true, woken: false, reason: 'none-queued' };
    // Re-check live status right before waking so we never double-wake a session that started running meanwhile.
    if (readSeatStatus(agent) !== 'idle')
        return { ok: true, woken: false, reason: 'running' };
    const woke = wakeQueuedTurn(agent, needsTaint ? opts.taint : undefined);
    if (!woke.ok) {
        if (woke.code === 'running')
            return { ok: true, woken: false, reason: 'running' };
        return { ok: false, code: woke.code, error: woke.error };
    }
    if (!woke.woken)
        return { ok: true, woken: false, reason: 'none-queued' };
    return { ok: true, woken: true, ids: eligible, attempts: maxAttempts };
}
