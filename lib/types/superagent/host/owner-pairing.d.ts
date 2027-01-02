import { type OwnerAction } from './owner-delegate-scope.ts';
/** How long a pairing waits for the owner and for its terminal, in milliseconds (10 minutes). */
export declare const PAIRING_TTL_MS: number;
/** At most this many pairings wait at once on a node. */
export declare const PAIRINGS_PENDING_MAX = 3;
/** Starts one address may make per window, the window, and the maximum distinct addresses tracked per window. */
export declare const PAIRING_STARTS_PER_ADDRESS = 5, PAIRING_START_WINDOW_MS: number, PAIRING_STARTS_MAX = 1024;
/** What the owner sees of a pairing on the team page: never its secret, never a token. */
export interface PairingView {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly days: number;
    readonly at: string;
    readonly expiresAt: string;
    readonly state: 'waiting' | 'approved';
    readonly scope?: readonly OwnerAction[];
}
/** A poll's answer. `not-found` covers an unknown id and a wrong secret alike. */
export type PairingPoll = {
    readonly state: 'waiting';
    readonly expiresAt: string;
} | {
    readonly state: 'approved';
    readonly token: string;
    readonly delegateId: string;
    readonly scope?: readonly OwnerAction[];
} | {
    readonly state: 'retry';
    readonly error: string;
} | {
    readonly state: 'denied' | 'expired' | 'not-found';
};
/** A short code: 8 characters without look-alikes, shown as XXXX-XXXX. */
export declare function pairingCode(bytes?: Buffer): string;
/** The pairings a node is waiting on: in memory only, so a restart drops them (a terminal just starts again). */
export declare class OwnerPairings {
    private readonly now;
    private readonly random;
    private readonly pairings;
    private readonly starts;
    /**
     * @param now - the clock (ms).
     * @param random - fresh secret material (tests pin it).
     */
    constructor(now?: () => number, random?: () => {
        readonly id: string;
        readonly secret: string;
        readonly code: string;
    });
    /** Drop start timestamps outside the active rate-limit window. */
    private pruneStarts;
    /** Expire what is old (an approved pairing never collected issued nothing, so nothing needs revoking). */
    sweep(): void;
    /**
     * A terminal asks for a pairing.
     * @param address - the asking address, for the start budget.
     * @param name - the delegate's name (shown to the owner).
     * @param days - how long the delegate will live (1..365).
     * @returns the id, code, secret and expiry, or why not.
     */
    start(address: string, name: unknown, days: unknown, scope?: unknown): {
        ok: true;
        id: string;
        code: string;
        secret: string;
        expiresAt: string;
        scope?: readonly OwnerAction[];
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** The waiting and approved-uncollected pairings, for the owner's page. */
    list(): PairingView[];
    /**
     * The owner allows a waiting pairing. Nothing is issued yet: the delegate is made when the terminal collects it.
     * @returns ok, or why not.
     */
    approve(id: string): {
        ok: true;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** The owner refuses a waiting pairing. */
    deny(id: string): {
        ok: boolean;
    };
    /**
     * The terminal asks how its pairing stands. An approved pairing is collected once: `issue` makes the delegate then, and
     * its token is answered; if issuing fails the pairing stays approved and the answer is `retry`. A refusal is said once;
     * after that, and for any unknown id or wrong secret, the answer is `not-found`.
     */
    poll(id: unknown, secret: unknown, issue: (name: string, days: number, scope?: readonly OwnerAction[]) => {
        readonly token: string;
        readonly id: string;
        readonly scope?: readonly OwnerAction[];
    }): PairingPoll;
}
