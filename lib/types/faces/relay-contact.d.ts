import type { OriginClaimTarget } from '../origin-claim.ts';
import { type PairInvite } from '../pair-intake.ts';
import type { PairedPeer } from '../paired-peers.ts';
import { type RelayOffer, type RelayOfferFields } from '../relay-offer.ts';
import type { A2aPeerCard } from '../types.ts';
/**
 * Why a request to R gave nothing to propose with:
 * - `relay-pairing`: this host's pairing with R is not in force, or not reviewed, so R's pinned path cannot take it;
 * - `refused`: R answered 404, as an older R does on these paths and any R does for a request it refuses;
 * - `busy`: R answered 429, too many requests from this host for now;
 * - `unreachable`: no answer from R, or, for the card, R could not read B's;
 * - `answer`: an answer that cannot be read, or a card that is not a valid signed card;
 * - `card`: the card R handed back is signed under a key other than the one the invite names.
 */
export type RelayContactRefusal = 'relay-pairing' | 'refused' | 'busy' | 'unreachable' | 'answer' | 'card';
export interface RelayContactDeps {
    readonly peerFetch: typeof globalThis.fetch;
    /** The host's OriginClaim headers for a request it sends. */
    readonly sign: (target: OriginClaimTarget) => Record<string, string>;
    readonly now: () => number;
    readonly timeoutMs: number;
}
/** An offer as this host read it: R's text and signature, and what the text says. */
export interface RelayContactOffer {
    readonly offer: RelayOffer;
    readonly fields: RelayOfferFields;
}
export interface RelayContactRefused {
    readonly ok: false;
    readonly reason: RelayContactRefusal;
    /** For the host's log only. */
    readonly detail?: string;
}
/**
 * R's offers for this host (§4.3, §8), each read under the key this host pinned for R as `readRelayOffer` reads it. An
 * offer that does not read, or names another key for R, is dropped.
 * @param relay this host's pairing with R
 * @param d how to reach R, sign for it, and the clock
 * @returns the offers, or why there are none to read
 */
export declare function relayOffersFrom(relay: PairedPeer, d: RelayContactDeps): Promise<{
    readonly ok: true;
    readonly offers: readonly RelayContactOffer[];
} | RelayContactRefused>;
/**
 * The offers this host may propose to the invite's host under (§4.3): the grant opens `pair`; this host is its source and
 * the invite's key its target, at an address the invite lists; and neither grant of the pair is held here, since a grant
 * id is confirmed again only on the pairings it pins (§12).
 * @param offers R's offers as `relayOffersFrom` read them
 * @param input this host's key fingerprint, the invite, and whether this host holds a grant id
 * @returns the offers that fit, in R's order
 */
export declare function offersForInvite(offers: readonly RelayContactOffer[], input: {
    readonly ownKeyFp: string;
    readonly invite: Pick<PairInvite, 'fingerprint' | 'addresses'>;
    readonly held: (grantId: string) => boolean;
}): RelayContactOffer[];
/**
 * B's card as R reads it (§4.1), held to the invite: the invite's fingerprint, which A's owner got from B by a way
 * independent of R, is the anchor.
 * @param relay this host's pairing with R
 * @param offer the offer this host proposes under; its grant names the card's host as the target
 * @param invite the invite B's owner issued
 * @param d how to reach R, sign for it, and the clock
 * @returns B's verified card, or why there is none
 */
export declare function relayCardFrom(relay: PairedPeer, offer: RelayContactOffer, invite: Pick<PairInvite, 'fingerprint'>, d: RelayContactDeps): Promise<{
    readonly ok: true;
    readonly card: A2aPeerCard;
} | RelayContactRefused>;
/**
 * #1477 3b-5 slice 6 (§13 item 6): a paired host's card as R reads it, held to the key this host pinned for it at
 * pairing. A card under another key is no card.
 * @param relay this host's pairing with R
 * @param grantId this host's sender grant to the paired host
 * @param pinnedKey the paired host's key as this host pinned it
 * @param d how to reach R, sign for it, and the clock
 * @returns the paired host's verified card, or why there is none
 */
export declare function relayCardPinned(relay: PairedPeer, grantId: string, pinnedKey: string, d: RelayContactDeps): Promise<{
    readonly ok: true;
    readonly card: A2aPeerCard;
} | RelayContactRefused>;
