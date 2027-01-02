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
 * The host calls `pinnedClaim` from its request wrapper ahead of the online verifier (src/index.ts verifyOriginClaim); the
 * switch is the hot key `originClaimPinnedKeys`, and the counters show in state and net-doctor (3b-1b-ii).
 * Tests: tests/unit/pinned-verify.spec.ts, tests/mesh/pinned-key-inbound.spec.ts.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pinned-verify
 */
import type { IncomingMessage } from 'node:http';
import { type OriginClaimVerdict } from './origin-claim.ts';
import type { PairedTrustReader } from './paired-trust.ts';
import type { CardCacheEntry } from './runtime.ts';
import type { A2aPeerCard } from './types.ts';
/** Whether the pinned-key path is on. Off is the default (O5 A); a setting that is absent or does not read as on is off. */
export type PinnedSwitch = 'on' | 'off';
/** Where the switch is read from: the live network snapshot, which `writeHomeA2a` replaces (L8 A). */
export interface PinnedSwitchSource {
    read(): PinnedSwitch;
}
/** Not the pinned path's to decide: the request goes on to today's online-card verification, unchanged. */
export type PinnedOnline = 
/** The switch is off (O5 A). */
'not-enabled'
/** The book holds no row for this caller (C-min §3.1 step 1). */
 | 'not-paired';
/**
 * Why the pinned path refused. None falls back to an online card, to another key or to a weaker envelope.
 * Names follow C-min §3.1; `paired-unreviewed` is L7 A's.
 */
export type PinnedRefusal = 'paired-store-unreadable' | 'paired-revoked' | 'paired-ambiguous' | 'paired-unreviewed' | 'paired-url-not-allowed'
/** The locator names another key, or the signature does not verify under the pinned key. */
 | 'paired-bad-sig'
/** No bound form for the request: no Sig3 with a body, no Sig2 without one (O1 A). */
 | 'paired-sig-version'
/** Sig3 was sent and the digest is malformed, the bytes are missing, or they do not match. */
 | 'body-mismatch' | 'paired-key-conflict' | 'bad-caller-shape' | 'bad-ts' | 'wrong-audience';
export type PinnedVerdict = {
    readonly ok: true;
    /** The caller's team, as its envelope states it. */
    readonly caller: string;
    readonly callerUrl: string;
    /** Sig3 bound the body (O1 A). */
    readonly bodyBound: boolean;
    /** The pairing record whose key verified the request. */
    readonly pairId: string;
    /** That key, so the host never reads the book a second time for it. */
    readonly publicKey: string;
} | {
    readonly ok: false;
    readonly reason: PinnedRefusal | PinnedOnline;
};
/** The pinned path's own counters (C-min §3.3), kept by the host state; never #64's `WindowMeasure`. */
export interface PinnedCounterSink {
    verified(): void;
    keyConflict(): void;
    revokedRefused(): void;
}
/** What one request states, and the bytes it sent. Each value is checked; none is trusted. */
export interface PinnedVerifyInput {
    /** `X-A2A-Caller`: the sender's team. */
    readonly caller: string;
    /** `X-A2A-Caller-Url`. */
    readonly callerUrl: string;
    /** `X-A2A-Caller-KeyFp`, when sent (O2 A). */
    readonly keyFp?: string;
    /** `X-A2A-Caller-Ts`, epoch milliseconds. */
    readonly ts: number;
    /** `X-A2A-Caller-Aud`. */
    readonly audience: string;
    /** The request method, as the signer signed it. */
    readonly method: string;
    /** The request path without its query. */
    readonly path: string;
    /** `X-A2A-Caller-Sig2`, when sent. */
    readonly sig2?: string;
    /** `X-A2A-Caller-Sig3`, when sent. */
    readonly sig3?: string;
    /** `X-A2A-Body-Sha256`, when sent. */
    readonly bodySha256?: string;
    /** The exact body bytes, from the bounded body reader. */
    readonly rawBody?: Uint8Array;
    /** The key of a valid cached card for `callerUrl`, when the host holds one (O4 A). */
    readonly cachedCardKey?: string;
    /** The origins this host answers to for this request. */
    readonly audiences: readonly string[];
    /** The clock, epoch milliseconds. */
    readonly now: number;
}
/** The pinned-key verifier. One per host: the switch and the counters are the host's. */
export declare class PinnedKeyVerifier {
    private readonly switchSource;
    private readonly counters;
    constructor(switchSource: PinnedSwitchSource, counters: PinnedCounterSink);
    /**
     * Verify one request under a pinned key, refuse it, or hand it to the online path. Synchronous: the
     * switch is read once at entry, and nothing after that reading can change the verdict (L8 A).
     * @param input what the request states, and the bytes it sent
     * @param trust the pairing book, read only
     */
    verify(input: PinnedVerifyInput, trust: PairedTrustReader): PinnedVerdict;
}
/**
 * O4 A: the newest warm, valid card the host holds for a caller URL: inside the cache window, not expired, at the same
 * address with trailing slashes ignored (a peer's claimed URL and this host's cache key are often spelled apart).
 * @param cache the host's card cache, read only
 * @param callerUrl the URL the request claims
 * @param now the clock, epoch milliseconds
 * @param ttlMs the cache window (`cardCacheTtlMs`)
 */
export declare function warmCardFor(cache: ReadonlyMap<string, CardCacheEntry>, callerUrl: string, now: number, ttlMs: number): A2aPeerCard | undefined;
/** What the host hands the pinned path for one request. */
export interface PinnedClaimDeps {
    readonly verifier: PinnedKeyVerifier;
    readonly trust: PairedTrustReader;
    readonly cardCache: ReadonlyMap<string, CardCacheEntry>;
    readonly cardCacheTtlMs: number;
    /** The configured origins this host answers to (own card URL, operator aliases); the arrival address is added per request. */
    readonly audiences: readonly string[];
    /** A loopback arrival is an audience of its own (off when originClaimUrl declares a tunnel or proxy). */
    readonly loopbackArrival: boolean;
    /** On the faces that admit CLI identities: whether a claim URL names a CLI deposited here. Its deposit judges it, online. */
    readonly cliDeposited?: (callerUrl: string) => boolean;
    /** The exact body bytes, from the bounded body reader. */
    readonly rawBody?: Uint8Array;
    readonly now: number;
}
/**
 * The host's pinned path for one request (C-min §3.1), in the online verifier's verdict shape. Undefined sends the request
 * on to the online path unchanged: the switch is off, the request carries no envelope, the claimed team has no pairing,
 * or the claim URL names a CLI deposited here (#1486 review, minor 4).
 * @param req the inbound request
 * @param d what the host holds
 */
export declare function pinnedClaim(req: IncomingMessage, d: PinnedClaimDeps): OriginClaimVerdict | undefined;
