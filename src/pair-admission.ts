/**
 * #838 Slice 2b — Receiver-side auto-admission contract on pair confirmation (opt-in, default OFF).
 *
 * Pure validation only (no I/O, no network, no mutation). When a receiving host has explicitly enabled
 * `pairReceiverAutoAdmit` and its browser owner confirms a pending paired blueprint (`POST /__dsh_a2a/pair`
 * `{ action: 'accept', pairId, admit: { canvas, member } }`), this module enforces that ONLY the exact party
 * cryptographically named in the signed paired blueprint (`half.other`) may be admitted to an existing local
 * canvas, pinned strictly to `half.other.publicKey` and anchored to the receiver's verified `observedFromUrl`
 * origin (never a caller-supplied `home`, `ownerKey`, alias, bare handle, CLI handle, or third-party host).
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/pair-admission
 */
import { canvasOwnerFingerprint } from './canvas-id.ts'
import { splitQualifiedMember, validMemberOwner } from './canvas-member.ts'
import type { PairHost } from './pair-blueprint.ts'
import { blueprintHttpUrl } from './superagent/host/staffing.ts'

/** What the receiving host's browser owner passes on `accept` to auto-admit the paired party onto one local canvas. */
export interface PairAutoAdmitInput {
  /** Existing local canvas name on the receiving host. */
  readonly canvas: string
  /** Qualified remote session member ref belonging strictly to `half.other`: `<peerTeam>/<8hex>@<peerFp8>`. */
  readonly member: string
}

/** Verified identity facts of the proposing party from the signed paired blueprint + live first-contact card. */
export interface VerifiedPairAdmissionParty {
  /** Signed `half.other` (`<peerTeam>@<fp8>` + Ed25519 SPKI public key) from the verified paired blueprint. */
  readonly other: PairHost
  /** Exact URL from which the receiving host fetched and signature-verified the proposer's live card on intake. */
  readonly observedFromUrl: string
  /** Receiving host's own Ed25519 public key (refuses self-admission). */
  readonly ownPublicKey: string
}

/** Validated, host-pinned admission plan ready to commit via `canvasStore.addMember(canvas, member, undefined, { ownerKey })`. */
export interface ValidatedPairAdmission {
  readonly canvas: string
  readonly member: string
  readonly ownerKey: string
  readonly ownerFingerprint: string
  /** Origin derived strictly from the receiver's verified `observedFromUrl` (never caller-supplied). */
  readonly observedHome: string
}

export type PairAdmissionValidation =
  | { readonly ok: true; readonly admission: ValidatedPairAdmission }
  | { readonly ok: false; readonly code: 'admit' | 'admit-scope'; readonly error: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const ALLOWED_ADMIT_KEYS = new Set(['canvas', 'member'])

/**
 * Validate a receiver-side auto-admission request strictly against the signed paired blueprint's `half.other`
 * and the receiver's verified `observedFromUrl`.
 *
 * Refuses:
 * - non-object input, missing fields, or ANY extra key (such as `home`, `ownerKey`, `publicKey`, or `handle`);
 * - bare/unqualified handles, local session IDs, CLI handles, or malformed refs;
 * - any fingerprint that does not match `half.other.publicKey` (third-party host);
 * - any team prefix that does not match `half.other.id`'s `<peerTeam>` (third-party team);
 * - self-admission (same public key as the receiving host);
 * - unverified or non-http(s) `observedFromUrl`.
 */
export function validatePairAutoAdmission(
  raw: unknown,
  party: VerifiedPairAdmissionParty,
): PairAdmissionValidation {
  if (!isRecord(raw)) {
    return { ok: false, code: 'admit', error: 'admit must be an object { canvas, member }' }
  }
  const extraKeys = Object.keys(raw).filter(k => !ALLOWED_ADMIT_KEYS.has(k))
  if (extraKeys.length > 0) {
    return { ok: false, code: 'admit', error: `admit carries unsupported field(s): ${extraKeys.join(', ')} (only canvas and member are allowed; home and ownerKey are derived strictly by the host)` }
  }
  const canvas = typeof raw.canvas === 'string' ? raw.canvas.trim() : ''
  const member = typeof raw.member === 'string' ? raw.member.trim() : ''
  if (canvas === '' || member === '') {
    return { ok: false, code: 'admit', error: 'admit requires non-empty canvas and member strings' }
  }
  if (!blueprintHttpUrl(party.observedFromUrl)) {
    return { ok: false, code: 'admit-scope', error: 'observed pairing callerUrl is not a valid http(s) URL' }
  }
  const observedHome = new URL(party.observedFromUrl).origin

  const otherAt = party.other.id.lastIndexOf('@')
  if (otherAt <= 0) {
    return { ok: false, code: 'admit-scope', error: 'paired blueprint host id is malformed' }
  }
  const expectedTeam = party.other.id.slice(0, otherAt)
  const expectedFp8 = party.other.id.slice(otherAt + 1)
  if (party.other.publicKey === party.ownPublicKey) {
    return { ok: false, code: 'admit-scope', error: 'cannot auto-admit this host\'s own public key' }
  }
  if (canvasOwnerFingerprint(party.other.publicKey) !== expectedFp8) {
    return { ok: false, code: 'admit-scope', error: 'paired blueprint host fingerprint does not match its public key' }
  }

  const parsed = splitQualifiedMember(member)
  if (parsed === undefined) {
    return { ok: false, code: 'admit-scope', error: `member ${member} must be a qualified remote session ref <team>/<8hex>@<fp8> belonging to the paired host` }
  }
  const memberTeam = parsed.handle.split('/')[0] ?? ''
  if (memberTeam !== expectedTeam) {
    return { ok: false, code: 'admit-scope', error: `member team ${memberTeam} does not match the paired blueprint host team ${expectedTeam}` }
  }
  if (parsed.fingerprint !== expectedFp8 || !validMemberOwner(member, party.other.publicKey)) {
    return { ok: false, code: 'admit-scope', error: `member fingerprint ${parsed.fingerprint} does not match the paired blueprint host ${party.other.id}` }
  }

  return {
    ok: true,
    admission: {
      canvas,
      member,
      ownerKey: party.other.publicKey,
      ownerFingerprint: expectedFp8,
      observedHome,
    },
  }
}
