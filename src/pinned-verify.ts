/**
 * #1477 Slice 3b-1b — local pinned-key verification and the hot switch: TYPES AND SIGNATURES ONLY.
 *
 * This module is a skeleton. It declares the switch reading, the refusal vocabulary, the verdict
 * shape and the counters that the pinned-key verifier will answer with, and nothing that decides
 * anything. The two placeholder bodies answer the safest value of their type: the switch reads
 * as off, and the verifier refuses every request with `not-enabled`.
 *
 * Nothing imports this module yet. No route, no host wiring and no configuration schema entry
 * references it, so behaviour on this head is unchanged.
 *
 * Decisions this skeleton is written against (统筹, #1477 comment 7856696953: O1, O2, O4, O5 all A):
 * - O1 A — a request with a body must carry Sig3 (`X-A2A-Body-Sha256` + `X-A2A-Caller-Sig3`); a bodyless
 *   GET must carry Sig2; v1 is refused outright, with no downgrade.
 * - O2 A — `X-A2A-Caller-KeyFp` is a locator. Several active rows it cannot separate refuse as
 *   `paired-ambiguous`; no key is ever tried in turn.
 * - O4 A — a pinned key that disagrees with a valid cached card for the same address refuses as
 *   `paired-key-conflict`, raises a high-severity doctor warning, and never switches keys.
 * - O5 A — `originClaimPinnedKeys` defaults to false and is hot-switchable; the switch is read per
 *   request, so turning it back stops the pinned path without a restart.
 *
 * What the skeleton deliberately does not fix:
 * - L8 (not ruled): what happens to a request that passed pinned verification before the switch
 *   turned off and has not finished. `PinnedSwitchReading` carries the instant the reading was
 *   taken so the implementation can tell the two apart; the rule itself is not written here.
 * - The record lookup. The verifier takes a `PairedTrustReader`, which slice 3b-1a (#1485) declares and
 *   implements; how a row is chosen, and whether a pre-slice row may serve at all (L7), belongs to
 *   that slice. That module is not on this branch (3b-1a is an unmerged draft), so the two types the
 *   verifier needs are restated at the bottom of this file with the same names and shape. When 3b-1a
 *   merges, the restatement is deleted and the import takes its place; nothing else changes.
 * - The configuration key. Adding `originClaimPinnedKeys` to the schema and to the hot-key list
 *   is part of the implementation; it is not done here because a schema entry enters the docs
 *   drift gate and the hot reload path.
 *
 * Counters are separate from #64's window on purpose (C-min supplement §3.3): a request the pinned
 * key verified is not a legacy, unbound or bound-miss delivery, so it must not move
 * `WindowMeasure`. The three counters below are the pinned path's own.
 *
 * Tests: tests/unit/pinned-verify.spec.ts — written and skipped.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pinned-verify
 */

import type { A2aPeerCard } from './types.ts'

/**
 * Whether the pinned-key path is on. `false` is the default (O5 A).
 * A reading that cannot be trusted is off: an absent, malformed or unreadable setting never opens the path.
 */
export type PinnedSwitch = 'on' | 'off'

/** One reading of the switch, with the moment it was taken. */
export interface PinnedSwitchReading {
  readonly state: PinnedSwitch
  /** When the reading was taken, epoch milliseconds. Lets the caller tell "passed before the flip" from "arrived after" (L8). */
  readonly at: number
}

/** Where the switch is read from. Implemented by the live network snapshot once the key exists. */
export interface PinnedSwitchSource {
  read(): PinnedSwitchReading
}

/**
 * Why the pinned-key path refused. Each is a refusal: none falls back to an online card, to another
 * key, or to a weaker envelope. Names follow the C-min supplement §3.1 unless marked otherwise.
 */
export type PinnedRefusal =
  /** The path is not enabled on this host (O5 A). The request goes on to today's online-card verification. */
  | 'not-enabled'
  /** Placeholder for L8: the switch turned off after this request was verified. The rule is not written yet. */
  | 'switched-off-in-flight'
  /** The pairing book cannot be trusted; never treated as empty. */
  | 'paired-store-unreadable'
  /** A tombstone is held for this caller, even if it is still in `peers`. */
  | 'paired-revoked'
  /** Several active rows share the team and the locator does not separate them (O2 A). No key is tried in turn. */
  | 'paired-ambiguous'
  /** The stated caller URL is not one of the confirmed root origins (O3 A). */
  | 'paired-url-not-allowed'
  /** A bodyless request did not carry Sig2, or a v1 envelope was sent: v1 is refused outright (O1 A). */
  | 'paired-sig-version'
  /** A request with a body did not carry Sig3 (O1 A). No downgrade to Sig2. */
  | 'paired-sig3-required'
  /** The stated locator names no key pinned on the selected row (O2 A). */
  | 'paired-bad-sig'
  /** The pinned key disagrees with a valid cached card for the same address (O4 A). Never resolves by switching keys. */
  | 'paired-key-conflict'
  /** The signature does not verify under the pinned key. Never falls back to an online card. */
  | 'paired-bad-signature'
  /** The timestamp is outside the ±5 minute window. */
  | 'bad-ts'
  /** The audience is not one of this host's origins. */
  | 'wrong-audience'
  /** The body bytes do not match `X-A2A-Body-Sha256`. */
  | 'body-mismatch'

/** The verifier's answer: verified under a pinned key, or refused by name. */
export type PinnedVerdict =
  | {
    readonly ok: true
    /** The caller as its own envelope states it. */
    readonly caller: string
    readonly callerUrl: string
    /** True when Sig3 bound the body (O1 A). */
    readonly bodyBound: boolean
    /** The id of the pairing record whose key verified the request. */
    readonly pairId: string
    /**
     * A card built from the pinned record, in the shape today's admission code reads. It stands for
     * the pinned key only; it is not a card fetched online.
     */
    readonly card: A2aPeerCard
  }
  | { readonly ok: false; readonly reason: PinnedRefusal }

/** The pinned path's own counters. Separate from #64's `WindowMeasure`; see the module note. */
export interface PinnedCounters {
  /** Requests the pinned key verified. */
  readonly verifiedInbound: number
  /** Refusals for a pinned key that disagrees with a cached card (O4 A). */
  readonly keyConflict: number
  /** Refusals for a revoked caller. */
  readonly revokedRefused: number
}

/** Where the pinned path records what it decided. Implemented by the host state; never by `WindowMeasure`. */
export interface PinnedCounterSink {
  verified(): void
  keyConflict(): void
  revokedRefused(): void
}

/** Everything the verifier is given. No field is optional in spirit: each is checked, none is trusted. */
export interface PinnedVerifyInput {
  /** The sender's team, `X-A2A-Caller`. */
  readonly caller: string
  /** The sender's address, `X-A2A-Caller-Url`. */
  readonly callerUrl: string
  /** `X-A2A-Caller-KeyFp`, when sent (O2 A). */
  readonly keyFp?: string
  /** `X-A2A-Caller-Ts`. */
  readonly ts: number
  /** `X-A2A-Caller-Aud`: the audience the envelope names. */
  readonly audience: string
  /** The request method, upper-cased. */
  readonly method: string
  /** The request path without its query. */
  readonly path: string
  /** `X-A2A-Caller-Sig` (v1), when sent. Its presence with a body is a refusal (O1 A). */
  readonly v1Sig?: string
  /** `X-A2A-Caller-Sig2`, when sent. */
  readonly sig2?: string
  /** `X-A2A-Caller-Sig3`, when sent (O1 A). */
  readonly sig3?: string
  /** `X-A2A-Body-Sha256`, when sent. */
  readonly bodySha256?: string
  /** The exact body bytes. A request with a body and no bytes cannot be verified. */
  readonly rawBody?: Uint8Array
  /** This host's own origins. */
  readonly audiences: readonly string[]
  /** The clock, epoch milliseconds. */
  readonly now: number
}

/** The pinned-key path: read the switch, then verify against the pairing book, or refuse by name. */
export interface PinnedVerifier {
  /**
   * Verify one request under a pinned key, or refuse.
   * @param input what the request states, and the bytes it sent
   * @param trust the pairing book, read only
   */
  verify(input: PinnedVerifyInput, trust: PairedTrustReader): Promise<PinnedVerdict>
}

/**
 * The skeleton verifier. Constructed with a switch source and a counter sink it does not read, and
 * answering every request `not-enabled`: the pinned path opens only once L8 is ruled, slice 3b-1a
 * is merged, and the body is implemented.
 */
export class PinnedKeyVerifier implements PinnedVerifier {
  // Explicit fields, not `private readonly` constructor parameters: this module is loaded from source
  // under Node's type-stripping, which does not transform parameter properties.
  private readonly switchSource: PinnedSwitchSource
  private readonly counters: PinnedCounterSink

  constructor(switchSource: PinnedSwitchSource, counters: PinnedCounterSink) {
    this.switchSource = switchSource
    this.counters = counters
  }

  verify(_input: PinnedVerifyInput, _trust: PairedTrustReader): Promise<PinnedVerdict> {
    return Promise.resolve({ ok: false, reason: 'not-enabled' })
  }
}

/*
 * Restated from slice 3b-1a (src/paired-trust.ts on #1485), same names, same shape. See the module note:
 * delete this block and import from './paired-trust.ts' once that slice merges.
 */

/** What the caller states about itself. Every value is the sender's own claim and is checked, never trusted. */
export interface PairedTrustCaller {
  readonly team: string
  readonly callerUrl: string
  readonly keyFp?: string
}

/** What a lookup could not settle. Each is a refusal; none falls back to another key or to an online card. */
export type PairedTrustRefusal =
  | 'unreadable' | 'none' | 'revoked' | 'ambiguous' | 'url-not-allowed' | 'key-fp-mismatch' | 'unreviewed'

export type PairedTrustLookup =
  | {
    readonly state: 'active'
    readonly row: {
      readonly id: string
      readonly team: string
      /** Pinned base64 SPKI ed25519 public key: the anchor the signature is verified under. */
      readonly publicKey: string
      /** The confirmed root origins (O3 A). Absent means not confirmed for the pinned-key path. */
      readonly verifiedCallerUrls?: readonly string[]
    }
  }
  | { readonly state: PairedTrustRefusal }

/** Read-only view of the pairing book for the pinned-key path. It never writes. */
export interface PairedTrustReader {
  lookupForPinnedKey(caller: PairedTrustCaller): PairedTrustLookup
}
