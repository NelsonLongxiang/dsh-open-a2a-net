/**
 * #1270: one Thread may carry several tickets. Upstream hands a person's message to every one of them, which resumes the
 * ended ones even while another is open, or while the message names a different ticket. The vendored engine is not edited:
 * for the length of one intake the tickets that should not get the message are left out of its Threads' subscriptions.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/thread-routing
 */
import { Engine, type Decision, type EngineOptions, type Outcome, type ReceiveResult, type Strength, type Ticket, type Trigger } from '../upstream/dsh-superagent/src/core/index.ts';
import type { JsonRepositories } from './store.ts';
/** The tickets that take messages from a Thread of this Trigger as their own: subscribed, not for context only. */
export declare function threadTickets(trigger: Pick<Trigger, 'threads'>, store: JsonRepositories): Ticket[];
/** The one ticket among these that the message's first line names, or undefined when it names none or several. */
export declare function namedTicket(text: string, tickets: readonly Ticket[]): Ticket | undefined;
/**
 * The tickets a person's message skips on its Threads: all but the one it names; naming none, the ended ones when an open
 * one can take it. Only ended tickets left: upstream's rule decides whether they resume.
 */
export declare function skippedTickets(trigger: Pick<Trigger, 'human' | 'threads' | 'text'>, store: JsonRepositories): ReadonlySet<string>;
/** Host routing rules for intake and for decisions that name a specific request. */
export declare class ThreadRoutedEngine extends Engine {
    private readonly routingOptions;
    private readonly threadStore;
    constructor(routingOptions: EngineOptions, threadStore: JsonRepositories);
    receive(trigger: Trigger): ReceiveResult;
    /** Route each request under its own authority, even when its assessor saw several together. */
    requestStrength(triggerId: string): Strength | undefined;
    /**
     * #1519: ignore one Trigger by itself. A shared Eval that holds it keeps only it, and the other Triggers go back on the
     * Thread in order to wait for an Eval of their own, as {@link decideRequest} does for an accept. An ignore needs no
     * strength or basis, so the gate is not asked for an Eval that holds the Trigger; one only queued is decided through the
     * gate, which may refuse it. An Eval under an older Policy is narrowed too, so the `unavailable` record `decide` makes for
     * it names only this Trigger: it goes back on the Thread ahead of the others, and the next call, after a pass, ignores it.
     * The decision's audit says the host made it (#1555): an inferred candidate's ignore without one reads as taken from its
     * card (`ignoredFromCard`).
     */
    ignoreRequest(triggerId: string, reason: string): Decision;
    /** Finish only the addressed Trigger of a shared Eval and put the other Triggers back in order. */
    decideRequest(triggerId: string, outcome: Outcome): Decision;
}
/** Why an ended ticket was resumed, as the note written on it. */
export declare function reopenedNote(ticketId: string, trigger: Trigger, store: JsonRepositories): string;
