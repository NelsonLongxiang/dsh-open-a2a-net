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
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { type IndexedEvents } from './session-events.ts';
/** Id prefix of the follow-ups `FollowupDelivery` queues. */
export declare const FOLLOWUP_ID_PREFIX = "a2a-followup-";
/** Maximum automatic resumes per message across restarts before leaving it parked for a person. */
export declare const MAX_INTERRUPTED_RESUMES = 2;
/** One parked follow-up, as the state face reports it. */
export interface ParkedFollowupRow {
    readonly sessionId: string;
    readonly messageId: string;
    /** The A2A task the follow-up delivers, when it carries one. */
    readonly taskId?: string;
    /** When this host first saw the entry queued on the idle Agent (ISO 8601). */
    readonly since: string;
}
/**
 * The A2A follow-ups queued for one Agent's next turn, in queue order.
 * @param agent - the live Agent.
 * @returns the queued follow-ups; empty when the inbox cannot be read.
 */
export declare function queuedFollowups(agent: Agent): readonly UserMessage[];
/** Tracks how long each follow-up has stayed queued on an idle Agent. */
export declare class ParkedFollowups {
    private readonly graceMs;
    private readonly now;
    private readonly seen;
    /**
     * @param graceMs - how long an entry must stay queued on an idle Agent before it is reported.
     * @param now - the clock.
     */
    constructor(graceMs: () => number, now?: () => number);
    /**
     * Observe the live Agents and return the follow-ups parked for at least the grace period.
     * An entry counts from the first observation that finds it queued on an idle Agent. A running
     * Agent, a consumed entry or an Agent that is no longer live forgets it.
     * @param agents - the live Agents by session id.
     * @returns the parked follow-ups, oldest observation first within each session.
     */
    observe(agents: ReadonlyMap<string, Agent>): ParkedFollowupRow[];
}
/** Outcome of waking one Agent for its parked follow-ups. */
export type ResumeOutcome = {
    readonly ok: true;
    readonly woken: boolean;
    readonly parked: readonly string[];
} | {
    readonly ok: false;
    readonly code: 'running' | 'inbox-unavailable' | 'requeue-failed';
    readonly error: string;
};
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
export declare function resumeParkedFollowups(agent: Agent, taint: () => void): ResumeOutcome;
/** Result of inspecting a session's event history for messages returned by an interrupted or disposed turn before `step/start`. */
export interface InterruptedBatch {
    /** Message ids in `nextTurn` eligible for automatic resume (returned by the last interrupted/disposed turn, non-goal, within retry cap). */
    readonly eligible: readonly string[];
    /** Returned non-goal message ids in `nextTurn` that already exceeded {@link MAX_INTERRUPTED_RESUMES}. */
    readonly exhausted: readonly string[];
    /** Whether any eligible returned message carries A2A relay input (requires relay lineage taint). */
    readonly needsTaint: boolean;
    /** Highest interrupted-claim count among returned non-goal messages currently in `nextTurn`. */
    readonly maxAttempts: number;
    /** True when the latest `turn/end` was an eligible `interrupted` or `aborted/disposed` turn with claimed messages before `step/start`. */
    readonly hadInterruptedReturn?: boolean;
}
/**
 * Replay the durable inbox splice & turn-boundary history (matching DSH's `inboxProjectionDefinition`)
 * to identify messages that were claimed by the latest turn before `step/start`, ended in `interrupted`
 * or `aborted/disposed`, and are still waiting in `nextTurn`. Also counts how many times each message id
 * was claimed and interrupted/disposed across the full log (persists across host restarts).
 */
export declare function interruptedReturnedBatch(events: IndexedEvents, nextTurn: readonly UserMessage[]): InterruptedBatch;
/**
 * Puts words back into a session's queue, behind what waits there, and begins a turn with them when it is at rest.
 * @param wake - whether to begin one; what is not woken for waits there as said.
 */
export declare function putBack(agent: Agent, messages: readonly UserMessage[], wake: boolean, taint?: () => void): void;
/** Outcome of checking and optionally resuming a session whose last turn ended before `step/start`. */
export type InterruptedResumeOutcome = {
    readonly ok: true;
    readonly woken: true;
    readonly ids: readonly string[];
    readonly attempts: number;
} | {
    readonly ok: true;
    readonly woken: false;
    readonly reason: 'running' | 'goal-running' | 'no-interrupted-return' | 'none-queued' | 'retry-limit';
    readonly ids?: readonly string[];
} | {
    readonly ok: false;
    readonly code: 'inbox-unavailable' | 'requeue-failed';
    readonly error: string;
};
/**
 * Resume an idle Agent on load when its last turn ended in `interrupted` or `aborted/disposed`
 * before `step/start` and returned claimed non-goal message(s) to `nextTurn`.
 * Never resumes user-stopped turns, already-parked un-claimed A2A follow-ups, goal rounds,
 * sessions with an armed goal, or a batch where any returned message has exceeded {@link MAX_INTERRUPTED_RESUMES}.
 */
export declare function resumeInterruptedTurn(agent: Agent, opts?: {
    readonly taint?: () => void;
    readonly goalRunning?: boolean;
}): InterruptedResumeOutcome;
