import { type NetworkSettings } from './superagent/host/staffing.ts';
export declare const PAIRED_PEERS_VERSION = 1;
/** A full book refuses a newcomer; dropping an old row could drop a tombstone. */
export declare const PAIRED_PEERS_MAX = 256;
export declare const PAIRED_AUDIENCES_MAX = 8;
export declare const PAIRED_CLAIM_CHANGES_MAX = 8;
export declare const PAIRED_TEXT_MAX = 128;
export interface PairedClaimChange {
    readonly peerUrl: string;
    /** Previous `originClaimByPeer[peerUrl]` value before pairing (`null` when absent). */
    readonly from: string | null;
    /** Value written by this pairing; rollback only reverts when live config still equals `to`. */
    readonly to: string;
}
export interface PairedNetworkDelta {
    /** Peer URLs newly added to `peers` by this pairing (not pre-existing). */
    readonly addedPeers?: readonly string[];
    /** Audience URLs newly added to `originClaimAudiences` by this pairing (not pre-existing). */
    readonly addedAudiences?: readonly string[];
    /** `originClaimByPeer` entries written by this pairing, with before/after values. */
    readonly claimByPeerChanges?: readonly PairedClaimChange[];
}
export interface PairedNetworkRollbackSkip {
    readonly kind: 'peer' | 'audience' | 'claimByPeer';
    readonly value: string;
    readonly reason: 'absent' | 'changed' | 'in-use-by-active-pair' | 'referenced-by-claim-map';
}
export type PairNetworkPatch = Partial<Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>>;
export interface PairedNetworkRollbackPlan {
    readonly patch: PairNetworkPatch;
    readonly restorePatch: PairNetworkPatch;
    readonly removedPeers: readonly string[];
    readonly removedAudiences: readonly string[];
    readonly restoredClaimByPeer: readonly {
        readonly peerUrl: string;
        readonly restoredTo: string | null;
    }[];
    readonly skipped: readonly PairedNetworkRollbackSkip[];
}
export interface PairedPeer {
    /** `pair_<16 hex>`: the proposal this record came from. */
    readonly id: string;
    readonly name: string;
    readonly baseUrl: string;
    readonly team: string;
    /** Pinned base64 SPKI ed25519 public key. */
    readonly publicKey: string;
    /** The 8-hex canvas owner fingerprint of that key, for display; the pin is the key itself. */
    readonly fingerprint: string;
    readonly audiences: readonly string[];
    readonly pairedAt: string;
    readonly revokedAt: string | null;
    /** #838 S2d: optional net network-config delta applied by this pairing, for opt-in rollback on unpair/revoke. */
    readonly appliedNetwork?: PairedNetworkDelta;
    /**
     * #1477 C-min (O3 A): the canonical root origins of this peer that the owner confirmed while pairing.
     * Optional and absent on rows written before the trust field existed; absence means "not confirmed for
     * the pinned-key path", never "any address goes". Written only by a pairing confirmation, never at
     * run time from a request (no TOFU).
     */
    readonly verifiedCallerUrls?: readonly string[];
    /**
     * #1477 L7 A: the owner's review of this pairing for the pinned-key path. Present once the owner confirmed the pairing
     * (from this field on) or reviewed it on `/__dsh_a2a/pair` (`review-pair`); a row without it is unreviewed and may not
     * serve that path. Optional, as every trust field: a required one would leave each host unable to read, revoke or roll
     * back the rows it already holds (docs/design/1477-paired-record-inventory.md F2c).
     */
    readonly review?: PairedReview;
}
/**
 * #1477 L7 A: where the owner checked a peer's full key fingerprint and address. Each is independent of the peer and of any
 * relay. `pairing-confirmation`: the owner confirmed this pairing on this host's pairing surface; `peer-host-ui`: the owner
 * read them on the peer host's own interface; `offline`: checked with the peer's owner outside the network. What a request
 * states, a cached card or a relayed message is never one.
 */
export declare const PAIRED_REVIEW_BASES: readonly ["pairing-confirmation", "peer-host-ui", "offline"];
export type PairedReviewBasis = typeof PAIRED_REVIEW_BASES[number];
/** What a review of a pairing written before L7 may rest on: its original confirmation kept no evidence to rest on. */
export declare const PAIRED_REVIEW_PAIR_BASES: readonly PairedReviewBasis[];
/** #1477 L7 A: who reviewed a pairing for the pinned-key path, when, on what and (3b-5) where that came from. Never an invite code. */
export interface PairedReview {
    /** The host's logged-in browser owner, the only caller the pairing surface admits. */
    readonly by: 'browser-owner';
    /** ISO time. */
    readonly at: string;
    readonly basis: PairedReviewBasis;
    /**
     * #1477 3b-5: the owner's own detail on the basis (whose interface, when), beside its kind in `basis`. The full fingerprint checked is
     * the one of the key this row pins, and the addresses checked are the `verifiedCallerUrls` the same review wrote, so the
     * review does not copy them (docs/design/1477-relay-first-contact.md §7.2).
     */
    readonly note?: string;
    /**
     * #1477 3b-5: this host's pairing with the relay the pairing was first made through, when it was (docs/design/
     * 1477-relay-first-contact.md §7.2). A later review keeps it.
     */
    readonly relay?: string;
}
/** #1477 3b-5: the longest `note` an owner may give a review. */
export declare const PAIRED_REVIEW_NOTE_MAX = 200;
/**
 * #1477 3b-5: a note the book writes on a review: 1 to 200 characters (code points) of plain text, with no control, format or
 * line-separating character, and nothing shaped like an invite code. Reading takes any text, so a note never makes the book
 * unreadable.
 */
export declare const validReviewNote: (note: unknown) => note is string;
export type PairedInput = Pick<PairedPeer, 'id' | 'name' | 'baseUrl' | 'team' | 'publicKey' | 'audiences' | 'appliedNetwork' | 'verifiedCallerUrls' | 'review'>;
/** What this host holds about a caller's address. `unreadable` must be treated as refusal, not as `none`. */
export type PairedLookup = {
    readonly state: 'active' | 'revoked';
    readonly peer: PairedPeer;
} | {
    readonly state: 'none' | 'unreadable';
};
export type PairedRefusal = 'input' | 'exists' | 'revoked' | 'full' | 'unknown' | 'unreadable' | 'review-fingerprint' | 'review-address';
export type PairedResult = {
    readonly ok: true;
    readonly peer: PairedPeer;
} | {
    readonly ok: false;
    readonly reason: PairedRefusal;
};
/** #838 S2d: compute the net network-config delta introduced by one pairing write (omitting pre-existing entries). */
export declare function computePairedNetworkDelta(before: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>, after: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>): PairedNetworkDelta | undefined;
/**
 * #838 S2d: plan a safe, fail-closed inverse network patch for rolling back one pairing's `appliedNetwork`.
 * Never removes pre-existing config, never clobbers entries manually edited after pairing, and never removes
 * peers/audiences still referenced by remaining `originClaimByPeer` entries or other active pairings.
 */
export declare function planPairedNetworkRollback(delta: PairedNetworkDelta | undefined, current: Pick<NetworkSettings, 'peers' | 'originClaimAudiences' | 'originClaimByPeer'>, otherActivePeers: readonly PairedPeer[]): PairedNetworkRollbackPlan;
/**
 * #1477 L7 A: whether the owner's check holds for a pairing: the full fingerprint is that of its key, and each address
 * checked is the origin of its address or of one of its audiences.
 * @param row the pairing, written or about to be
 * @param review the 64-hex fingerprint and the origins the owner checked
 * @returns why it does not hold, or undefined
 */
export declare function reviewMismatch(row: Pick<PairedPeer, 'publicKey' | 'baseUrl' | 'audiences'>, review: {
    readonly fingerprint: string;
    readonly verifiedCallerUrls: readonly string[];
}): 'review-fingerprint' | 'review-address' | undefined;
export declare class PairedPeers {
    private readonly path;
    private readonly now;
    /**
     * @param path `<dsh-home>/a2a/paired-peers.json`
     * @param now this host's clock, epoch milliseconds
     */
    constructor(path: string, now?: () => number);
    /** Every record, tombstones included; undefined when the file cannot be trusted. A missing file is an empty book. */
    list(): readonly PairedPeer[] | undefined;
    /**
     * What is held for a caller's address (same origin and mount path). A tombstone wins over any other row for it.
     * @param url the address the caller states
     */
    lookup(url: string): PairedLookup;
    /** Whether `id` is currently held as an active (non-revoked) pairing; unreadable files fail closed (false). */
    isActive(id: string): boolean;
    /**
     * Keep one pairing the owner confirmed. A host is known by its address or by its key: either one already held refuses.
     * A disk failure throws and changes nothing.
     * @param input what was confirmed
     * @param options `replaceRevoked`: the owner has confirmed this pairing anew, so the tombstones it matches are cleared
     */
    add(input: PairedInput, options?: {
        readonly replaceRevoked?: boolean;
    }): PairedResult;
    /**
     * #1477 L7 A: record the owner's review of an active pairing, so that it may serve the pinned-key path: the root origins
     * the owner confirmed, and who reviewed it, when, on what. The fingerprint must be the full one of the key pinned on the
     * row and each origin one the row already holds (its address or an audience). Reviewing again replaces both; nothing
     * else on the row changes, and a refusal writes nothing.
     * @param id the record
     * @param review the 64-hex fingerprint and the root origins the owner checked, and where (`PAIRED_REVIEW_PAIR_BASES`);
     * the owner's note on where that came from, if any (3b-5)
     */
    review(id: string, review: {
        readonly fingerprint: string;
        readonly verifiedCallerUrls: readonly string[];
        readonly basis: PairedReviewBasis;
        readonly note?: string;
    }): PairedResult;
    /**
     * Break the link for safety: the record stays as a tombstone. Revoking again keeps the first time.
     * @param id the record
     * @param options `clearAppliedNetwork`: strip the stored network undo delta once rolled back so later retries never double-revert
     */
    revoke(id: string, options?: {
        readonly clearAppliedNetwork?: boolean;
    }): PairedResult;
    /**
     * Take an active record away (a migration rollback): the host reads as never paired. A tombstone is refused.
     * @param id the record
     */
    unpair(id: string): PairedResult;
    private save;
}
