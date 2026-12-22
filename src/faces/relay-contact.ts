/**
 * #1477 3b-5 slice 4 (docs/design/1477-relay-first-contact.md §3 step 2, §4.1, §4.3, §7.1): what the proposing host A asks
 * the relay R before it proposes to B through R. Both are requests to R itself, signed for R's address (Sig2), which R
 * takes on its pinned path: R's offers for the grant pairs this host is at one end of, read under the key this host pinned
 * for R; and B's card as R reads it, held to the invite A's owner got from B by a way independent of R.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-contact
 */
import { verifyCard } from '../card.ts'
import type { OriginClaimTarget } from '../origin-claim.ts'
import { hostKeyFingerprint, inviteMatchesKey, type PairInvite } from '../pair-intake.ts'
import type { PairedPeer } from '../paired-peers.ts'
import { GRANT_ID } from '../relay-grants.ts'
import { readRelayOffer, type RelayOffer, type RelayOfferFields } from '../relay-offer.ts'
import type { A2aPeerCard } from '../types.ts'
import { RELAY_FORWARD_PATH, RELAY_OFFERS_PATH } from './relay-forward.ts'

/**
 * Why a request to R gave nothing to propose with:
 * - `relay-pairing`: this host's pairing with R is not in force, or not reviewed, so R's pinned path cannot take it;
 * - `refused`: R answered 404, as an older R does on these paths and any R does for a request it refuses;
 * - `busy`: R answered 429, too many requests from this host for now;
 * - `unreachable`: no answer from R, or, for the card, R could not read B's;
 * - `answer`: an answer that cannot be read, or a card that is not a valid signed card;
 * - `card`: the card R handed back is signed under a key other than the one the invite names.
 */
export type RelayContactRefusal = 'relay-pairing' | 'refused' | 'busy' | 'unreachable' | 'answer' | 'card'

export interface RelayContactDeps {
  readonly peerFetch: typeof globalThis.fetch
  /** The host's OriginClaim headers for a request it sends. */
  readonly sign: (target: OriginClaimTarget) => Record<string, string>
  readonly now: () => number
  readonly timeoutMs: number
}

/** An offer as this host read it: R's text and signature, and what the text says. */
export interface RelayContactOffer {
  readonly offer: RelayOffer
  readonly fields: RelayOfferFields
}

export interface RelayContactRefused {
  readonly ok: false
  readonly reason: RelayContactRefusal
  /** For the host's log only. */
  readonly detail?: string
}

const refuse = (reason: RelayContactRefusal, detail?: string): RelayContactRefused => ({ ok: false, reason, ...(detail !== undefined ? { detail } : {}) })

/** This host's pairing with R as R's pinned path takes it: in force and reviewed (L7 A). */
const usable = (relay: PairedPeer): boolean => relay.revokedAt === null && relay.review !== undefined

/** A GET to R itself, signed for R's address: the answer's status and JSON, or why there is none. */
async function getFromRelay(relay: PairedPeer, path: string, d: RelayContactDeps): Promise<{ readonly status: number; readonly json: unknown } | RelayContactRefused> {
  const url = `${relay.baseUrl.replace(/\/+$/, '')}${path}`
  let res: Response
  // The signer throws when this host's own card URL serves another host's card (#1214): R would refuse the claim anyway.
  try {
    res = await d.peerFetch(url, { method: 'GET', headers: d.sign({ url, method: 'GET' }), signal: AbortSignal.timeout(d.timeoutMs) })
  } catch (error) {
    return refuse('unreachable', error instanceof Error ? error.message : String(error))
  }
  const text = await res.text().catch(() => '')
  try { return { status: res.status, json: JSON.parse(text) as unknown } } catch { return { status: res.status, json: undefined } }
}

/**
 * R's offers for this host (§4.3, §8), each read under the key this host pinned for R as `readRelayOffer` reads it. An
 * offer that does not read, or names another key for R, is dropped.
 * @param relay this host's pairing with R
 * @param d how to reach R, sign for it, and the clock
 * @returns the offers, or why there are none to read
 */
export async function relayOffersFrom(relay: PairedPeer, d: RelayContactDeps): Promise<{ readonly ok: true; readonly offers: readonly RelayContactOffer[] } | RelayContactRefused> {
  if (!usable(relay)) return refuse('relay-pairing')
  const got = await getFromRelay(relay, RELAY_OFFERS_PATH, d)
  if ('ok' in got) return got
  if (got.status === 404) return refuse('refused')
  if (got.status === 429) return refuse('busy')
  const body = got.json as { readonly ok?: unknown; readonly offers?: unknown } | null | undefined
  if (got.status !== 200 || typeof body !== 'object' || body === null || body.ok !== true || !Array.isArray(body.offers)) return refuse('answer', `HTTP ${String(got.status)}`)
  const relayKeyFp = hostKeyFingerprint(relay.publicKey)
  const offers: RelayContactOffer[] = []
  for (const offer of body.offers as readonly unknown[]) {
    const fields = readRelayOffer(offer, relay.publicKey)
    if (fields === undefined || fields.relayKeyFp !== relayKeyFp) continue
    const { text, signature } = offer as RelayOffer
    offers.push({ offer: { text, signature }, fields })
  }
  return { ok: true, offers }
}

/**
 * The offers this host may propose to the invite's host under (§4.3): the grant opens `pair`; this host is its source and
 * the invite's key its target, at an address the invite lists; and neither grant of the pair is held here, since a grant
 * id is confirmed again only on the pairings it pins (§12).
 * @param offers R's offers as `relayOffersFrom` read them
 * @param input this host's key fingerprint, the invite, and whether this host holds a grant id
 * @returns the offers that fit, in R's order
 */
export function offersForInvite(offers: readonly RelayContactOffer[], input: {
  readonly ownKeyFp: string
  readonly invite: Pick<PairInvite, 'fingerprint' | 'addresses'>
  readonly held: (grantId: string) => boolean
}): RelayContactOffer[] {
  return offers.filter(({ fields }) => GRANT_ID.test(fields.grant[0]) && GRANT_ID.test(fields.reverse[0]) && fields.grant[2].includes('pair')
    && fields.sourceKeyFp === input.ownKeyFp && fields.targetKeyFp === input.invite.fingerprint && input.invite.addresses.includes(fields.targetUrl)
    && !input.held(fields.grant[0]) && !input.held(fields.reverse[0]))
}

/**
 * A host's card as R reads it under one of this host's grants (§4.1): a card whose self-signature verifies, under a key
 * this host already holds for that host. R may hand back any card; the key is the anchor.
 * @param relay this host's pairing with R
 * @param grantId the grant whose target's card R reads
 * @param holds whether a card's key is the one this host holds for its target
 * @param other what to log when it is not
 * @param d how to reach R, sign for it, and the clock
 * @returns the verified card, or why there is none
 */
async function relayCardUnder(relay: PairedPeer, grantId: string, holds: (publicKey: string) => boolean, other: string, d: RelayContactDeps): Promise<{ readonly ok: true; readonly card: A2aPeerCard } | RelayContactRefused> {
  if (!usable(relay)) return refuse('relay-pairing')
  if (!GRANT_ID.test(grantId)) return refuse('answer', 'grant id')
  const got = await getFromRelay(relay, `${RELAY_FORWARD_PATH}/${grantId}/card`, d)
  if ('ok' in got) return got
  if (got.status === 404) return refuse('refused')
  if (got.status === 429) return refuse('busy')
  if (got.status === 502) return refuse('unreachable', 'the relay could not read the card')
  if (got.status !== 200) return refuse('answer', `HTTP ${String(got.status)}`)
  const card = verifyCard(got.json, d.now())
  if (!card.ok) return refuse('answer', `card ${card.reason}`)
  if (!holds(card.card.publicKey)) return refuse('card', other)
  return { ok: true, card: card.card }
}

/**
 * B's card as R reads it (§4.1), held to the invite: the invite's fingerprint, which A's owner got from B by a way
 * independent of R, is the anchor.
 * @param relay this host's pairing with R
 * @param offer the offer this host proposes under; its grant names the card's host as the target
 * @param invite the invite B's owner issued
 * @param d how to reach R, sign for it, and the clock
 * @returns B's verified card, or why there is none
 */
export async function relayCardFrom(relay: PairedPeer, offer: RelayContactOffer, invite: Pick<PairInvite, 'fingerprint'>, d: RelayContactDeps): Promise<{ readonly ok: true; readonly card: A2aPeerCard } | RelayContactRefused> {
  return relayCardUnder(relay, offer.fields.grant[0], key => inviteMatchesKey(invite, key), 'the card\'s key is not the invite\'s', d)
}

/**
 * #1477 3b-5 slice 6 (§13 item 6): a paired host's card as R reads it, held to the key this host pinned for it at
 * pairing. A card under another key is no card.
 * @param relay this host's pairing with R
 * @param grantId this host's sender grant to the paired host
 * @param pinnedKey the paired host's key as this host pinned it
 * @param d how to reach R, sign for it, and the clock
 * @returns the paired host's verified card, or why there is none
 */
export async function relayCardPinned(relay: PairedPeer, grantId: string, pinnedKey: string, d: RelayContactDeps): Promise<{ readonly ok: true; readonly card: A2aPeerCard } | RelayContactRefused> {
  return relayCardUnder(relay, grantId, key => key === pinnedKey, 'the card\'s key is not the one pinned at pairing', d)
}
