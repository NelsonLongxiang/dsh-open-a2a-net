/**
 * T5-B: the two reads between this plugin and dsh-prompt-templates' wrap-up self-check, kept apart from the wiring so
 * they can be tested on their own (#765 review M6, M7).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/self-check-read
 */
export type SelfCheckRead = ReadonlyArray<{
    kind: string;
    conclusion: string | null;
    deadline: string | null;
    at: string;
}>;
/** One session's self-check log from the prompt-templates service; undefined when the service is absent or its check is off. */
export declare function readSelfChecks(svc: unknown, sessionId: string): SelfCheckRead | undefined;
/** What the prompt-templates service says of one seat for the observer's summary (#931 R1e); each part absent when unread. */
export interface SeatNotes {
    readonly lessons?: {
        readonly right: number;
        readonly wrong: number;
    };
    readonly templates?: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
    }>;
    readonly interventions?: ReadonlyArray<{
        readonly at: string;
        readonly source: string;
        readonly template: string;
    }>;
}
/**
 * Read through the plugin's own in-host service, so no route and no credential is involved. Metadata only: lesson counts,
 * the cards the seat has switched on, and which card went in when. A part the plugin lacks or fails on is left out.
 */
export declare function readSeatNotes(svc: unknown, sessionId: string): SeatNotes;
/**
 * Whether any team on this host holds an open ticket for the session (undefined when the host runs no superagent team).
 * Any plugin on the same host can ask, about any session, across this host's teams; the answer is a yes or no, never the
 * ticket.
 */
export declare function holdsOpenTicket(teams: ReadonlyArray<{
    executor: {
        bindingOf: (member: string) => unknown;
    };
}> | undefined, sessionId: string): boolean | undefined;
