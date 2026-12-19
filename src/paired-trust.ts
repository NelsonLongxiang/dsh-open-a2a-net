/**
 * #1477 Slice 3b-1a — local pairing trust record: TYPES AND SIGNATURES ONLY.
 *
 * This module is a skeleton. It declares the record shape and the read interface that the
 * pinned-key verifier (3b-1b) will consume, and nothing else. No function here has a body
 * that decides anything: each one returns the "not implemented" answer of its result type.
 *
 * Why a separate module, and why every new field is optional:
 * - `PairedPeer` (src/paired-peers.ts) is validated row by row. One required field added to it
 *   would turn every existing `paired-peers.json` on every host into `unreadable`, which the
 *   book rightly treats as refusal. Whether, and how, rows written before this slice may serve
 *   the pinned-key path is decision L7, still unruled. So nothing here is required, and the
 *   existing read and write paths are not touched.
 * - Decisions already ruled (统筹, #1477 comment 7856696953): O2 A and O3 A. They fix the
 *   meaning of the two optional fields below:
 *     · O3 A — `verifiedCallerUrls` holds canonical root origins only, at most
 *       `PAIRED_AUDIENCES_MAX`, written only when the owner confirms a pairing. Never appended
 *       at run time from what a request says about itself (no TOFU).
 *     · O2 A — `X-A2A-Caller-KeyFp` is a locator: it selects one row among several that share a
 *       team. It never stands in for signature verification, and several active rows that it
 *       cannot separate refuse as ambiguous. No key is ever tried in turn.
 *
 * What is deliberately absent until L7 is ruled: any rule that reads a row without
 * `verifiedCallerUrls` as if it had one. `PairedTrust.unreviewed` is the place holder for
 * that decision; its meaning ("this row may not serve the pinned-key path yet") is fixed by
 * the protocol review (docs/design/1477-pairing-relay-protocol.md §4 item 2), the entry and
 * the refusal code are not.
 *
 * Tests: tests/unit/paired-trust.spec.ts — the O2 and O3 cases are written and skipped; the
 * L7 cases are left as named placeholders.
 * @module @nelsonlongxiang/dsh-open-a2a-net/paired-trust
 */

import { PAIRED_AUDIENCES_MAX, type PairedPeer } from './paired-peers.ts'

/** Upper bound on a `verifiedCallerUrls` list; the same bound pairing audiences already have (O3 A). */
export const PAIRED_VERIFIED_CALLER_URLS_MAX = PAIRED_AUDIENCES_MAX

/**
 * The O3 A address list, when the owner confirmed it. Absent on a row written before this slice:
 * absence means "not confirmed for the pinned-key path", never "anything goes".
 */
export interface PairedTrustAddresses {
  readonly verifiedCallerUrls?: readonly string[]
}

/** A pairing record as the pinned-key path needs to see it: the stored row plus the optional trust fields. */
export type PairedTrustRow = PairedPeer & PairedTrustAddresses

/** What the lookup could not settle. Each is a refusal; none falls back to another key or to an online card. */
export type PairedTrustRefusal =
  /** The book cannot be trusted (unreadable, wrong version, a row that does not check out). */
  | 'unreadable'
  /** No active or revoked row is held for this caller. */
  | 'none'
  /** A tombstone is held for this caller; it wins over any other row for the same address. */
  | 'revoked'
  /** Several active rows share the team and the locator does not separate them (O2 A). No key is tried in turn. */
  | 'ambiguous'
  /** The stated caller URL is not one of the confirmed root origins for the row (O3 A). */
  | 'url-not-allowed'
  /** The stated locator does not name the key pinned on the row (O2 A). */
  | 'key-fp-mismatch'
  /** Placeholder for L7: the row predates the trust fields and may not serve the pinned-key path yet. */
  | 'unreviewed'

export type PairedTrustLookup =
  | { readonly state: 'active'; readonly row: PairedTrustRow }
  | { readonly state: PairedTrustRefusal }

/** How a caller states itself. Every value is the sender's own claim and is checked, never trusted. */
export interface PairedTrustCaller {
  /** The `X-A2A-Caller` team name. */
  readonly team: string
  /** The `X-A2A-Caller-Url` address. */
  readonly callerUrl: string
  /** `X-A2A-Caller-KeyFp`: the full 64-hex fingerprint of the key the caller holds, when it sends one. */
  readonly keyFp?: string
}

/**
 * Read-only view of the pairing book for the pinned-key path. It never writes: the trust fields
 * change only through the owner's pairing confirmation, never through a request.
 */
export interface PairedTrustReader {
  /**
   * The one row a caller may be verified against, or the refusal that stops the pinned-key path.
   * @param caller what the request states about its sender
   */
  lookupForPinnedKey(caller: PairedTrustCaller): PairedTrustLookup
}

/**
 * The skeleton reader. Constructed with the path of `paired-peers.json` and answering every
 * lookup with `unreviewed`: no row may serve the pinned-key path until L7 is ruled and the
 * body is implemented.
 */
export class PairedTrust implements PairedTrustReader {
  constructor(
    /** `<dsh-home>/a2a/paired-peers.json`, the book `PairedPeers` already keeps. */
    private readonly path: string,
  ) {}

  lookupForPinnedKey(_caller: PairedTrustCaller): PairedTrustLookup {
    return { state: 'unreviewed' }
  }
}
