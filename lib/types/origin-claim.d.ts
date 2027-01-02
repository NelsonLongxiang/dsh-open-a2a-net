/**
 * OriginClaim envelope (gh#9+gh#10, docs/protocol/delivery-origin-auth.md):
 * the signer every outbound peer request stamps and the verifier every peer
 * face (card, /a2a/direct, /a2a/log, /a2a/canvas-op, /a2a/canvas-changed)
 * runs.
 *
 * Three canonical forms share the base caller headers
 * (X-A2A-Caller / -Url / -Ts):
 *   · bound (v2, §2.1): JSON.stringify([tag, caller, callerUrl, ts,
 *     audience, METHOD, path]) in X-A2A-Caller-Sig2, the audience origin in
 *     X-A2A-Caller-Aud. The verifier requires the audience to be one of its
 *     own origins and signs-over its own method and path, so an envelope is
 *     good at exactly the host and route it was made for.
 *   · unbound (v1, legacy): JSON.stringify([caller, callerUrl, ts]) in
 *     X-A2A-Caller-Sig. Emitted and accepted only while the unbound window
 *     is open (originClaimUnboundWindow); accepted ones are counted.
 * A present Sig3 requires the exact raw body and v3 signature, with no downgrade.
 * Without Sig3, once the window closes a present Sig2 is the only thing verified. While
 * it is open, a Sig2 that misses (audience or signature) falls back to the
 * Sig the envelope also carries — no more than stripping Sig2 would give —
 * and the miss is counted, so a peer dialled by an unlisted name keeps
 * working through the rollout and shows on the gauge.
 */
import { type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { A2aFetch } from './a2a-client.ts';
import type { CardCacheEntry } from './runtime.ts';
import type { A2aPeerCard } from './types.ts';
/** ts skew tolerance (protocol constant, §7). */
export declare const ORIGIN_CLAIM_SKEW_MS: number;
/** Local verification work budget, including response body reads. */
export declare const ORIGIN_CLAIM_VERIFY_MS = 5000;
/** Domain tag of the bound form: a v1 signature can never verify as v2. */
export declare const ORIGIN_CLAIM_BOUND_TAG = "a2a-origin-claim/2";
export declare const ORIGIN_CLAIM_BODY_TAG = "a2a-origin-claim/3";
/** Digest the exact UTF-8 string/bytes passed to transport, never reserialized JSON. */
export declare const originBodySha256: (body: string | Uint8Array) => string;
/** Where an outbound request goes: the bound form signs both. */
export interface OriginClaimTarget {
    readonly url: string;
    readonly method: string;
    readonly body?: string | Uint8Array;
}
export type OriginClaimRefusal = 'absent' | 'bad-caller-shape' | 'bad-ts' | 'no-card' | 'bad-sig' | 'not-derivable' | 'wrong-audience' | 'unbound-closed' | 'body-mismatch' | 'verification-timeout'
/** #1477 C-min: the pinned-key path's own refusals (src/pinned-verify.ts). */
 | 'paired-store-unreadable' | 'paired-revoked' | 'paired-ambiguous' | 'paired-unreviewed' | 'paired-url-not-allowed' | 'paired-bad-sig' | 'paired-sig-version' | 'paired-key-conflict'
/** #1477 3b-3b: a request through a relay that this host does not take; why stays in this host's log and counters. */
 | 'relay-hop';
/**
 * What a host that is not known here is told. Those who sent (a session's tool, the page, `a2a-net route`) read this sentence and
 * nothing beside it, so it says which host is meant and who can do what.
 */
export declare const unknownHostText: (caller: string, callerUrl: string) => string;
/**
 * Shared actionable next step when OriginClaim verification fails because the unbound window
 * is closed (`unbound-closed`) or the signed audience is not listed on this host (`wrong-audience`).
 * Returns `undefined` for other reasons so each face keeps its own default guidance.
 */
export declare function originClaimRefusalNext(reason?: string): string | undefined;
/** Only the canonical origin root can claim that origin's identity. */
export declare function isRootOriginUrl(value: string): boolean;
/**
 * #189 follow-up: whether a path-prefixed claim URL is EXACTLY a peer URL the operator seeded (a
 * mounted card endpoint, delivery-origin-auth §"挂载卡片端点"): same origin and same path (trailing
 * slashes ignored), neither carrying userinfo, query or fragment. A different path under the same
 * origin is a different publisher and never matches.
 */
export declare function sameMountedUrl(seeded: string, claimUrl: string): boolean;
export type OriginClaimVerdict = {
    ok: true;
    caller: string;
    callerUrl: string;
    card: A2aPeerCard;
    bound: boolean;
    cli?: true;
    bodyBound?: true; /** #1477 C-min: verified under the pinned key, no card fetched. */
    verifiedVia?: 'paired-pin'; /** #1477 3b-3b: with `verifiedVia`, the pairing whose key that was. */
    pairId?: string; /** #1477 3b-3b: it came through a relay, under this grant. */
    relay?: {
        readonly grantId: string;
        readonly relayPairId: string;
    };
} | {
    ok: false;
    reason: OriginClaimRefusal;
};
/** The unbound (v1) canonical form. */
export declare function unboundCanonical(caller: string, callerUrl: string, ts: number): string;
/** The bound (v2) canonical form; method upper-cased, path without query. */
export declare function boundCanonical(caller: string, callerUrl: string, ts: number, audience: string, method: string, path: string): string;
/** The body-bound v3 form is domain-separated from v1/v2, with the digest appended. */
export declare function bodyBoundCanonical(caller: string, callerUrl: string, ts: number, audience: string, method: string, path: string, bodySha256: string): string;
/** An origin in URL's normal form, or '' when the text is not an http(s) URL. */
export declare function originOf(url: string): string;
/** The path a request names, without its query (the bound form signs this). */
export declare function pathOf(url: string): string;
/**
 * The sender's half of #1214, pinned from the live finding: the receiver verifies our envelope
 * with the public key of the card it fetches at `callerUrl`. When that card belongs to another
 * node (two nodes on one IP, both on the default team), every push is refused as `bad-sig` and
 * the receiver's `card.team === caller` rule cannot see it — both cards carry the same team.
 * The only thing the sender can know is what its own callerUrl actually serves, so the refusal
 * names the other node's session and the address, and says which rule it is that fails.
 */
export declare function originClaimForeignCard(callerUrl: string, servedSession: string): string;
/**
 * Sign one envelope for `target`. The bound form is always present; the
 * unbound one only while `unbound` (the window) is open, so an upgraded
 * host stops signing the unbound form the moment it closes.
 */
export declare function signOriginClaim(target: OriginClaimTarget, signer: {
    readonly caller: string;
    readonly callerUrl: string;
    readonly privateKey: KeyObject;
    readonly unbound: boolean;
    readonly now: number;
}): Record<string, string>;
/**
 * The origins this host answers to for one request: the configured ones
 * (own card URL, operator aliases) plus the address the request actually
 * arrived on — the socket's LOCAL end, which a sender cannot choose (unlike
 * the Host header). A loopback arrival answers to all its loopback
 * spellings — unless `loopbackArrival` is off (originClaimUrl declares a
 * tunnel or proxy, whose requests all arrive on loopback), and then only
 * when a configured origin is loopback at that port.
 */
export declare function requestAudiences(req: IncomingMessage, configured: readonly string[], loopbackArrival?: boolean): Set<string>;
export declare const originClaimCallerShape: RegExp;
/** #64 prerequisite: the code a host team that cannot be carried in an HTTP header is refused with when signing. */
export declare const ORIGIN_CLAIM_CALLER_NOT_ASCII = "ORIGIN_CLAIM_CALLER_NOT_ASCII";
/** #312: explain unsupported host zone configuration without changing startup or signature policy. */
export declare function originClaimTeamWarning(team: string): string | undefined;
/**
 * gh#133: a CLI identity deposited on the verifying host — the full handle,
 * the bare name it signs as, and its deposited card (undefined when the
 * deposit no longer verifies).
 */
export interface CliDepositCard {
    readonly handle: string;
    readonly name: string;
    readonly card: A2aPeerCard | undefined;
}
/**
 * Verify one request's envelope. Cheap refusals (shape, ts, audience,
 * closed window) answer before any card fetch; the card is then read from
 * the shared cache or fetched PLAIN from the caller's well-known URL.
 */
export declare function verifyOriginClaim(req: IncomingMessage, d: {
    readonly cardCache: Map<string, CardCacheEntry>;
    readonly fetch: A2aFetch;
    /** This host's configured origins (own card URL, operator aliases). */
    readonly audiences: readonly string[];
    /** The unbound window: accept a Sig-only (v1) envelope. */
    readonly unboundOpen: boolean;
    /** Count one accepted unbound envelope (the drain gauge). */
    readonly onUnbound: () => void;
    /** Count one bound form that missed and fell back to the unbound one. */
    readonly onBoundMiss?: (miss: {
        readonly caller: string;
        readonly audience: string;
    }) => void;
    /** A loopback arrival is an audience of its own (default); off when originClaimUrl declares a tunnel or proxy. */
    readonly loopbackArrival?: boolean;
    readonly now: number;
    /** Internal deterministic test seam; production uses ORIGIN_CLAIM_VERIFY_MS. */
    readonly timeoutMs?: number;
    /** Request admission requires a current card read, not a discovery cache assertion. */
    readonly freshCard?: boolean;
    /** Exact received bytes, supplied by the bounded body reader. Missing bytes cannot verify Sig3. */
    readonly rawBody?: Uint8Array;
    /** On the faces that admit CLI identities: the deposit a claim URL names. */
    readonly cliDeposit?: (callerUrl: string) => CliDepositCard | undefined;
}): Promise<OriginClaimVerdict>;
/** Whether `signature` (base64) is an ed25519 signature over `canonical` under `publicKey` (base64 SPKI DER). A key or signature that does not parse is a no. */
export declare function verifiesUnder(publicKey: string, canonical: string, signature: string): boolean;
