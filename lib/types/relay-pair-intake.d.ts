import type { PairedPeer } from './paired-peers.ts';
import { type RelayRequest } from './relay-hop.ts';
import { type RelayOffer, type RelayOfferFields } from './relay-offer.ts';
import type { A2aPeerCard } from './types.ts';
/** Why B refused a relayed proposal. */
export type RelayedProposalRefusal = 'input' | 'relay-pairing' | 'stale' | 'bad-sig' | 'audience' | 'offer' | 'grant' | 'period' | 'card' | 'claim' | 'source';
export interface RelayedProposalInput {
    /** The request as it arrived. */
    readonly request: RelayRequest;
    /** The exact body bytes. */
    readonly rawBody: Uint8Array;
    /** The body's `card`: A's own signed card. */
    readonly card: unknown;
    /** The body's `fromUrl`. */
    readonly fromUrl: string;
    /** This host's key fingerprint. */
    readonly ownKeyFp: string;
    /** This host's audiences: its own card URL and the configured ones. */
    readonly audiences: readonly string[];
    readonly now: number;
}
/** A relayed proposal that passed. */
export interface RelayedProposal {
    /** This host's pairing with R. */
    readonly relayPairId: string;
    /** The offer as R handed it over, and what it says. */
    readonly offer: RelayOffer;
    readonly offerFields: RelayOfferFields;
    /** A's card: its key signed the claim. */
    readonly card: A2aPeerCard;
    /** That key's fingerprint, the offer's source. */
    readonly sourceKeyFp: string;
}
/**
 * Whether this host takes a proposal that came through R, as far as the request itself can tell. Whether the pairing is
 * new here, the invite proof and the blueprint are the face's (§5.1 items 6 to 9): they read and change this host's books.
 * @param input the request, its body's card and `fromUrl`, this host's key fingerprint and audiences, and the time
 * @param peer this host's pairing book, by pairing id
 * @returns what the proposal says, or why it was refused
 */
export declare function checkRelayedProposal(input: RelayedProposalInput, peer: (pairId: string) => PairedPeer | undefined): {
    readonly ok: true;
    readonly proposal: RelayedProposal;
} | {
    readonly ok: false;
    readonly reason: RelayedProposalRefusal;
};
