/**
 * #1477 3b-5 slice 3b: what B checks on a pairing proposal that came through a relay R, before anything on this host
 * changes (docs/design/1477-relay-first-contact.md §5.1, items 2 to 5). Pure: no I/O and no clock of its own.
 *
 * B holds no receiver record for the grant yet and no pinned key for A, so this branch does not go through
 * `relayedClaim` (src/relay-hop-check.ts): the grant, its generation and its period come from the offer R signed, and A's
 * signature is verified under the key of the card the body carries. The caller is told only 404; the reason is for this
 * host's log.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-pair-intake
 */
import { verifyCard } from './card.ts'
import { ORIGIN_CLAIM_SKEW_MS, bodyBoundCanonical, originBodySha256, originClaimCallerShape, originOf, pathOf, verifiesUnder } from './origin-claim.ts'
import { hostKeyFingerprint } from './pair-intake.ts'
import type { PairedPeer } from './paired-peers.ts'
import { readRelayHop, type RelayRequest, verifyRelayHop } from './relay-hop.ts'
import { RELAY_GRANT_OFFER_HEADER, readRelayOffer, readRelayOfferHeader, type RelayOffer, type RelayOfferFields } from './relay-offer.ts'
import type { A2aPeerCard } from './types.ts'

/** Why B refused a relayed proposal. */
export type RelayedProposalRefusal =
  | 'input' | 'relay-pairing' | 'stale' | 'bad-sig' | 'audience' | 'offer' | 'grant' | 'period' | 'card' | 'claim' | 'source'

export interface RelayedProposalInput {
  /** The request as it arrived. */
  readonly request: RelayRequest
  /** The exact body bytes. */
  readonly rawBody: Uint8Array
  /** The body's `card`: A's own signed card. */
  readonly card: unknown
  /** The body's `fromUrl`. */
  readonly fromUrl: string
  /** This host's key fingerprint. */
  readonly ownKeyFp: string
  /** This host's audiences: its own card URL and the configured ones. */
  readonly audiences: readonly string[]
  readonly now: number
}

/** A relayed proposal that passed. */
export interface RelayedProposal {
  /** This host's pairing with R. */
  readonly relayPairId: string
  /** The offer as R handed it over, and what it says. */
  readonly offer: RelayOffer
  readonly offerFields: RelayOfferFields
  /** A's card: its key signed the claim. */
  readonly card: A2aPeerCard
  /** That key's fingerprint, the offer's source. */
  readonly sourceKeyFp: string
}

const DIGEST = /^[A-Za-z0-9_-]{43}$/

/**
 * The value of a header the request carries once.
 * @param rawHeaders the headers as received, name and value in turn
 * @param name the header's lower-case name
 * @returns undefined when the request carries it twice or not at all
 */
function soleHeader(rawHeaders: readonly string[], name: string): string | undefined {
  let found: string | undefined
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? '').toLowerCase() !== name) continue
    if (found !== undefined) return undefined
    found = rawHeaders[i + 1] ?? ''
  }
  return found
}

/**
 * Whether this host takes a proposal that came through R, as far as the request itself can tell. Whether the pairing is
 * new here, the invite proof and the blueprint are the face's (§5.1 items 6 to 9): they read and change this host's books.
 * @param input the request, its body's card and `fromUrl`, this host's key fingerprint and audiences, and the time
 * @param peer this host's pairing book, by pairing id
 * @returns what the proposal says, or why it was refused
 */
export function checkRelayedProposal(input: RelayedProposalInput, peer: (pairId: string) => PairedPeer | undefined):
  | { readonly ok: true; readonly proposal: RelayedProposal }
  | { readonly ok: false; readonly reason: RelayedProposalRefusal } {
  const { request, now } = input
  const refuse = (reason: RelayedProposalRefusal) => ({ ok: false as const, reason })
  // Item 2: the hop, read as on any relayed request (src/relay-hop.ts). Its audience is this host.
  const hop = readRelayHop(request)
  if (!hop.ok) return refuse('input')
  // Item 3: the pairing the hop names stands and is reviewed, as the pinned-key path requires (src/relay-hop-check.ts).
  const relay = peer(hop.fields.relayKeyId)
  if (relay === undefined || relay.revokedAt !== null || relay.review === undefined || relay.verifiedCallerUrls === undefined) return refuse('relay-pairing')
  const verdict = verifyRelayHop(hop.fields, hop.signature, relay.publicKey, now)
  if (verdict !== 'ok') return refuse(verdict)
  if (!input.audiences.some(audience => originOf(audience) === hop.fields.audience)) return refuse('audience')
  // Item 4: R's offer, under the same pinned key, for the grant and generation of the hop, with `pair` in its scope and
  // this host as its target; the hop's time falls within the grant's period.
  const offer = readRelayOfferHeader(soleHeader(request.rawHeaders, RELAY_GRANT_OFFER_HEADER))
  const offerFields = offer === undefined ? undefined : readRelayOffer(offer, relay.publicKey)
  if (offer === undefined || offerFields === undefined || offerFields.relayKeyFp !== hostKeyFingerprint(relay.publicKey)) return refuse('offer')
  const [grantId, generation, scope, notBefore, expiresAt] = offerFields.grant
  if (grantId !== hop.fields.grantId || generation !== hop.fields.generation || !scope.includes('pair') || offerFields.targetKeyFp !== input.ownKeyFp) return refuse('grant')
  const at = Number(hop.fields.ts)
  if (!(Date.parse(notBefore) <= at && at <= Date.parse(expiresAt))) return refuse('period')
  // Item 5: A's own card. Its key signed the claim, Sig3 over the bytes received (O1 A: a body is proved on Sig3 alone),
  // within the window, and is the offer's source; the card's team is the claim's caller, and `fromUrl` is the claim's origin
  // and the origin of the address R holds for A (the offer's source address).
  const card = verifyCard(input.card, now)
  if (!card.ok) return refuse('card')
  // readRelayHop already refused a claim header that comes twice.
  const header = (name: string): string => soleHeader(request.rawHeaders, name) ?? ''
  const caller = header('x-a2a-caller'), callerUrl = header('x-a2a-caller-url'), audience = header('x-a2a-caller-aud')
  const ts = Number(header('x-a2a-caller-ts')), sig3 = header('x-a2a-caller-sig3'), digest = header('x-a2a-body-sha256')
  if (!originClaimCallerShape.test(caller) || !(ts > 0 && Math.abs(now - ts) <= ORIGIN_CLAIM_SKEW_MS)) return refuse('claim')
  if (!DIGEST.test(digest) || originBodySha256(input.rawBody) !== digest) return refuse('claim')
  if (!verifiesUnder(card.card.publicKey, bodyBoundCanonical(caller, callerUrl, ts, audience, request.method, pathOf(request.url), digest), sig3)) return refuse('claim')
  const sourceKeyFp = hostKeyFingerprint(card.card.publicKey)
  if (sourceKeyFp === undefined || sourceKeyFp !== offerFields.sourceKeyFp) return refuse('source')
  if (card.card.team !== caller || originOf(callerUrl) === '' || originOf(input.fromUrl) !== originOf(callerUrl)) return refuse('source')
  if (originOf(input.fromUrl) !== originOf(offerFields.sourceUrl)) return refuse('source')
  return { ok: true, proposal: { relayPairId: relay.id, offer, offerFields, card: card.card, sourceKeyFp } }
}
