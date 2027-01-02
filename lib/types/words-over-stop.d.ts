/**
 * Words that waited for a session when its host was stopped in the normal way. The host gives up every queue then (`cancel` with `disposed`), and a
 * new start finds it empty, though the log still has the words and the row by which they were taken out. What a person took back stands there in the
 * same way, so the numbers of those that waited are noted when the host is told to stop, before the first session ends.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/words-over-stop
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { IndexedEvents } from './session-events.ts';
/** What is kept of one session from a stop until its words are back in its queue. */
export interface WaitedAtStop {
    /** When the host was told to stop, in milliseconds; of several stops the last. */
    readonly at: number;
    /** Whether the session was at work then. One at rest had its words waiting for a person. */
    readonly ran: boolean;
    /** The number of each message that waited, and when it was noted. */
    readonly words: Readonly<Record<string, number>>;
}
export declare function readWaitedAtStop(value: unknown): WaitedAtStop | undefined;
/**
 * What to keep of a session when the host is told to stop: everything that waits for it, and what it has just taken. What an earlier stop noted and
 * nobody has put back yet stays noted.
 * @param ofRun - whether a message is what a ticket says to its member: a team gives the ticket out anew after a restart.
 */
export declare function noteAtStop(session: {
    readonly ran: boolean;
    readonly queued: readonly UserMessage[];
    readonly events: IndexedEvents;
}, earlier: WaitedAtStop | undefined, at: number, ofRun: (id: string) => boolean): WaitedAtStop | undefined;
/** What a session at work has taken for a step that has not begun. The log is read from its end: only when there is such a step is all of it gone through. */
export declare function takenNotBegun(events: IndexedEvents): readonly UserMessage[];
/**
 * @param events - the log of a session.
 * @param noted - the numbers of what waited when its host was told to stop, and when that was.
 * @returns those of them that the host gave up and that have not been put back since, in the order in which the session would have heard them, without
 *   what a goal says to itself; and whether one of them begins a turn: what the host itself lays beside the next step does not.
 */
export declare function givenUpAtStop(events: IndexedEvents, noted: Readonly<Record<string, number>>): {
    readonly words: readonly UserMessage[];
    readonly begins: boolean;
};
