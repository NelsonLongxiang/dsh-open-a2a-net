import type { Engine, Ticket, Trigger } from '../upstream/dsh-superagent/src/core/index.ts';
import { DISPATCH_PREFIX, ID_MAX, DIRECT_HEADER, parseDispatch, type DispatchLine } from '../../dispatch.ts';
export { DISPATCH_PREFIX, ID_MAX, DIRECT_HEADER, parseDispatch };
export type { DispatchLine };
export declare const NAMED_CAPABILITY = "directedSeats";
export declare const REWORK_CAPABILITY = "reworkReturns";
export declare const WAIT = "\u7B49";
export declare const SWAP = "\u6362\u4EBA";
/** How long a seat that left keeps its id (a dispatch naming it then gets the question, not an unknown name). */
export declare const SEAT_LEFT_KEEP_MS: number;
/**
 * The option a requester's answer picks, read from the answer itself: under the network's header, a JSON envelope's
 * `answer.text` (the market's workbench event) or `text`, else the message's first line. 「换人」 is checked first; a
 * name or another field that merely contains 「等」 elsewhere in the envelope is not read.
 */
export declare function answerChoice(delivered: string): typeof WAIT | typeof SWAP | undefined;
export interface NamedDeps {
    readonly path: string;
    readonly engine: Pick<Engine, 'report' | 'reply' | 'assignmentStarted' | 'retryTicket' | 'decide'>;
    readonly ticket: (id: string) => Ticket | undefined;
    readonly tickets: () => readonly Ticket[];
    readonly trigger: (id: string) => Trigger | undefined;
    readonly pool: () => readonly string[];
    /** Identity seats include observers; work dispatch still uses pool only. */
    readonly identityPool?: () => readonly string[];
    /** The team's router: it has a seat too (the roster names it), but a dispatch never makes it the worker. */
    readonly router?: () => string | undefined;
    /** Whether a member can take work now: a local session that is loaded, or a member on another host. */
    readonly loaded: (member: string) => boolean;
    readonly resolveMember: (value: string) => string | undefined;
    readonly memberName: (member: string) => string;
    /** Whether an A2A caller's pinned, verified card declares a capability. */
    readonly declares: (caller: string, capability: string) => boolean;
    readonly setMember: (ticketId: string, member: string) => void;
    readonly clearMember: (ticketId: string) => void;
    /** #1268: called after a seat moves from one member session to its replacement so queued/restarted affinity follows the seat. */
    readonly onSeatMoved?: (previousMember: string, nextMember: string) => void;
    readonly lastMemberOf: (ticketId: string) => string | undefined;
    readonly fileQuestion: (ticketId: string, question: string) => void;
    readonly profiled: () => boolean;
    readonly tellRouter: (text: string) => void;
    readonly now: () => string;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
}
export declare class NamedDispatch {
    private readonly d;
    private data;
    private lineageReadable;
    constructor(d: NamedDeps);
    private save;
    /** Every member in the pool has a seat; a seat whose member left is marked, and forgotten after SEAT_LEFT_KEEP_MS. */
    syncSeats(): void;
    /** A member's seat id. */
    /** The session a seat stands for now (in the pool, not left), or undefined. */
    memberOfSeat(seatId: string): string | undefined;
    seatIdOf(member: string): string | undefined;
    /**
     * #1268: follow `move-seat` replacements from a departed/seatless prior member session to the current holder of that seat.
     * Returns `undefined` when `member` currently holds an active seat of its own, was never moved, or the seat no longer exists.
     */
    successorOf(member: string): string | undefined;
    /** The owner moves a seat to another member of the team (a replaced session keeps the seat). */
    moveSeat(from: string, to: string): {
        ok: true;
        seatId: string;
    } | {
        ok: false;
        error: string;
    };
    /** What a `for` names: a seat id first, then a handle or name. `member` is undefined when it is not on the team now. */
    private resolve;
    /** The trigger's dispatch line, when its caller is believed for `capability`. */
    believed(trigger: Trigger | undefined, capability: string): DispatchLine | undefined;
    /** The seat a candidate's request names (the first believed one), for the router's accept. */
    namedIn(triggerIds: readonly string[]): string | undefined;
    /** The line the router reads on a candidate that names a seat. */
    cardLines(triggerIds: readonly string[]): string[];
    /** Whether a ticket came from a named dispatch. */
    isNamed(ticketId: string): boolean;
    /** Only host-accepted rework returns have ancestry; titles alone never join deliveries. */
    reworkLink(ticketId: string): {
        previous: string;
        event: string;
    } | undefined;
    /** A named ticket's seat, for its parts (ruling c). */
    namedOf(ticketId: string): string | undefined;
    /** A ticket accepted from a named dispatch: named for the seat when it can take work, else held with a question. */
    accepted(ticketId: string, wanted: string): void;
    /** Whether a ticket is held from members waiting on its named seat. */
    held(ticketId: string): boolean;
    private hold;
    /** The question back to the requester: marks the held ticket's assignment started and reports blocked on it. */
    private ask;
    /** The requester's answer, attached to a held ticket by the light path: 「换人」 drops the naming, 「等」 keeps waiting. */
    answered(ticketId: string, text: string): void;
    /** The router named a member for a ticket waiting for its choice: the hold ends. */
    assigned(ticketId: string): void;
    private clearQuestion;
    private retry;
    /** Named tickets whose seat left the team: held with the question (the router is not asked to choose). */
    seatsLeft(orphaned: readonly string[]): string[];
    /** One pass: a held ticket whose seat can take work again goes to it; a question not asked yet is asked. */
    tick(): void;
    /**
     * A believed rework return, accepted at once as a new ticket (N5). Returns whether the host took it: then the router is
     * not asked, and the light path does not attach it anywhere.
     */
    rework(triggerId: string): boolean;
}
