export declare const INVITE_VERSION = 1;
/** An invite lives as long as the longest paired blueprint that can travel with it. */
export declare const INVITE_TTL_MS: number;
export declare const INVITE_ADDRESSES_MAX = 8;
export declare const PENDING_TTL_MS: number;
export declare const PENDING_MAX = 20;
export declare const PENDING_PER_SOURCE_MAX = 3;
/** Request intake rate: the design asks for a limit and names no figure, so these are this module's choice. */
export declare const PAIR_RATE_WINDOW_MS = 60000;
export declare const PAIR_RATE_PER_SOURCE = 5;
export declare const PAIR_RATE_TOTAL = 30;
/** What the issuing host hands out, out of band. It carries no key and no credential. */
export interface PairInvite {
    readonly v: typeof INVITE_VERSION;
    /** One-time random value; only the issuing book can spend it. */
    readonly nonce: string;
    /** Full SHA-256 (64 hex) of the issuing host's public key: the 8-hex host id is too short to pin a key. */
    readonly fingerprint: string;
    /** Where the issuing host may be reached; http(s), without credentials. */
    readonly addresses: readonly string[];
    /** Epoch milliseconds; the invite is no longer good at this instant. */
    readonly expires: number;
}
/**
 * The full fingerprint of a base64 SPKI ed25519 public key.
 * @param publicKey the key as a card carries it
 * @returns 64 hex characters, or undefined when it is not an ed25519 key
 */
export declare function hostKeyFingerprint(publicKey: string): string | undefined;
/**
 * The first-contact check on the receiving side: the card fetched from an invite's address must carry the invited key.
 * @param invite the invite as received
 * @param cardPublicKey the public key on the fetched card
 */
export declare function inviteMatchesKey(invite: Pick<PairInvite, 'fingerprint'>, cardPublicKey: string): boolean;
export type InviteRefusal = 'unknown' | 'used' | 'expired' | 'fingerprint' | 'proof';
export type InviteSpend = {
    readonly ok: true;
    readonly invite: PairInvite;
} | {
    readonly ok: false;
    readonly reason: InviteRefusal;
};
/**
 * The invites one host has handed out. The reasons a spend is refused are for this host's own record: a later route must not
 * tell a remote presenter which one it was.
 */
export declare class PairInviteBook {
    private readonly now;
    private readonly nonce;
    /** By the invite's id (`inviteIdOf`): a presenter names it by the nonce, or through a relay by the id (3b-5 §5.2). */
    private readonly held;
    /**
     * @param now this host's clock, epoch milliseconds
     * @param nonce the source of one-time values; random unless a test supplies its own
     */
    constructor(now: () => number, nonce?: () => string);
    /**
     * Hand out one invite for this host.
     * @param publicKey this host's public key
     * @param addresses where this host may be reached
     */
    issue(publicKey: string, addresses: readonly string[]): {
        readonly ok: true;
        readonly invite: PairInvite;
    } | {
        readonly ok: false;
        readonly reason: 'key' | 'address';
    };
    /**
     * Spend an invite: at most one call succeeds for a nonce. The check and the mark are one synchronous step, so two
     * presenters cannot both pass. A wrong fingerprint is refused without spending the invite.
     * @param presented the nonce and the fingerprint the presenter read from the code
     */
    spend(presented: {
        readonly nonce: string;
        readonly fingerprint: string;
    }): InviteSpend;
    /**
     * Spend an invite named by its id, with the proof that the presenter holds its nonce (3b-5 §5.2): a proposal through a
     * relay carries no nonce. The same rules as `spend`; a proof that does not hold is refused without spending the invite.
     * @param presented the invite's id and the fingerprint the presenter read from the code; the proof, and the pairing and
     *   the presenter's key fingerprint it binds
     */
    spendByProof(presented: {
        readonly id: string;
        readonly fingerprint: string;
        readonly proof: string;
        readonly pairId: string;
        readonly sourceKeyFp: string;
    }): InviteSpend;
    private take;
    /** Forget expired invites; a spent one is kept until then so that a replay reads as used. */
    private prune;
}
export interface PendingPair<T> {
    readonly pairId: string;
    /** The address the proposal was observed to come from; never one the sender reports about itself. */
    readonly source: string;
    readonly receivedAt: number;
    /** Epoch milliseconds; the entry is gone at this instant. */
    readonly expires: number;
    readonly proposal: T;
}
export type PendingRefusal = 'duplicate' | 'source-full' | 'full';
/** Proposals waiting for the owner. A full list refuses the newcomer; it never pushes an older one out. */
export declare class PendingPairs<T> {
    private readonly now;
    private entries;
    /** @param now this host's clock, epoch milliseconds */
    constructor(now: () => number);
    /**
     * Take in one proposal, or say why not. Adding writes nothing anywhere else.
     * @param pairId the proposal's id; an id already waiting is not replaced
     * @param source the observed address of the sender
     * @param proposal what to show the owner
     */
    add(pairId: string, source: string, proposal: T): {
        readonly ok: true;
        readonly entry: PendingPair<T>;
    } | {
        readonly ok: false;
        readonly reason: PendingRefusal;
    };
    /** What is still waiting, oldest first; expired entries are dropped here. */
    list(): ReadonlyArray<PendingPair<T>>;
    /**
     * Take one entry off the list (answered, refused or withdrawn).
     * @returns the entry, or undefined when it is not waiting
     */
    take(pairId: string): PendingPair<T> | undefined;
}
export type PairRateRefusal = 'source-rate' | 'total-rate';
/**
 * How often requests are taken in, over a sliding minute: pairing proposals by default ({@link PAIR_RATE_PER_SOURCE} per
 * address, {@link PAIR_RATE_TOTAL} in all), or another route's limits. It is the first gate: a route asks it before it
 * reads a request or fetches anything. Only admitted requests are counted, so at most `total` entries are ever held,
 * whatever the number of sources. A restart forgets the counts.
 */
export declare class PairRateLimit {
    private readonly now;
    private readonly limits;
    private hits;
    /**
     * @param now this host's clock, epoch milliseconds
     * @param limits requests per sliding minute from one address, and in all
     */
    constructor(now: () => number, limits?: {
        readonly perSource: number;
        readonly total: number;
    });
    /**
     * Count one request, or say why it is turned away.
     * @param source the observed address of the sender
     * @returns undefined when admitted
     */
    admit(source: string): PairRateRefusal | undefined;
}
