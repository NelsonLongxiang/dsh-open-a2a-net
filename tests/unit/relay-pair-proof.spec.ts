// @vitest-environment node
/** #1477 3b-5: the invite proof and B's receipt for a pairing through R — the frozen vectors of docs/design/1477-relay-first-contact.md §5.2, §5.3. */
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodePublicKey } from '../../src/card.ts'
import { hostKeyFingerprint } from '../../src/pair-intake.ts'
import { inviteIdOf, inviteProofHolds, inviteProofOf, pairPendingHolds, pairPendingText, signPairPending, type PairPendingFields } from '../../src/relay-pair-proof.ts'

// A's and B's keys are the offer vector's (design §8): seeds 0x40…0x5f and 0x60…0x7f, made with the hop vector's PKCS#8 prefix.
const keyFrom = (from: number) => createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(Array.from({ length: 32 }, (_, i) => from + i))]),
  format: 'der', type: 'pkcs8',
})
const A_FP = '788de5096f8b530eef97a4015cffb7cfeb260c23795b846bf8112682a93b1101'
const B_FP = 'c7c4c473d09d1bdb37e2a6c5aae8dc137b666abf926c4ca9c8f0a177c5e31a62'
const B_PUBLIC = 'MCowBQYDK2VwAyEAF0VTtFbd38aQjsqxwQH+arIeK6oGF3lbfUOmNIKZP9U='
const NONCE = '000102030405060708090a0b0c0d0e0f'
const PAIR_ID = 'pair_00000000000000e1'
const INVITE_ID = 'd65df89f702eec58ca3c7bf2001c9ffc7cd80553ae01d42a799ba26756142d96'
const PROOF = '666360ac3693679994cf4e99524e2f4205befb85b8677ec24980607974559600'
const RECEIPT: PairPendingFields = { pairId: PAIR_ID, inviteId: INVITE_ID, sourceKeyFp: A_FP, targetKeyFp: B_FP, state: 'pending', ts: '1766275200000' }
const RECEIPT_TEXT = `["a2a-pair-pending/1","${PAIR_ID}","${INVITE_ID}","${A_FP}","${B_FP}","pending","1766275200000"]`
const ACK = 'GOGdl+uUHKDpCK1rSCq+hHY79YsNQdkZ/aq/rTIRaxYov9XM4WywgutNRPlkIFoT45lOdZdBIpkbIvzGbepWBg=='

describe('#1477 3b-5 invite proof (design §5.2)', () => {
  const bound = { pairId: PAIR_ID, sourceKeyFp: A_FP, targetKeyFp: B_FP }

  it('frozen vector: the id is the nonce\'s SHA-256 and the proof an HMAC keyed by the nonce, both lower-case hex', () => {
    expect([hostKeyFingerprint(encodePublicKey(createPublicKey(keyFrom(0x40)))), hostKeyFingerprint(encodePublicKey(createPublicKey(keyFrom(0x60))))]).toEqual([A_FP, B_FP])
    expect(inviteIdOf(NONCE)).toBe(INVITE_ID)
    expect(inviteProofOf(NONCE, bound)).toBe(PROOF)
    expect(inviteProofHolds(NONCE, bound, PROOF)).toBe(true)
  })

  it('holds only for the same nonce, pairing and two keys, written as lower-case hex', () => {
    const other = '00'.repeat(16)
    for (const [nonce, f] of [
      [other, bound], [NONCE, { ...bound, pairId: 'pair_00000000000000e2' }], [NONCE, { ...bound, sourceKeyFp: B_FP }], [NONCE, { ...bound, targetKeyFp: A_FP }],
    ] as const) expect(inviteProofHolds(nonce, f, PROOF)).toBe(false)
    for (const proof of [PROOF.toUpperCase(), PROOF.slice(2), `${PROOF}00`, undefined, 1]) expect(inviteProofHolds(NONCE, bound, proof)).toBe(false)
  })
})

describe('#1477 3b-5 B\'s receipt (design §5.3)', () => {
  it('frozen vector: the text, and B\'s signature over it, which holds under B\'s public key', () => {
    expect(encodePublicKey(createPublicKey(keyFrom(0x60)))).toBe(B_PUBLIC)
    expect(pairPendingText(RECEIPT)).toBe(RECEIPT_TEXT)
    expect(signPairPending(RECEIPT, keyFrom(0x60))).toBe(ACK)
    expect(pairPendingHolds(RECEIPT, ACK, B_PUBLIC)).toBe(true)
  })

  it('does not hold for another state, time, invite or key: R can change none of them', () => {
    for (const f of [{ ...RECEIPT, state: 'paired' as const }, { ...RECEIPT, ts: '1766275200001' }, { ...RECEIPT, inviteId: PROOF }, { ...RECEIPT, sourceKeyFp: B_FP }]) {
      expect(pairPendingHolds(f, ACK, B_PUBLIC)).toBe(false)
    }
    expect(pairPendingHolds(RECEIPT, ACK, encodePublicKey(createPublicKey(keyFrom(0x40))))).toBe(false)
    // Only the base64 text: the same bytes as an array are not B's answer.
    for (const ack of [undefined, [...Buffer.from(ACK, 'base64')]]) expect(pairPendingHolds(RECEIPT, ack, B_PUBLIC)).toBe(false)
    expect(pairPendingHolds({ ...RECEIPT, state: 'paired' }, signPairPending({ ...RECEIPT, state: 'paired' }, keyFrom(0x60)), B_PUBLIC)).toBe(true)
  })
})
