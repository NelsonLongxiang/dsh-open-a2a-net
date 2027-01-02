/**
 * #1281: whether a report's summary speaks of the ticket it is filed on. Asked only about a ready from a seat that took
 * an owner-side prompt outside this ticket while holding it, so it errs towards yes: the ticket's id, one of the numbers
 * the ticket names, or one of the words of its title and scope is enough, and a ticket with nothing to compare is not asked.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/report-subject
 */
/** What a ticket was asked as: its title and scope, and the messages and pull requests that reached it. */
export interface TicketFace {
    readonly named: readonly string[];
    readonly referred: readonly string[];
}
/**
 * Whether `text` plainly names the ticket: its id, or one of the numbers the ticket names. The title's words are not
 * enough here: this also decides whether an owner-side prompt is told it is not the ticket's.
 */
export declare function namesTicket(text: string, ticketId: string, about: TicketFace): boolean;
/** Whether `text` also names a number the ticket does not know: naming the ticket does not make such a line only its own. */
export declare function namesOtherNumbers(text: string, about: TicketFace): boolean;
/**
 * @param summary - the member's own words.
 * @param ticketId - the ticket reported on.
 * @param about - the ticket's face.
 */
export declare function speaksOfTicket(summary: string, ticketId: string, about: TicketFace): boolean;
