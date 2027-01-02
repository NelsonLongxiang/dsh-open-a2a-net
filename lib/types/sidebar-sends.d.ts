/** One step back from the team: an acknowledgement, progress, a question, the result, or (`note`) what a team said beside its one receipt. */
export interface SidebarReturn {
    readonly at: string;
    readonly from: string;
    readonly disposition: string;
    readonly outcome?: string;
    readonly summary: string;
    readonly question?: string;
    /** False when the ledger did not take it, and it is not known to be from the one who has that work. */
    readonly settled: boolean;
}
export interface SidebarSend {
    readonly taskId: string;
    /** The session whose tab it was sent from; empty for the workbench's. */
    readonly session: string;
    /** The address the request went out as, and so the address its receipts come back to. */
    readonly sender: string;
    readonly address: string;
    /** Who has it: the member of that team that got it, when that is known here, or whom the ledger named when the last word came. */
    to?: string;
    readonly brief: string;
    readonly at: string;
    /** The last answer that counts, the last note, the last word in between that counts, the last that does not count; {@link SidebarSends.put} says what a new one takes the place of. */
    returns: SidebarReturn[];
    /** The ledger had a row for it when it went out: once that is gone, nothing is awaited any more. A mailbox that only polls gets none. */
    readonly owed?: true;
    /** Set by the result receipt; until then the request is open. */
    ended?: true;
}
/** Stands for the session of what the owner said to several of a team: it is on no page of these, has a limit of its own, and nothing of what was answered is kept here. */
export declare const TO_SEVERAL = "team/say";
/** The text up to `max` characters; one that is cut ends in `…`. */
export declare const cut: (text: string, max: number) => string;
export declare class SidebarSends {
    private readonly file;
    private readonly now;
    private rows;
    constructor(file: string | undefined, now?: () => number);
    /** Book one request that went out; the expired fall off, then the oldest, those that were answered first. */
    register(send: {
        taskId: string;
        session: string;
        sender: string;
        address: string;
        to?: string | undefined;
        text: string;
        owed?: boolean;
    }): void;
    /**
     * Take a receipt addressed to `team` when it answers a request sent from the tab as that team; false leaves the message
     * to its ordinary delivery. Only a receipt is taken: anything else the team sends reaches the session as before.
     * @param settled - whether it counts as from the one who has that work.
     * @param holder - who has that work now, when that is known: it may have been handed on.
     */
    take(team: string, message: string, from: string, settled: boolean, holder?: string): boolean;
    /** Put what the team that has this work says beside its one receipt: a result while its ticket stays open, a correction. */
    note(row: SidebarSend, text: string): void;
    private put;
    /** Whether {@link take} would take this receipt, without recording anything. */
    claims(team: string, message: string): boolean;
    /** The request that a receipt addressed to `team` answers. */
    find(team: string, message: string): SidebarSend | undefined;
    /** What was sent from one session's tab, or (empty) from the workbench, newest first. */
    of(session: string): readonly SidebarSend[];
    private prune;
    private save;
}
