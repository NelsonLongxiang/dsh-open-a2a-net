// @vitest-environment node
/**
 * #1477 3b-5 slice 4: what A reads from the relay R before it proposes to B through R (docs/design/1477-relay-first-contact.md
 * §3 step 2, §4.1, §4.3), against a fake R that hands back the frozen offer of §8.
 */
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodePublicKey, signCard } from '../../src/card.ts'
import { offersForInvite, relayCardFrom, relayCardPinned, relayOffersFrom, type RelayContactDeps, type RelayContactOffer } from '../../src/faces/relay-contact.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import type { PairedPeer } from '../../src/paired-peers.ts'
import { signRelayOffer, type RelayOfferFields } from '../../src/relay-offer.ts'

// The keys of the offer vector (design §8): R's seed is 0x20…0x3f, A's 0x40…0x5f, B's 0x60…0x7f.
const keyFrom = (from: number) => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(Array.from({ length: 32 }, (_, i) => from + i))]),
  format: 'der', type: 'pkcs8',
})
const RELAY = keyFrom(0x20), A = keyFrom(0x40), B = keyFrom(0x60)
const publicOf = (key: KeyObject) => encodePublicKey(createPublicKey(key))
const fingerprintOf = (key: KeyObject) => hostKeyFingerprint(publicOf(key))!
const PERIOD = ['2025-12-21T00:00:00.000Z', '2026-01-21T00:00:00.000Z'] as const
const FIELDS: RelayOfferFields = {
  relayKeyFp: fingerprintOf(RELAY), ts: '1766275200000',
  grant: ['grant_00000000000000c3', '3', ['direct', 'pair', 'check'], ...PERIOD],
  reverse: ['grant_00000000000000d4', '1', ['direct', 'pair'], ...PERIOD],
  sourceKeyFp: fingerprintOf(A), sourceUrl: 'https://host-a.example.invalid',
  targetKeyFp: fingerprintOf(B), targetUrl: 'https://host-b.example.invalid/mount',
}
const NOW = 1766275200000 + 3_600_000
const R_URL = 'https://relay.example.invalid'
const OFFERS = `${R_URL}/a2a/relay/offers`
const CARD = `${R_URL}/a2a/relay/grant_00000000000000c3/card`
const INVITE = { fingerprint: FIELDS.targetKeyFp, addresses: ['https://host-b.example.invalid/mount'] }

/** A's pairing with R, as A's book holds it. */
const relayRow = (over: Partial<PairedPeer> = {}): PairedPeer => ({
  id: 'pair_00000000000000a2', name: 'relay', baseUrl: `${R_URL}/`, team: 'relay', publicKey: publicOf(RELAY), fingerprint: fingerprintOf(RELAY).slice(0, 8),
  audiences: [R_URL], pairedAt: PERIOD[0], revokedAt: null, verifiedCallerUrls: [R_URL],
  review: { by: 'browser-owner', at: PERIOD[0], basis: 'pairing-confirmation' }, ...over,
})

/** R as a function of the URL A asks for; what A sent is kept, with the claim it signed. */
function fakeRelay(answers: Readonly<Record<string, () => Response>>) {
  const seen: string[] = []
  const deps: RelayContactDeps = {
    peerFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      seen.push(`${init?.method ?? ''} ${url} [${(init?.headers as Record<string, string>)['X-Test-Claim'] ?? ''}]`)
      const answer = answers[url]
      if (answer === undefined) throw new Error(`no route to ${url}`)
      return answer()
    }) as typeof globalThis.fetch,
    sign: target => ({ 'X-Test-Claim': `${target.method} ${target.url}` }),
    now: () => NOW,
    timeoutMs: 1000,
  }
  return { deps, seen }
}
const json = (status: number, value: unknown) => () => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

describe('#1477 3b-5 slice 4: A reads R\'s offers and B\'s card through R', () => {
  it('reads R\'s offers under the key it pinned for R, with a claim signed for R\'s own address; an offer that does not read is dropped', async () => {
    const offer = signRelayOffer(FIELDS, RELAY)
    // The frozen vector: R hands back exactly the offer of design §8.
    expect(offer.signature).toBe('5UOI7W3buxeBZmL3T7Y0Lmr0xGafYMK91txaR1IopkLTtMs9huS1ICJ50H/OkazX1jx/X1/UAaPhjctU+UalBw==')
    const { deps, seen } = fakeRelay({ [OFFERS]: json(200, { ok: true, offers: [
      signRelayOffer(FIELDS, A),
      { ...offer, text: offer.text.replace('"3"', '"4"') },
      signRelayOffer({ ...FIELDS, relayKeyFp: fingerprintOf(A) }, RELAY),
      'not an offer',
      offer,
    ] }) })
    expect(await relayOffersFrom(relayRow(), deps)).toEqual({ ok: true, offers: [{ offer, fields: FIELDS }] })
    expect(seen).toEqual([`GET ${OFFERS} [GET ${OFFERS}]`])
  })

  it('says why there is nothing to read: R refused (404, as an older R does), no answer, an answer that does not read; a pairing not in force or not reviewed asks nothing', async () => {
    const at = (answer: () => Response) => fakeRelay({ [OFFERS]: answer })
    expect(await relayOffersFrom(relayRow(), at(json(404, { ok: false })).deps)).toEqual({ ok: false, reason: 'refused' })
    expect(await relayOffersFrom(relayRow(), at(json(429, { ok: false })).deps)).toEqual({ ok: false, reason: 'busy' })
    expect(await relayOffersFrom(relayRow(), at(() => { throw new Error('connect ECONNREFUSED') }).deps)).toEqual({ ok: false, reason: 'unreachable', detail: 'connect ECONNREFUSED' })
    for (const answer of [json(500, { ok: false }), json(200, { ok: false, offers: [] }), json(200, { ok: true }), () => new Response('<html>', { status: 200 })]) {
      expect(await relayOffersFrom(relayRow(), at(answer).deps)).toMatchObject({ ok: false, reason: 'answer' })
    }
    expect(await relayOffersFrom(relayRow(), at(json(200, { ok: true, offers: [] })).deps)).toEqual({ ok: true, offers: [] })
    for (const row of [relayRow({ revokedAt: PERIOD[1] }), relayRow({ review: undefined })]) {
      const { deps, seen } = at(json(200, { ok: true, offers: [] }))
      expect(await relayOffersFrom(row, deps)).toEqual({ ok: false, reason: 'relay-pairing' })
      expect(await relayCardFrom(row, { offer: signRelayOffer(FIELDS, RELAY), fields: FIELDS }, INVITE, deps)).toEqual({ ok: false, reason: 'relay-pairing' })
      expect(seen).toEqual([])
    }
  })

  it('keeps the offers that fit the invite: pair among the faces, this host the source, the invite\'s key the target at an address it lists, neither grant held here', () => {
    const of = (fields: RelayOfferFields): RelayContactOffer => ({ offer: { text: '', signature: '' }, fields })
    const fits = of(FIELDS)
    const other = 'grant_00000000000000e5'
    const offers = [
      of({ ...FIELDS, grant: [other, '1', ['direct', 'check'], ...PERIOD] }),
      of({ ...FIELDS, sourceKeyFp: fingerprintOf(RELAY) }),
      of({ ...FIELDS, targetKeyFp: fingerprintOf(A) }),
      of({ ...FIELDS, targetUrl: 'https://host-b.example.invalid' }),
      of({ ...FIELDS, grant: ['grant_00000000000000f6', ...FIELDS.grant.slice(1)] as unknown as RelayOfferFields['grant'] }),
      of({ ...FIELDS, reverse: ['grant_00000000000000f7', ...FIELDS.reverse.slice(1)] as unknown as RelayOfferFields['reverse'] }),
      fits,
    ]
    const held = new Set(['grant_00000000000000f6', 'grant_00000000000000f7'])
    expect(offersForInvite(offers, { ownKeyFp: FIELDS.sourceKeyFp, invite: INVITE, held: id => held.has(id) })).toEqual([fits])
    // A grant pair this host holds already is not offered again (design §12).
    expect(offersForInvite([fits], { ownKeyFp: FIELDS.sourceKeyFp, invite: INVITE, held: id => id === FIELDS.reverse[0] })).toEqual([])
  })

  it('hands back B\'s card as R reads it when its key is the invite\'s; another key, a card that does not verify, R\'s 404 and 502 are refused', async () => {
    const offer: RelayContactOffer = { offer: signRelayOffer(FIELDS, RELAY), fields: FIELDS }
    const cardOf = (key: KeyObject, over: Record<string, unknown> = {}) => ({ ...signCard({ name: 'Host B', session: 'sess-b', team: 'beta', expiresAt: NOW + 60_000 }, key), ...over })
    const at = (answer: () => Response) => fakeRelay({ [CARD]: answer })
    const taken = at(json(200, cardOf(B)))
    expect(await relayCardFrom(relayRow(), offer, INVITE, taken.deps)).toEqual({ ok: true, card: cardOf(B) })
    expect(taken.seen).toEqual([`GET ${CARD} [GET ${CARD}]`])
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(200, cardOf(A))).deps)).toEqual({ ok: false, reason: 'card', detail: 'the card\'s key is not the invite\'s' })
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(200, cardOf(B, { team: 'gamma' }))).deps)).toEqual({ ok: false, reason: 'answer', detail: 'card bad-signature' })
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(404, { ok: false })).deps)).toEqual({ ok: false, reason: 'refused' })
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(429, { ok: false })).deps)).toEqual({ ok: false, reason: 'busy' })
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(502, { ok: false, code: 'relay-unreachable' })).deps)).toMatchObject({ ok: false, reason: 'unreachable' })
    expect(await relayCardFrom(relayRow(), offer, INVITE, at(json(500, {})).deps)).toEqual({ ok: false, reason: 'answer', detail: 'HTTP 500' })
  })
})

describe('#1477 3b-5 slice 6: a paired host\'s card through R, held to the key pinned at pairing', () => {
  it('hands back the card when its key is the pinned one; another key, a card that does not verify, R\'s refusals, a malformed grant id and a pairing with R not in force or not reviewed are refused', async () => {
    const cardOf = (key: KeyObject, over: Record<string, unknown> = {}) => ({ ...signCard({ name: 'Host B', session: 'sess-b', team: 'beta', expiresAt: NOW + 60_000 }, key), ...over })
    const at = (answer: () => Response) => fakeRelay({ [CARD]: answer })
    const GRANT = 'grant_00000000000000c3'
    const taken = at(json(200, cardOf(B)))
    expect(await relayCardPinned(relayRow(), GRANT, publicOf(B), taken.deps)).toEqual({ ok: true, card: cardOf(B) })
    expect(taken.seen).toEqual([`GET ${CARD} [GET ${CARD}]`])
    expect(await relayCardPinned(relayRow(), GRANT, publicOf(B), at(json(200, cardOf(A))).deps)).toEqual({ ok: false, reason: 'card', detail: 'the card\'s key is not the one pinned at pairing' })
    expect(await relayCardPinned(relayRow(), GRANT, publicOf(B), at(json(200, cardOf(B, { team: 'gamma' }))).deps)).toEqual({ ok: false, reason: 'answer', detail: 'card bad-signature' })
    expect(await relayCardPinned(relayRow(), GRANT, publicOf(B), at(json(404, { ok: false })).deps)).toEqual({ ok: false, reason: 'refused' })
    expect(await relayCardPinned(relayRow(), GRANT, publicOf(B), at(json(502, { ok: false, code: 'relay-unreachable' })).deps)).toMatchObject({ ok: false, reason: 'unreachable' })
    const malformed = at(json(200, cardOf(B)))
    expect(await relayCardPinned(relayRow(), 'grant_x', publicOf(B), malformed.deps)).toEqual({ ok: false, reason: 'answer', detail: 'grant id' })
    expect(malformed.seen).toEqual([])
    for (const row of [relayRow({ revokedAt: PERIOD[1] }), relayRow({ review: undefined })]) {
      const { deps, seen } = at(json(200, cardOf(B)))
      expect(await relayCardPinned(row, GRANT, publicOf(B), deps)).toEqual({ ok: false, reason: 'relay-pairing' })
      expect(seen).toEqual([])
    }
  })
})
