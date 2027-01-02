import type { ReportState, Trigger } from '../upstream/dsh-superagent/src/core/index.ts';
interface Dispatch {
    ticketId: string;
    child: string;
    at: string;
    state: 'sent' | 'acknowledged' | 'question' | 'ended';
}
export interface RootDispatchDeps {
    readonly path: string;
    /** Send from the root team's A2A identity; the task id, or undefined when the child is not reachable or not admitted. */
    readonly route: (address: string, text: string, context?: string) => Promise<string | undefined>;
    /** A child team's report on the root ticket (the executor's own path: report, relay to the router, pass). */
    readonly report: (ticketId: string, child: string, state: ReportState, summary: string) => void;
    /** A child team's question on the root ticket: asked of the root's requester with the child's options. */
    readonly ask: (ticketId: string, child: string, question: string, options: readonly string[], recommended: string | undefined) => void;
    /** The answer to a child's question was passed on to the child: the root ticket's question is settled. */
    readonly forwarded?: (ticketId: string) => void;
    /** S5: a child's progress step, as the root ticket's progress (its requester sees it through the root's own steps). */
    readonly progress?: (ticketId: string, summary: string) => void;
    readonly now: () => string;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
}
/** Whether a pool entry is a child team (`<zone>/canvas/<name>@<fp8>`) rather than a session. */
export declare const isChildTeam: (member: string) => boolean;
/** How a child team is named to people and to the root router. */
export declare function childLabel(ref: string): string;
export declare class RootDispatch {
    private readonly d;
    private book;
    constructor(d: RootDispatchDeps);
    private save;
    /** The task a root ticket was sent to a child on (the latest), for a follow-up in the same conversation. */
    private taskOf;
    /** The root tickets each child holds now (for the board and the root router's card). */
    open(): Array<{
        task: string;
        ticketId: string;
        child: string;
        state: Dispatch['state'];
    }>;
    /**
     * The executor gives a root ticket to a child, hands it new input, or stops it: one A2A request to the child's address.
     * An assignment is a new conversation; input and a stop follow in the conversation the assignment started.
     */
    send(child: string, text: string, kind: 'assign' | 'input' | 'stop', ticketId: string): Promise<boolean>;
    /** A receipt in the root team's mailbox: when it answers a task this root sent to a child, the root ticket moves. */
    received(trigger: Trigger): void;
}
export {};
