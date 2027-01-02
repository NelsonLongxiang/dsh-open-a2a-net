/** The capability a Pi seat declares on its own signed card (inside the signed core, so no one else can add it). */
export declare const PI_SEAT_CAPABILITY = "piSeat";
/** The platform tag a Pi seat's member row carries. */
export declare const PI_PLATFORM = "pi";
/** What the host knows of a CLI deposit held here. */
export interface PiDeposit {
    readonly cardJson: string;
}
/** The deposit card's public key and whether it declares the Pi seat capability. */
export declare function piCardOf(cardJson: string): {
    key?: string;
    piSeat: boolean;
};
/**
 * P1/P2: whether a CLI handle may join a team canvas as a Pi seat, and the key to pin. Only a live deposit on this host
 * counts (the team host is the seat's home; another home is not supported in this version).
 * @param handle - the CLI handle being added.
 * @param deposit - its deposit on this host, if any.
 * @returns the key to pin, or why it is refused.
 */
export declare function piSeatAdmission(handle: string, deposit: PiDeposit | undefined): {
    ok: true;
    key: string;
} | {
    ok: false;
    error: string;
};
/**
 * P3: whether a mailbox delivery to a Pi seat may go ahead — its deposit is still here and still under the pinned key.
 * A lapsed, removed or re-keyed seat gets nothing (the executor records the failed delivery); a re-keyed seat must be
 * added to the canvas again by the owner to pin the new key.
 */
export declare function piDeliverable(deposit: PiDeposit | undefined, pinnedKey: string): boolean;
/** P3: the Pi variant of a member card: how to answer is a CLI command, not the `a2a_ticket_report` model tool. */
export declare function piCardText(text: string, kind: 'assign' | 'input' | 'stop', ticketId: string): string;
