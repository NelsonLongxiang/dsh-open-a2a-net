export declare const RELAY_GRANTS_VERSION = 1;
/** At most this many grants in force; revoking one frees its place. */
export declare const RELAY_GRANTS_MAX = 64;
/** The newest tombstones kept; past this, the oldest one is dropped, and only then could its id be confirmed again. */
export declare const RELAY_GRANT_TOMBSTONES_MAX = 256;
/**
 * The faces a grant may name: `direct` (business), `pair` (first contact through the relay) and `check` (the link check
 * through it). The relay forwards all three (3b-5 slice 2); a receiver takes `pair` once its card declares `relayPair`
 * (slice 3) and `check` once it declares `relayCheck` (slice 5), and the relay answers 409 until then. Known from 3b-5
 * slice 1 on, so that a book naming them, tombstones included, still reads on this version
 * (docs/design/1477-relay-first-contact.md §12).
 */
export declare const RELAY_GRANT_SCOPES: readonly ["direct", "pair", "check"];
export type RelayGrantScope = typeof RELAY_GRANT_SCOPES[number];
/** This host's part in a grant: the relay R, the sender A or the receiver B. */
export type RelayGrantRole = 'relay' | 'sender' | 'receiver';
/** A pairing as a grant pins it: the full key fingerprint (64 hex) and the pairing time of an active pairing. */
export interface RelayGrantPairing {
    readonly keyFp: string;
    readonly pairedAt: string;
}
export interface RelayGrant {
    /** `grant_<16 hex>`, made where the relay's owner approves the grant; the sender and the receiver confirm the same id. */
    readonly id: string;
    readonly role: RelayGrantRole;
    /** The pairing with the relay, in this host's pairing book; absent where this host is the relay. */
    readonly relayPairId?: string;
    /** The pairing with the sender; absent where this host is the sender. */
    readonly sourcePairId?: string;
    /** The pairing with the receiver; absent where this host is the receiver. */
    readonly targetPairId?: string;
    /**
     * The grant the other way, on the relay, when its owner approved the endpoint pair at once (#1477 3b-5,
     * docs/design/1477-relay-first-contact.md §8): only such a pair is offered to its two hosts.
     */
    readonly reverseId?: string;
    /** The two pairings above, by pairing id, as they stood when this host's owner approved or confirmed the current terms. */
    readonly pinned: Readonly<Record<string, RelayGrantPairing>>;
    readonly scope: readonly RelayGrantScope[];
    /** ISO times: a relay proof's time must fall within them (L2 A, rule 4). */
    readonly notBefore: string;
    readonly expiresAt: string;
    /** From 1; only rises (see the module notes). */
    readonly generation: number;
    /** This host's owner approved or confirmed the current terms, at this ISO time. */
    readonly review: {
        readonly by: 'browser-owner';
        readonly at: string;
    };
    readonly revokedAt: string | null;
}
/** The terms an owner approves or confirms: the two other hosts' pairings, the faces and the period. */
export type RelayGrantTerms = Pick<RelayGrant, 'relayPairId' | 'sourcePairId' | 'targetPairId' | 'scope' | 'notBefore' | 'expiresAt'>;
export type RelayGrantRefusal = 'input' | 'unpaired' | 'revoked' | 'unknown' | 'role' | 'stale-generation' | 'full' | 'unreadable' | 'audit';
/**
 * Runs once the book has taken a change, with the rows it is about to write, before it writes them; `false` leaves the book
 * as it was, refused as `audit`. The owner's entry writes its audit line here, so the line names what is written (#1581).
 */
export type RelayGrantCommit = (rows: readonly [RelayGrant, ...RelayGrant[]]) => boolean;
export type RelayGrantRefused = {
    readonly ok: false;
    readonly reason: RelayGrantRefusal;
};
export type RelayGrantResult = {
    readonly ok: true;
    readonly grant: RelayGrant;
} | RelayGrantRefused;
/** What the sender's or the receiver's owner confirms: the relay's id and generation, this host's role, and the terms. */
export type RelayGrantConfirmation = RelayGrantTerms & {
    readonly id: string;
    readonly role: 'sender' | 'receiver';
    readonly generation: number;
};
/** Grants confirmed in one step (#1477 3b-5): each row as written, in the order given. */
export type RelayGrantsResult = {
    readonly ok: true;
    readonly grants: readonly [RelayGrant, ...RelayGrant[]];
} | RelayGrantRefused;
/** An endpoint pair approved at once: the grant from the source to the target, and the one back. */
export type RelayGrantPairResult = {
    readonly ok: true;
    readonly grant: RelayGrant;
    readonly reverse: RelayGrant;
} | RelayGrantRefused;
/**
 * What this host holds for a grant id. `unpaired`: a pairing the grant names was undone or made again since, so it no longer
 * holds. Only `active` lets a request through; `unreadable` must be treated as refusal, not as `none`.
 */
export type RelayGrantLookup = {
    readonly state: 'active' | 'revoked' | 'unpaired';
    readonly grant: RelayGrant;
} | {
    readonly state: 'none' | 'unreadable';
};
/** A relay grant id, made where the relay's owner approves the grant. */
export declare const GRANT_ID: RegExp;
/** A pairing id, as this host's pairing book holds it. */
export declare const PAIR_ID: RegExp;
export declare class RelayGrants {
    private readonly path;
    private readonly pairing;
    private readonly now;
    /**
     * @param path `<dsh-home>/a2a/relay-grants.json`
     * @param pairing an active pairing in this host's pairing book, by id, as a grant pins it; undefined when there is none
     * @param now this host's clock, epoch milliseconds
     */
    constructor(path: string, pairing: (pairId: string) => RelayGrantPairing | undefined, now?: () => number);
    /** Every row, tombstones included; undefined when the file cannot be trusted. A missing file is an empty book. */
    list(): readonly RelayGrant[] | undefined;
    /**
     * What is held for a grant id.
     * @param id the id a relay proof names
     */
    lookup(id: string): RelayGrantLookup;
    /**
     * The relay's owner approves a grant: a new id at generation 1.
     * @param terms the sender's and the receiver's pairings, the faces and the period
     */
    approve(terms: RelayGrantTerms, commit?: RelayGrantCommit): RelayGrantResult;
    /**
     * The relay's owner approves an endpoint pair at once (#1477 3b-5, design §8): the grant from the source to the target
     * and the one back, on the same terms, at generation 1, each naming the other as `reverseId`. Both rows are written in
     * one step, or neither; each is then changed and revoked on its own.
     * @param terms the source's and the target's pairings, the faces and the period, for the grant from the source
     */
    approvePair(terms: RelayGrantTerms, commit?: RelayGrantCommit): RelayGrantPairResult;
    /**
     * The sender's or the receiver's owner confirms a grant the relay's owner approved, or a change of it: the same id at a
     * higher generation replaces the terms. A lower or equal generation is refused, and so is a revoked id.
     * @param input the relay's id and generation, this host's role, and the terms as this host's pairings name them
     */
    confirm(input: RelayGrantConfirmation, commit?: RelayGrantCommit): RelayGrantResult;
    /**
     * Confirm grants in one step, all of them or none (#1477 3b-5): B confirms the grant to it and the one back as its owner
     * accepts a pairing proposed through the relay (docs/design/1477-relay-first-contact.md §8). Each is checked as `confirm`
     * checks one, and two of the same id are refused.
     * @param inputs each grant as `confirm` takes it
     */
    confirmAll(inputs: readonly [RelayGrantConfirmation, ...RelayGrantConfirmation[]], commit?: RelayGrantCommit): RelayGrantsResult;
    /**
     * The relay's owner changes the faces or the period of a grant it approved: the next generation, which the sender's and
     * the receiver's owners then confirm. The pairings a grant names never change; that is a new grant.
     * @param id the grant
     * @param change the new faces, start or end
     */
    change(id: string, change: Partial<Pick<RelayGrantTerms, 'scope' | 'notBefore' | 'expiresAt'>>, commit?: RelayGrantCommit): RelayGrantResult;
    /**
     * Revoke a grant here, at once: the row stays as a tombstone. Revoking again keeps the first time.
     * @param id the grant
     */
    revoke(id: string, commit?: RelayGrantCommit): RelayGrantResult;
    /** The pairings a role's terms name, pinned as they stand now; undefined when one is not an active pairing here. */
    private pin;
    /**
     * A row's state: `revoked`; `active` while both pairings it pins still stand here as pinned; else `unpaired`.
     * @param grant a row of this book
     */
    stateOf(grant: RelayGrant): 'active' | 'revoked' | 'unpaired';
    private review;
    /**
     * Write each of `grants` in place of the row with its id, or after the others, keeping the newest tombstones (any of
     * `grants` among them when it is one), once `commit` (when given) agrees. A disk failure throws and changes nothing.
     */
    private put;
}
