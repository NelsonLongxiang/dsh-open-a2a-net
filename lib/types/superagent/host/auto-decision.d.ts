/**
 * #888 D5 phase two: the host's automatic decision on a ticket's question card, as the ticket sees it.
 *
 * The vendored engine stays byte for byte upstream, so there is no new input kind: like the observer's answer
 * (observer-decisions.ts) this is the engine's existing non-authorizing `note` with host-owned metadata. A note is
 * context that asks for nothing and grants nothing: it is not a person's message (`human` is never set), it cannot end the
 * ticket, and it is not an answer the member may cite. The metadata says who decided and that it was not the owner.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/auto-decision
 */
import type { TicketInput } from '../upstream/dsh-superagent/src/core/index.ts';
/** A note the host wrote on a ticket when it took a question card's recommendation on the owner's setting. */
export interface HostAutoDecisionNote extends Extract<TicketInput, {
    kind: 'note';
}> {
    readonly author: 'host';
    readonly hostAutoDecision: {
        readonly cardId: string;
        readonly option: string;
        readonly minutes: number;
        readonly human: false;
    };
}
export declare function hostAutoDecisionNote(deliveryId: string, cardId: string, option: string, minutes: number, at: string): HostAutoDecisionNote;
