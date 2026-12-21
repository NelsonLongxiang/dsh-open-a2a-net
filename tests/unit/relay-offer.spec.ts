// @vitest-environment node
/** #1477 3b-5: the relay's offer of a grant pair — the frozen vector of docs/design/1477-relay-first-contact.md §8. */
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { verifiesUnder } from '../../src/origin-claim.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { relayOfferGrant, relayOfferText, signRelayOffer, type RelayOfferFields } from '../../src/relay-offer.ts'
import type { RelayGrant } from '../../src/relay-grants.ts'

// The frozen vector (design §8), computed with plain Node crypto: Ed25519 signatures are deterministic. R's key is the one
// the hop's vectors use (docs/design/1477-relay-hop.md §4); the source's and the target's keys have the seeds 0x40…0x5f
// and 0x60…0x7f.
const SEED = '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f'
const RELAY = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + SEED, 'hex'), format: 'der', type: 'pkcs8' })
const RELAY_PUBLIC = 'MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc='
const PERIOD = ['2025-12-21T00:00:00.000Z', '2026-01-21T00:00:00.000Z'] as const
const FIELDS: RelayOfferFields = {
  relayKeyFp: '824c89aa8efb95ef93629b4519599129cace4adac9a6180daba31ceed41ecee6',
  ts: '1766275200000',
  grant: ['grant_00000000000000c3', '3', ['direct', 'pair', 'check'], ...PERIOD],
  reverse: ['grant_00000000000000d4', '1', ['direct', 'pair'], ...PERIOD],
  sourceKeyFp: '788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101',
  sourceUrl: 'https://host-a.example.invalid',
  targetKeyFp: 'c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62',
  targetUrl: 'https://host-b.example.invalid/mount',
}
const TEXT = '["a2a-relay-offer/1","824c89aa8efb95ef93629b4519599129cace4adac9a6180daba31ceed41ecee6","1766275200000",'
  + '["grant_00000000000000c3","3",["direct","pair","check"],"2025-12-21T00:00:00.000Z","2026-01-21T00:00:00.000Z"],'
  + '["grant_00000000000000d4","1",["direct","pair"],"2025-12-21T00:00:00.000Z","2026-01-21T00:00:00.000Z"],'
  + '"788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101","https://host-a.example.invalid",'
  + '"c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62","https://host-b.example.invalid/mount"]'
const SIGNATURE = '5UOI7W3buxeBZmL3T7Y0Lmr0xGafYMK91txaR1IopkLTtMs9huS1ICJ50H/OkazX1jx/X1/UAaPhjctU+UalBw=='

const keyFrom = (from: number) => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(Array.from({ length: 32 }, (_, i) => from + i))]),
  format: 'der', type: 'pkcs8',
})
const fingerprintOf = (from: number) => hostKeyFingerprint(encodePublicKey(createPublicKey(keyFrom(from))))

describe('#1477 3b-5 relay offer (design §8)', () => {
  it('frozen vector: the text, and R\'s signature over it, which holds under R\'s public key', () => {
    expect(encodePublicKey(createPublicKey(RELAY))).toBe(RELAY_PUBLIC)
    expect([hostKeyFingerprint(RELAY_PUBLIC), fingerprintOf(0x40), fingerprintOf(0x60)]).toEqual([FIELDS.relayKeyFp, FIELDS.sourceKeyFp, FIELDS.targetKeyFp])
    expect(relayOfferText(FIELDS)).toBe(TEXT)
    expect(signRelayOffer(FIELDS, RELAY)).toEqual({ text: TEXT, signature: SIGNATURE })
    expect(verifiesUnder(RELAY_PUBLIC, TEXT, SIGNATURE)).toBe(true)
    expect(verifiesUnder(RELAY_PUBLIC, TEXT.replace('"3"', '"4"'), SIGNATURE)).toBe(false)
  })

  it('names a row of the grants book by its id, generation as a decimal string, scope and period, as stored', () => {
    const row = {
      id: 'grant_00000000000000c3', role: 'relay', sourcePairId: 'pair_00000000000000a1', targetPairId: 'pair_00000000000000b2',
      scope: ['direct', 'pair', 'check'], notBefore: PERIOD[0], expiresAt: PERIOD[1], pinned: {}, generation: 3,
      review: { by: 'browser-owner', at: PERIOD[0] }, revokedAt: null,
    } as unknown as RelayGrant
    expect(relayOfferGrant(row)).toEqual(FIELDS.grant)
  })
})
