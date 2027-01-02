/**
 * #1477 3b-5 (docs/design/1477-relay-first-contact.md §5.2, §5.3): what A and B add to a pairing that goes through R.
 * A proves it holds B's invite without the nonce crossing R: it sends the invite's id, the nonce's SHA-256, and a proof,
 * an HMAC-SHA256 keyed by the nonce over the pairing's id and both keys' fingerprints. R can then neither spend the invite
 * on B's direct face, which takes only the nonce, nor bind the proof to another key. B answers with a receipt its node key
 * signs over the pairing's id, the invite's id, both fingerprints, the state and the time, so R can neither change the
 * state nor answer a retry in B's name. Texts are the JSON text of tagged arrays, as the hop's proof and the offer write
 * theirs (src/relay-hop.ts, src/relay-offer.ts); the time is a decimal string of epoch milliseconds, the HMAC lower-case
 * hex and the signature standard base64. Frozen vectors: the design §5.2 and §5.3.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-pair-proof
 */
import { createHash, createHmac, sign as edSign, timingSafeEqual } from 'node:crypto';
import { verifiesUnder } from "./origin-claim.js";
export const INVITE_PROOF_TAG = 'a2a-pair-invite-proof/1';
export const PAIR_PENDING_TAG = 'a2a-pair-pending/1';
const HEX64 = /^[0-9a-f]{64}$/;
/**
 * The invite's id A sends through R in place of the nonce.
 * @param nonce the nonce as the invite carries it
 * @returns its SHA-256 over UTF-8, in lower-case hex
 */
export const inviteIdOf = (nonce) => createHash('sha256').update(nonce, 'utf8').digest('hex');
/**
 * A's proof that it holds the invite.
 * @param nonce the invite's nonce, the HMAC's key (UTF-8)
 * @param f what the proof binds
 * @returns HMAC-SHA256 over the JSON text of `["a2a-pair-invite-proof/1", pairId, sourceKeyFp, targetKeyFp]`, in lower-case hex
 */
export const inviteProofOf = (nonce, f) => createHmac('sha256', Buffer.from(nonce, 'utf8')).update(JSON.stringify([INVITE_PROOF_TAG, f.pairId, f.sourceKeyFp, f.targetKeyFp]), 'utf8').digest('hex');
/**
 * B checks a proof against the nonce it kept, in constant time.
 * @param nonce the nonce of the invite the proof's id names
 * @param f what the proof should bind
 * @param proof as A sent it
 */
export function inviteProofHolds(nonce, f, proof) {
    if (typeof proof !== 'string' || !HEX64.test(proof))
        return false;
    return timingSafeEqual(Buffer.from(inviteProofOf(nonce, f), 'hex'), Buffer.from(proof, 'hex'));
}
/**
 * The exact text B signs.
 * @param f what the receipt says
 */
export const pairPendingText = (f) => JSON.stringify([PAIR_PENDING_TAG, f.pairId, f.inviteId, f.sourceKeyFp, f.targetKeyFp, f.state, f.ts]);
/**
 * B signs its receipt.
 * @param f what the receipt says
 * @param privateKey B's node key (Ed25519)
 * @returns the signature, standard base64
 */
export const signPairPending = (f, privateKey) => edSign(undefined, Buffer.from(pairPendingText(f), 'utf8'), privateKey).toString('base64');
/**
 * A checks B's receipt under the key whose fingerprint it checked against the invite.
 * @param f what A expects the receipt to say, with the state and the time B's answer gives
 * @param ack the signature as B's answer gives it
 * @param publicKey B's key, SPKI DER in base64
 */
export const pairPendingHolds = (f, ack, publicKey) => typeof ack === 'string' && verifiesUnder(publicKey, pairPendingText(f), ack);
