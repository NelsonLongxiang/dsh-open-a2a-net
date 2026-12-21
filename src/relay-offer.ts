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
 * for the grant a proposal goes under in one header (§4.2): `relayOfferHeader`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-offer
 */
import { sign as edSign, type KeyObject } from 'node:crypto'
import type { RelayGrant } from './relay-grants.ts'

export const RELAY_OFFER_TAG = 'a2a-relay-offer/1'
/** The header R adds to a proposal it forwards to B (3b-5 §4.2); not `x-a2a-relay-…`, which the hop's proof reads. */
export const RELAY_GRANT_OFFER_HEADER = 'x-a2a-grant-offer'

/** A grant as an offer names it: `[id, generation, scope, notBefore, expiresAt]`. */
export type RelayOfferGrant = readonly [string, string, readonly string[], string, string]

/** What an offer says. */
export interface RelayOfferFields {
  /** R's full key fingerprint. */
  readonly relayKeyFp: string
  /** When R signed, in epoch milliseconds. */
  readonly ts: string
  /** The grant from the source to the target. */
  readonly grant: RelayOfferGrant
  /** The grant from the target to the source. */
  readonly reverse: RelayOfferGrant
  readonly sourceKeyFp: string
  readonly sourceUrl: string
  readonly targetKeyFp: string
  readonly targetUrl: string
}

/**
 * An offer as one header value: the standard base64 of the UTF-8 JSON text of `{ text, signature }`, the same object the
 * offers list holds (3b-5 §4.2).
 */
export const relayOfferHeader = (offer: RelayOffer): string =>
  Buffer.from(JSON.stringify({ text: offer.text, signature: offer.signature }), 'utf8').toString('base64')

/** An offer as R hands it out: the exact text and R's signature over it, in base64. */
export interface RelayOffer {
  readonly text: string
  readonly signature: string
}

/**
 * A row of the grants book as an offer names it.
 * @param grant the row
 */
export const relayOfferGrant = (grant: RelayGrant): RelayOfferGrant =>
  [grant.id, String(grant.generation), [...grant.scope], grant.notBefore, grant.expiresAt]

/**
 * The exact text of an offer.
 * @param f what the offer says
 */
export function relayOfferText(f: RelayOfferFields): string {
  return JSON.stringify([RELAY_OFFER_TAG, f.relayKeyFp, f.ts, f.grant, f.reverse, f.sourceKeyFp, f.sourceUrl, f.targetKeyFp, f.targetUrl])
}

/**
 * R signs an offer.
 * @param f what the offer says
 * @param privateKey R's node key (Ed25519)
 */
export function signRelayOffer(f: RelayOfferFields, privateKey: KeyObject): RelayOffer {
  const text = relayOfferText(f)
  return { text, signature: edSign(undefined, Buffer.from(text, 'utf8'), privateKey).toString('base64') }
}
