/**
 * superagent-market-progress-roster P1/N2b: progress receipts to an A2A requester between its acknowledgement and its
 * result — where its ticket stands (queued with how many ahead, working, waiting, blocked), who holds it, and the
 * tickets the request became. A step goes out when that view changes, at most one per task per minute (a change to
 * blocked at once), and a change of summary alone at most every ten minutes. Only through the team's host face, which
 * sends a step only to a caller that declares progressReceipts; a task whose caller does not is not tried again.
 */
import { type Ticket } from '../upstream/dsh-superagent/src/core/index.ts';
import type { JsonRepositories } from './store.ts';
import type { A2aSource } from './a2a-source.ts';
import type { ReceiptSeat } from '../a2a-watch.ts';
/** The fastest a task gets a new step, and the fastest a step that changes only its summary goes out. */
export declare const PROGRESS_MIN_MS = 60000;
export declare const PROGRESS_SUMMARY_MS: number;
type State = 'queued' | 'working' | 'waiting' | 'blocked';
interface Sent {
    n: number;
    key: string;
    state: State;
    summary: string;
    at: number;
}
/** A ticket the request became, as the requester sees it. */
export interface ProgressTicket {
    id: string;
    title: string;
    seat?: string;
    state: State | 'ended';
    outcome?: string;
}
export interface ProgressDeps {
    readonly store: JsonRepositories;
    readonly a2a: A2aSource;
    /** Whether progress goes out at all: the A2A Source is on and the team did not turn progress off. */
    readonly on: () => boolean;
    readonly nowMs: () => number;
    readonly seatOf: (ticketId: string) => ReceiptSeat | undefined;
    readonly queueAhead: (ticketId: string) => number | undefined;
    /** Whether the request's formal receipt already went out (no progress after it). */
    readonly answered: (task: string) => boolean;
    /** superagent-split: a part's parent (a part sends no steps of its own) and a parent's parts. */
    readonly parentOf?: (ticketId: string) => string | undefined;
    readonly splitView?: (ticketId: string) => {
        tickets: ProgressTicket[];
    } | undefined;
    readonly load: () => Record<string, Sent> | undefined;
    readonly save: (value: Record<string, Sent>) => void;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
}
/** A live ticket's progress state, or undefined when there is nothing to say (its result is due, or it ended). */
export declare function progressState(ticket: Ticket): State | undefined;
export declare class ProgressReceipts {
    private readonly d;
    private sending;
    private sent;
    /** Tasks whose caller takes no progress (or that cannot carry it): not tried again in this process. */
    private readonly gone;
    constructor(d: ProgressDeps);
    /** One pass: every live ticket's A2A request whose view changed gets its next step. */
    tick(): void;
    /** Keeps the newest records of tasks whose ticket is still open, at most PROGRESS_RECORD_CAP. */
    private prune;
    /** #990: read-only size of the in-memory gone-task set (diagnostics and memory-bound regression tests). */
    goneSize(): number;
}
export {};
