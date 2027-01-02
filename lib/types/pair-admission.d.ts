import type { PairHost } from './pair-blueprint.ts';
/** Verified identity facts of the proposing party from the signed paired blueprint + live first-contact card. */
export interface VerifiedPairAdmissionParty {
    /** Signed `half.other` (`<peerTeam>@<fp8>` + Ed25519 SPKI public key) from the verified paired blueprint. */
    readonly other: PairHost;
    /** Exact URL from which the receiving host fetched and signature-verified the proposer's live card on intake. */
    readonly observedFromUrl: string;
    /** Receiving host's own Ed25519 public key (refuses self-admission). */
    readonly ownPublicKey: string;
}
/** Validated, host-pinned admission plan ready to commit onto `CanvasStore`. */
export type ValidatedPairAdmission = {
    readonly kind: 'member';
    readonly canvas: string;
    readonly member: string;
    readonly ownerKey: string;
    readonly ownerFingerprint: string;
    /** Origin derived strictly from the receiver's verified `observedFromUrl` (never caller-supplied). */
    readonly observedHome: string;
} | {
    readonly kind: 'requester';
    readonly canvas: string;
    readonly requester: string;
    readonly ownerKey: string;
    readonly ownerFingerprint: string;
    /** Canonical root origin derived strictly from the receiver's verified `observedFromUrl` (never caller-supplied). */
    readonly observedHome: string;
};
export type PairAdmissionValidation = {
    readonly ok: true;
    readonly admission: ValidatedPairAdmission;
} | {
    readonly ok: false;
    readonly code: 'admit' | 'admit-scope';
    readonly error: string;
};
/**
 * Validate a receiver-side auto-admission request strictly against the signed paired blueprint's `half.other`
 * and the receiver's verified `observedFromUrl`.
 *
 * Refuses:
 * - non-object input, missing fields, both `member` and `requester` together, or ANY extra key (`home`, `ownerKey`, `publicKey`, `handle`, etc.);
 * - for `member`: bare/unqualified handles, local session IDs, CLI handles, third-party host fingerprints, or third-party team prefixes;
 * - for `requester`: non-CLI handles or non-root `observedFromUrl` (mounted sub-paths cannot anchor `/a2a/cli/<handle>`);
 * - self-admission (same public key as the receiving host);
 * - unverified or non-http(s) `observedFromUrl`.
 */
export declare function validatePairAutoAdmission(raw: unknown, party: VerifiedPairAdmissionParty): PairAdmissionValidation;
