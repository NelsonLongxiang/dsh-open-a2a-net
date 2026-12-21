/**
 * #1477 Slice 3b-1b — local pinned-key verification behind the hot switch.
 *
 * With `originClaimPinnedKeys` on, a request from a paired host is verified under the key pinned in its
 * pairing record, with no card fetched online (C-min §3.1). This module is that verifier. Given what a
 * request states, the bytes it sent, the switch and the pairing book, it answers one of three things:
 * verified; refused by name; or not the pinned path's to decide — the switch is off, or the book holds no
 * row for this caller — and then today's online-card verification decides, unchanged (C-min §3.2).
 *
 * Rulings (#1477): O1, O2, O4, O5 A (comment 7856696953); L7 A, L8 A (comment 7872545050).
 * - O1 A: only the bound forms prove anything. A request with body bytes, or with Sig3, is verified on Sig3
 *   and its digest; any other request is verified on Sig2. v1 is never proof, so the input has no v1 field:
 *   an envelope with only v1, or a body with only Sig2, refuses as `paired-sig-version`. A v1 signature sent
 *   beside a bound form changes nothing — today's senders attach one while #64's window is open.
 * - O2 A: `X-A2A-Caller-KeyFp` only selects the row. The book answers `ambiguous` or `key-fp-mismatch`;
 *   no key is ever tried in turn.
 * - O4 A: a valid cached card for the same address with another key refuses as `paired-key-conflict` and
 *   counts. It never switches keys.
 * - O5 A: the switch is read per request, so turning it off sends the next request the online way.
 * - L7 A: a row without the owner's review refuses as `paired-unreviewed`.
 * - L8 A: the switch is read once, when the request arrives, and that verdict stands until the request
 *   finishes; a request arriving after the flip goes the online way. Requests that came through a relay
 *   belong to the relay slices.
 *
 * The counters are the pinned path's own (C-min §3.3): nothing here moves #64's `WindowMeasure`.
 *
 * Not wired yet. The next slice adds the `originClaimPinnedKeys` key, calls this from the host's request
 * wrapper ahead of `verifyOriginClaim`, and shows the counters in state and net-doctor.
 * Tests: tests/unit/pinned-verify.spec.ts.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pinned-verify
 */

import {
  ORIGIN_CLAIM_SKEW_MS, bodyBoundCanonical, boundCanonical, originBodySha256, originClaimCallerShape, originOf, verifiesUnder,
} from './origin-claim.ts'
import type { PairedTrustReader, PairedTrustRefusal } from './paired-trust.ts'

/** Whether the pinned-key path is on. Off is the default (O5 A); a setting that is absent or does not read as on is off. */
export type PinnedSwitch = 'on' | 'off'

/** Where the switch is read from: the live network snapshot, which `writeHomeA2a` replaces (L8 A). */
export interface PinnedSwitchSource {
  read(): PinnedSwitch
}

/** Not the pinned path's to decide: the request goes on to today's online-card verification, unchanged. */
export type PinnedOnline =
  /** The switch is off (O5 A). */
  | 'not-enabled'
  /** The book holds no row for this caller (C-min §3.1 step 1). */
  | 'not-paired'

/**
 * Why the pinned path refused. None falls back to an online card, to another key or to a weaker envelope.
 * Names follow C-min §3.1; `paired-unreviewed` is L7 A's.
 */
export type PinnedRefusal =
  | 'paired-store-unreadable'
  | 'paired-revoked'
  | 'paired-ambiguous'
  | 'paired-unreviewed'
  | 'paired-url-not-allowed'
  /** The locator names another key, or the signature does not verify under the pinned key. */
  | 'paired-bad-sig'
  /** No bound form for the request: no Sig3 with a body, no Sig2 without one (O1 A). */
  | 'paired-sig-version'
  /** Sig3 was sent and the digest is malformed, the bytes are missing, or they do not match. */
  | 'body-mismatch'
  | 'paired-key-conflict'
  | 'bad-caller-shape'
  | 'bad-ts'
  | 'wrong-audience'

export type PinnedVerdict =
  | {
    readonly ok: true
    /** The caller's team, as its envelope states it. */
    readonly caller: string
    readonly callerUrl: string
    /** Sig3 bound the body (O1 A). */
    readonly bodyBound: boolean
    /** The pairing record whose key verified the request. */
    readonly pairId: string
  }
  | { readonly ok: false; readonly reason: PinnedRefusal | PinnedOnline }

/** The verdict hands the request to today's online-card verification. Every other `ok: false` is a refusal. */
export function pinnedGoesOnline(verdict: PinnedVerdict): boolean {
  return !verdict.ok && (verdict.reason === 'not-enabled' || verdict.reason === 'not-paired')
}

/** The pinned path's own counters (C-min §3.3), kept by the host state; never #64's `WindowMeasure`. */
export interface PinnedCounterSink {
  verified(): void
  keyConflict(): void
  revokedRefused(): void
}

/** What one request states, and the bytes it sent. Each value is checked; none is trusted. */
export interface PinnedVerifyInput {
  /** `X-A2A-Caller`: the sender's team. */
  readonly caller: string
  /** `X-A2A-Caller-Url`. */
  readonly callerUrl: string
  /** `X-A2A-Caller-KeyFp`, when sent (O2 A). */
  readonly keyFp?: string
  /** `X-A2A-Caller-Ts`, epoch milliseconds. */
  readonly ts: number
  /** `X-A2A-Caller-Aud`. */
  readonly audience: string
  /** The request method, as the signer signed it. */
  readonly method: string
  /** The request path without its query. */
  readonly path: string
  /** `X-A2A-Caller-Sig2`, when sent. */
  readonly sig2?: string
  /** `X-A2A-Caller-Sig3`, when sent. */
  readonly sig3?: string
  /** `X-A2A-Body-Sha256`, when sent. */
  readonly bodySha256?: string
  /** The exact body bytes, from the bounded body reader. */
  readonly rawBody?: Uint8Array
  /** The key of a valid cached card for `callerUrl`, when the host holds one (O4 A). */
  readonly cachedCardKey?: string
  /** The origins this host answers to for this request. */
  readonly audiences: readonly string[]
  /** The clock, epoch milliseconds. */
  readonly now: number
}

/** How each answer of the book ends the pinned path, other than a single active row. */
const BOOK_ANSWER: Readonly<Record<PairedTrustRefusal, PinnedRefusal | PinnedOnline>> = {
  unreadable: 'paired-store-unreadable',
  none: 'not-paired',
  revoked: 'paired-revoked',
  ambiguous: 'paired-ambiguous',
  'url-not-allowed': 'paired-url-not-allowed',
  'key-fp-mismatch': 'paired-bad-sig',
  unreviewed: 'paired-unreviewed',
}

/** The pinned-key verifier. One per host: the switch and the counters are the host's. */
export class PinnedKeyVerifier {
  // Explicit fields, not constructor parameter properties: Node's type-stripping does not transform those.
  private readonly switchSource: PinnedSwitchSource
  private readonly counters: PinnedCounterSink

  constructor(switchSource: PinnedSwitchSource, counters: PinnedCounterSink) {
    this.switchSource = switchSource
    this.counters = counters
  }

  /**
   * Verify one request under a pinned key, refuse it, or hand it to the online path. Synchronous: the
   * switch is read once at entry, and nothing after that reading can change the verdict (L8 A).
   * @param input what the request states, and the bytes it sent
   * @param trust the pairing book, read only
   */
  verify(input: PinnedVerifyInput, trust: PairedTrustReader): PinnedVerdict {
    if (this.switchSource.read() !== 'on') return { ok: false, reason: 'not-enabled' }
    const found = trust.lookupForPinnedKey({
      team: input.caller, callerUrl: input.callerUrl, ...(input.keyFp !== undefined ? { keyFp: input.keyFp } : {}),
    })
    if (found.state !== 'active') {
      if (found.state === 'revoked') this.counters.revokedRefused()
      return { ok: false, reason: BOOK_ANSWER[found.state] }
    }
    const { caller, callerUrl, ts, audience, method, path } = input
    if (!originClaimCallerShape.test(caller)) return { ok: false, reason: 'bad-caller-shape' }
    if (!Number.isFinite(ts) || ts <= 0 || Math.abs(input.now - ts) > ORIGIN_CLAIM_SKEW_MS) return { ok: false, reason: 'bad-ts' }
    const audienceOrigin = originOf(audience)
    if (audienceOrigin === '' || !input.audiences.some(own => originOf(own) === audienceOrigin)) return { ok: false, reason: 'wrong-audience' }
    const bodyBound = input.sig3 !== undefined || (input.rawBody !== undefined && input.rawBody.byteLength > 0)
    let canonical: string
    let signature: string
    if (bodyBound) {
      if (input.sig3 === undefined || input.sig3 === '') return { ok: false, reason: 'paired-sig-version' }
      const digest = input.bodySha256 ?? ''
      if (!/^[A-Za-z0-9_-]{43}$/.test(digest) || input.rawBody === undefined || originBodySha256(input.rawBody) !== digest) return { ok: false, reason: 'body-mismatch' }
      canonical = bodyBoundCanonical(caller, callerUrl, ts, audience, method, path, digest)
      signature = input.sig3
    } else {
      if (input.sig2 === undefined || input.sig2 === '') return { ok: false, reason: 'paired-sig-version' }
      canonical = boundCanonical(caller, callerUrl, ts, audience, method, path)
      signature = input.sig2
    }
    if (input.cachedCardKey !== undefined && input.cachedCardKey !== found.row.publicKey) {
      this.counters.keyConflict()
      return { ok: false, reason: 'paired-key-conflict' }
    }
    if (!verifiesUnder(found.row.publicKey, canonical, signature)) return { ok: false, reason: 'paired-bad-sig' }
    this.counters.verified()
    return { ok: true, caller, callerUrl, bodyBound, pairId: found.row.id }
  }
}
