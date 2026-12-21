// @vitest-environment node
/** #1477 3b-5 slice 3b: what B checks on a pairing proposal that came through R (docs/design/1477-relay-first-contact.md §5.1, items 2 to 5). */
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { signOriginClaim } from '../../src/origin-claim.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import type { PairedPeer } from '../../src/paired-peers.ts'
import { signRelayHop } from '../../src/relay-hop.ts'
import { readRelayOfferHeader, relayOfferHeader, signRelayOffer, type RelayOfferFields, type RelayOfferGrant } from '../../src/relay-offer.ts'
import { checkRelayedProposal, type RelayedProposalInput } from '../../src/relay-pair-intake.ts'

const keys = () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { privateKey, publicKey: encodePublicKey(publicKey) } }
const R = keys(), A = keys(), B = keys(), OTHER = keys()
const fp = (k: { readonly publicKey: string }): string => hostKeyFingerprint(k.publicKey)!
const NOW = 1_766_275_200_000
const DAY = 86_400_000
const iso = (t: number) => new Date(t).toISOString()
const A_URL = 'https://host-a.example.invalid'
const B_URL = 'https://host-b.example.invalid'
const PATH = '/a2a/pair/propose'
const RELAY_ROW: PairedPeer = {
  id: 'pair_00000000000000b2', name: 'host-r', baseUrl: 'https://host-r.example.invalid', team: 'zone-r', publicKey: R.publicKey,
  fingerprint: 'ffffffff', audiences: [], pairedAt: iso(NOW - 2 * DAY), revokedAt: null,
  verifiedCallerUrls: ['https://host-r.example.invalid'], review: { by: 'browser-owner', at: iso(NOW - 2 * DAY), basis: 'pairing-confirmation' },
}
const GRANT: RelayOfferGrant = ['grant_00000000000000c3', '3', ['direct', 'pair'], iso(NOW - DAY), iso(NOW + 30 * DAY)]
const cardOf = (key: KeyObject, team = 'alpha') =>
  signCard({ name: 'Host A', session: 'sess-a', team, capabilities: { route: true }, expiresAt: NOW + DAY }, key)

/** What A, R and the wire put in the request; each defaults to a proposal B takes. */
interface Build {
  readonly claimKey?: KeyObject
  readonly caller?: string
  readonly claimAt?: number
  readonly card?: unknown
  readonly fromUrl?: string
  /** The body as sent, from the body A signed. */
  readonly sent?: (signed: string) => string
  readonly hopKey?: KeyObject
  readonly hopAt?: number
  readonly hopGrant?: string
  readonly hopGeneration?: number
  readonly offerKey?: KeyObject
  readonly offer?: Partial<RelayOfferFields>
  /** The offer's header lines, from its value. */
  readonly offerLines?: (value: string) => string[]
  readonly extraLines?: readonly string[]
}

function proposal(b: Build = {}, over: Partial<RelayedProposalInput> = {}): RelayedProposalInput {
  const card = b.card ?? cardOf(A.privateKey)
  const fromUrl = b.fromUrl ?? A_URL
  const signed = JSON.stringify({ invite: { id: '0'.repeat(64), fingerprint: fp(B), proof: '0'.repeat(64) }, fromUrl, blueprint: {}, card })
  const claim = signOriginClaim({ url: B_URL + PATH, method: 'POST', body: signed }, {
    caller: b.caller ?? 'alpha', callerUrl: A_URL, privateKey: b.claimKey ?? A.privateKey, unbound: false, now: b.claimAt ?? NOW,
  })
  const claimLines = Object.entries(claim).flat()
  const hop = signRelayHop({ relayKeyId: RELAY_ROW.id, grantId: b.hopGrant ?? GRANT[0], generation: b.hopGeneration ?? 3 },
    { method: 'POST', url: PATH, rawHeaders: claimLines }, b.hopKey ?? R.privateKey, b.hopAt ?? NOW)
  if (!hop.ok) throw new Error(hop.reason)
  const offer = signRelayOffer({
    relayKeyFp: fp(R), ts: String(NOW), grant: GRANT, reverse: ['grant_00000000000000d4', '1', ['direct', 'pair'], GRANT[3], GRANT[4]],
    sourceKeyFp: fp(A), sourceUrl: A_URL, targetKeyFp: fp(B), targetUrl: B_URL, ...b.offer,
  }, b.offerKey ?? R.privateKey)
  const value = relayOfferHeader(offer)
  return {
    request: { method: 'POST', url: PATH, rawHeaders: [...claimLines, ...Object.entries(hop.headers).flat(), ...(b.offerLines?.(value) ?? ['X-A2A-Grant-Offer', value]), ...(b.extraLines ?? [])] },
    rawBody: Buffer.from(b.sent?.(signed) ?? signed, 'utf8'), card, fromUrl, ownKeyFp: fp(B), audiences: [B_URL], now: NOW, ...over,
  }
}
/** `null`: this host holds no pairing by R's id. */
const book = (row: PairedPeer | null = RELAY_ROW) => (id: string): PairedPeer | undefined => (row !== null && id === row.id ? row : undefined)

describe('#1477 3b-5 §5.1: B checks a proposal that came through R', () => {
  it('takes one with R\'s hop and offer for this host and A\'s own card, claim and address', () => {
    const input = proposal()
    const value = input.request.rawHeaders[input.request.rawHeaders.indexOf('X-A2A-Grant-Offer') + 1]
    expect(checkRelayedProposal(input, book())).toEqual({
      ok: true,
      proposal: {
        relayPairId: RELAY_ROW.id, offer: readRelayOfferHeader(value), card: expect.objectContaining({ publicKey: A.publicKey, team: 'alpha' }), sourceKeyFp: fp(A),
        offerFields: expect.objectContaining({ grant: GRANT, sourceKeyFp: fp(A), targetKeyFp: fp(B), relayKeyFp: fp(R) }),
      },
    })
    // The address R holds for A may carry a path: B compares origins.
    expect(checkRelayedProposal(proposal({ offer: { sourceUrl: `${A_URL}/mount` } }), book()).ok).toBe(true)
  })

  it('refuses, naming why, when any one check fails', () => {
    const cases: Array<[string, RelayedProposalInput, ReturnType<typeof book>, string]> = [
      // Item 2: the hop.
      ['no hop at all', proposal({}, { request: { ...proposal().request, rawHeaders: proposal().request.rawHeaders.filter((_, i, all) => !/^x-a2a-relay-/i.test(all[i - (i % 2)]!)) } }), book(), 'input'],
      ['a relay header the hop does not cover', proposal({ extraLines: ['X-A2A-Relay-Note', 'x'] }), book(), 'input'],
      // Item 3: R's pairing here.
      ['R not paired here', proposal(), book(null), 'relay-pairing'],
      ['R\'s pairing revoked', proposal(), book({ ...RELAY_ROW, revokedAt: iso(NOW - 1) }), 'relay-pairing'],
      ['R\'s pairing not reviewed', proposal(), book({ ...RELAY_ROW, review: undefined }), 'relay-pairing'],
      ['R\'s pairing without confirmed addresses', proposal(), book({ ...RELAY_ROW, verifiedCallerUrls: undefined }), 'relay-pairing'],
      ['the hop signed by another key', proposal({ hopKey: OTHER.privateKey }), book(), 'bad-sig'],
      ['the hop six minutes old', proposal({ hopAt: NOW - 6 * 60_000 }), book(), 'stale'],
      ['the hop for another host', proposal({}, { audiences: ['https://host-c.example.invalid'] }), book(), 'audience'],
      // Item 4: R's offer.
      ['no offer', proposal({ offerLines: () => [] }), book(), 'offer'],
      ['the offer twice', proposal({ offerLines: value => ['X-A2A-Grant-Offer', value, 'x-a2a-grant-offer', value] }), book(), 'offer'],
      ['the offer signed by another key', proposal({ offerKey: OTHER.privateKey }), book(), 'offer'],
      ['the offer naming another R', proposal({ offer: { relayKeyFp: fp(OTHER) } }), book(), 'offer'],
      ['the hop under another grant', proposal({ hopGrant: 'grant_00000000000000c4' }), book(), 'grant'],
      ['the hop under another generation', proposal({ hopGeneration: 4 }), book(), 'grant'],
      ['a grant without pair', proposal({ offer: { grant: [GRANT[0], GRANT[1], ['direct'], GRANT[3], GRANT[4]] } }), book(), 'grant'],
      ['a grant to another host', proposal({ offer: { targetKeyFp: fp(OTHER) } }), book(), 'grant'],
      ['the hop before the grant starts', proposal({ offer: { grant: [GRANT[0], GRANT[1], GRANT[2], iso(NOW + 1), GRANT[4]] } }), book(), 'period'],
      ['the hop after the grant ends', proposal({ offer: { grant: [GRANT[0], GRANT[1], GRANT[2], GRANT[3], iso(NOW - 1)] } }), book(), 'period'],
      // Item 5: A.
      ['a card that does not verify', proposal({ card: { ...cardOf(A.privateKey), name: 'Host B' } }), book(), 'card'],
      ['an expired card', proposal({ card: signCard({ name: 'Host A', session: 'sess-a', team: 'alpha', capabilities: {}, expiresAt: NOW }, A.privateKey) }), book(), 'card'],
      ['the claim signed by another key', proposal({ claimKey: OTHER.privateKey }), book(), 'claim'],
      ['the claim six minutes old', proposal({ claimAt: NOW - 6 * 60_000 }), book(), 'claim'],
      ['a body other than the one signed', proposal({ sent: signed => signed.replace('"fromUrl"', '"fromUrl" ') }), book(), 'claim'],
      ['another key\'s card and claim', proposal({ card: cardOf(OTHER.privateKey), claimKey: OTHER.privateKey }), book(), 'source'],
      ['a card of another team', proposal({ card: cardOf(A.privateKey, 'gamma') }), book(), 'source'],
      ['fromUrl at another origin', proposal({ fromUrl: 'https://host-c.example.invalid' }), book(), 'source'],
      ['A at another origin than R holds for it', proposal({ offer: { sourceUrl: 'https://host-c.example.invalid' } }), book(), 'source'],
    ]
    for (const [name, input, peer, reason] of cases) expect(checkRelayedProposal(input, peer), name).toEqual({ ok: false, reason })
  })
})
