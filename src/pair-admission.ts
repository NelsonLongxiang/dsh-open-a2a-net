/**
 * #838 Slice 2b / 2c — Receiver-side auto-admission contract on pair confirmation (opt-in, default OFF).
 *
 * Pure validation only (no I/O, no network, no mutation). When a receiving host has explicitly enabled
 * `pairReceiverAutoAdmit` and its browser owner confirms a pending paired blueprint (`POST /__dsh_a2a/pair`
 * `{ action: 'accept', pairId, admit }`), this module enforces that ONLY the exact party cryptographically
 * named in the signed paired blueprint (`half.other`) may be admitted to an existing local canvas:
 * - S2b (`admit: { canvas, member }`): qualified remote session member `<peerTeam>/<8hex>@<peerFp8>`,
 *   pinned strictly to `half.other.publicKey`;
 * - S2c (`admit: { canvas, requester }`): external CLI requester `<agent-name>/<16hex>` (`CLI_HANDLE_RE`)
 *   on a superagent team canvas, anchored strictly to the receiver's verified root-origin `observedFromUrl`
 *   (and verified against a live signed CLI card served by that exact paired host at `accept` time).
 *
 * Caller-supplied `home`, `ownerKey`, `publicKey`, `handle`, extra keys, mixed `member`+`requester`,
 * third-party hosts/teams, and self-admission are always refused.
 *
 * @module @nelsonlongxiang/dsh-open-a2a-net/pair-admission
 */
import { canvasOwnerFingerprint } from './canvas-id.ts'
import { splitQualifiedMember, validMemberOwner } from './canvas-member.ts'
import { CLI_HANDLE_RE } from './cli-deposit.ts'
import { isRootOriginUrl } from './origin-claim.ts'
import type { PairHost } from './pair-blueprint.ts'
import { blueprintHttpUrl } from './superagent/host/staffing.ts'

/** What the receiving host's browser owner passes on `accept` to auto-admit the paired party onto one local canvas. */
export type PairAutoAdmitInput =
  | {
    /** Existing local canvas name on the receiving host. */
    readonly canvas: string
    /** Qualified remote session member ref belonging strictly to `half.other`: `<peerTeam>/<8hex>@<peerFp8>`. */
    readonly member: string
  }
  | {
    /** Existing superagent team canvas name on the receiving host. */
    readonly canvas: string
    /** External CLI identity handle `<agent-name>/<16hex>` actively deposited on `half.other`. */
    readonly requester: string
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

/** Validated, host-pinned admission plan ready to commit onto `CanvasStore`. */
export type ValidatedPairAdmission =
  | {
    readonly kind: 'member'
    readonly canvas: string
    readonly member: string
    readonly ownerKey: string
    readonly ownerFingerprint: string
    /** Origin derived strictly from the receiver's verified `observedFromUrl` (never caller-supplied). */
    readonly observedHome: string
  }
  | {
    readonly kind: 'requester'
    readonly canvas: string
    readonly requester: string
    readonly ownerKey: string
    readonly ownerFingerprint: string
    /** Canonical root origin derived strictly from the receiver's verified `observedFromUrl` (never caller-supplied). */
    readonly observedHome: string
  }

export type PairAdmissionValidation =
  | { readonly ok: true; readonly admission: ValidatedPairAdmission }
  | { readonly ok: false; readonly code: 'admit' | 'admit-scope'; readonly error: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const ALLOWED_ADMIT_KEYS = new Set(['canvas', 'member', 'requester'])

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
export function validatePairAutoAdmission(
  raw: unknown,
  party: VerifiedPairAdmissionParty,
): PairAdmissionValidation {
  if (!isRecord(raw)) {
    return { ok: false, code: 'admit', error: 'admit must be an object { canvas, member } or { canvas, requester }' }
  }
  const extraKeys = Object.keys(raw).filter(k => !ALLOWED_ADMIT_KEYS.has(k))
  if (extraKeys.length > 0) {
    return { ok: false, code: 'admit', error: `admit carries unsupported field(s): ${extraKeys.join(', ')} (only canvas plus either member or requester are allowed; home and ownerKey are derived strictly by the host)` }
  }
  const hasMember = raw.member !== undefined
  const hasRequester = raw.requester !== undefined
  if (hasMember === hasRequester) {
    return { ok: false, code: 'admit', error: 'admit requires exactly one of member or requester alongside canvas' }
  }
  const canvas = typeof raw.canvas === 'string' ? raw.canvas.trim() : ''
  if (canvas === '') {
    return { ok: false, code: 'admit', error: 'admit requires a non-empty canvas string' }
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

  if (hasRequester) {
    const requester = typeof raw.requester === 'string' ? raw.requester.trim() : ''
    if (requester === '') {
      return { ok: false, code: 'admit', error: 'admit requires a non-empty requester string' }
    }
    if (!isRootOriginUrl(party.observedFromUrl)) {
      return { ok: false, code: 'admit-scope', error: 'requester auto-admission requires a canonical root-origin pairing callerUrl' }
    }
    if (!CLI_HANDLE_RE.test(requester)) {
      return { ok: false, code: 'admit-scope', error: `requester ${requester} must be a remote CLI identity handle <agent-name>/<16hex>` }
    }
    return {
      ok: true,
      admission: {
        kind: 'requester',
        canvas,
        requester,
        ownerKey: party.other.publicKey,
        ownerFingerprint: expectedFp8,
        observedHome,
      },
    }
  }

  const member = typeof raw.member === 'string' ? raw.member.trim() : ''
  if (member === '') {
    return { ok: false, code: 'admit', error: 'admit requires a non-empty member string' }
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
      kind: 'member',
      canvas,
      member,
      ownerKey: party.other.publicKey,
      ownerFingerprint: expectedFp8,
      observedHome,
    },
  }
}
