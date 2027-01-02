/**
 * #1477 3b-5 (docs/design/1477-relay-first-contact.md §8): the relay's offer of a grant pair. R lists, to a host it is
 * paired with, the grant pairs it relays with that host at one end (`GET /a2a/relay/offers`, src/faces/relay-forward.ts),
 * each as a text and R's Ed25519 signature over it. The text is the JSON text of
 * `["a2a-relay-offer/1", relayKeyFp, ts, grant, reverse, sourceKeyFp, sourceUrl, targetKeyFp, targetUrl]`: `grant` is
 * `[id, generation, scope, notBefore, expiresAt]` of the grant from the source to the target, and `reverse` is the same of
 * the one the other way. The ts and the generations are decimal strings, as the hop's proof writes them
 * (src/relay-hop.ts). The key fingerprints are the ones the grant pins, and the addresses are the ones R holds for those
 * two pairings. The host that receives an offer checks the signature under the key it pinned for R and reads the very text
 * it was given: nothing is serialized again. Frozen vector: docs/design/1477-relay-first-contact.md §8. R hands B the offer
 * for the grant a proposal goes under in one header (§4.2): `relayOfferHeader`. A host reads an offer with `readRelayOffer`,
 * a header's value with `readRelayOfferHeader` first.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-offer
 */
import { type KeyObject } from 'node:crypto';
import type { RelayGrant } from './relay-grants.ts';
export declare const RELAY_OFFER_TAG = "a2a-relay-offer/1";
/** The header R adds to a proposal it forwards to B (3b-5 §4.2); not `x-a2a-relay-…`, which the hop's proof reads. */
export declare const RELAY_GRANT_OFFER_HEADER = "x-a2a-grant-offer";
/** A grant as an offer names it: `[id, generation, scope, notBefore, expiresAt]`. */
export type RelayOfferGrant = readonly [string, string, readonly string[], string, string];
/** What an offer says. */
export interface RelayOfferFields {
    /** R's full key fingerprint. */
    readonly relayKeyFp: string;
    /** When R signed, in epoch milliseconds. */
    readonly ts: string;
    /** The grant from the source to the target. */
    readonly grant: RelayOfferGrant;
    /** The grant from the target to the source. */
    readonly reverse: RelayOfferGrant;
    readonly sourceKeyFp: string;
    readonly sourceUrl: string;
    readonly targetKeyFp: string;
    readonly targetUrl: string;
}
/**
 * An offer as one header value: the standard base64 of the UTF-8 JSON text of `{ text, signature }`, the same object the
 * offers list holds (3b-5 §4.2).
 */
export declare const relayOfferHeader: (offer: RelayOffer) => string;
/** An offer as R hands it out: the exact text and R's signature over it, in base64. */
export interface RelayOffer {
    readonly text: string;
    readonly signature: string;
}
/**
 * A row of the grants book as an offer names it.
 * @param grant the row
 */
export declare const relayOfferGrant: (grant: RelayGrant) => RelayOfferGrant;
/**
 * The exact text of an offer.
 * @param f what the offer says
 */
export declare function relayOfferText(f: RelayOfferFields): string;
/**
 * R signs an offer.
 * @param f what the offer says
 * @param privateKey R's node key (Ed25519)
 */
export declare function signRelayOffer(f: RelayOfferFields, privateKey: KeyObject): RelayOffer;
/**
 * Read an offer R handed over (§8): R's signature over the very text, under the key this host pinned for R, then the text.
 * The host reads the text it was given; nothing is serialized again.
 * @param offer as handed over: an item of the offers list, or what `readRelayOfferHeader` read
 * @param relayPublicKey R's key as this host pinned it, SPKI DER in base64
 * @returns what the offer says; undefined when the signature does not hold or the text is not an offer
 */
export declare function readRelayOffer(offer: unknown, relayPublicKey: string): RelayOfferFields | undefined;
/**
 * The offer a proposal's header carries (§4.2), before its signature is checked.
 * @param value the header's value
 * @returns `{ text, signature }`; undefined when the value is not standard base64 of the JSON text of such an object
 */
export declare function readRelayOfferHeader(value: unknown): RelayOffer | undefined;
