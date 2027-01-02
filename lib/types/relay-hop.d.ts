/**
 * #1477 3b-3b (L1 A, L3 A): the relay's proof for one hop, and the receiving host's reading of it. A relay R forwards a
 * request from a host A to a host B as it received it, A's end-to-end headers and body unchanged, and adds five headers:
 * `X-A2A-Relay-Id` (the R–B pairing, which both hosts hold under the same id), `X-A2A-Relay-Grant` and `X-A2A-Relay-Gen`
 * (the relay grant and its generation), `X-A2A-Relay-Ts` and `X-A2A-Relay-Sig`. The signature is Ed25519 over a tagged
 * array, built the way OriginClaim builds its own (src/origin-claim.ts):
 * `JSON.stringify(["a2a-relay-hop/1", relayKeyId, audienceB, requestSha256, grantId, generation, ts])`, with the
 * generation and ts written as decimal strings (L1 A). `requestSha256` digests A's request the same way:
 * `JSON.stringify(["a2a-relay-request/1", audienceB, METHOD, path, bodySha256, [name, value], ...])`, one pair for each
 * `x-a2a-caller…` header by lower-case name, in name order. One proof names one relay, so a request carries one hop
 * (L3 A): the relay signs no request that already carries an `x-a2a-relay-…` header, and a request that carries a header
 * the digest or the proof reads twice, or a relay header the proof does not cover, is not read.
 * Spec and frozen vectors: docs/design/1477-relay-hop.md. This module only digests, signs, reads and verifies; the
 * relay's forwarding and the receiving host's checks against its grants and pairings come with the wiring.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-hop
 */
import { type KeyObject } from 'node:crypto';
export declare const RELAY_HOP_TAG = "a2a-relay-hop/1";
export declare const RELAY_REQUEST_TAG = "a2a-relay-request/1";
export declare const RELAY_ID_HEADER = "x-a2a-relay-id";
export declare const RELAY_GRANT_HEADER = "x-a2a-relay-grant";
export declare const RELAY_GEN_HEADER = "x-a2a-relay-gen";
export declare const RELAY_TS_HEADER = "x-a2a-relay-ts";
export declare const RELAY_SIG_HEADER = "x-a2a-relay-sig";
/** A request as the relay forwards it and the receiving host receives it. */
export interface RelayRequest {
    readonly method: string;
    /** The request URL or path; the query is not read. */
    readonly url: string;
    /** The headers as received, name and value in turn (`IncomingMessage.rawHeaders`). */
    readonly rawHeaders: readonly string[];
}
/** What the relay's signature covers. */
export interface RelayHopFields {
    readonly relayKeyId: string;
    readonly audience: string;
    readonly requestSha256: string;
    readonly grantId: string;
    readonly generation: string;
    readonly ts: string;
}
/** Why a request has no hop to read: it carries no relay header at all (`none`), or its headers break a rule (`input`). */
export type RelayHopRefusal = 'none' | 'input';
/** The request carries an `x-a2a-relay…` header: it came through a relay, or says it did. */
export declare const carriesRelayHeader: (rawHeaders: readonly string[]) => boolean;
/**
 * The exact text `requestSha256` digests.
 * @param request the request
 * @returns the text, or undefined when a header comes twice, or the request names no audience or has no path
 */
export declare function relayRequestCanonical(request: RelayRequest): string | undefined;
/**
 * The exact text the relay's signature is over.
 * @param f the signed fields
 */
export declare function relayHopCanonical(f: RelayHopFields): string;
/**
 * The relay signs the hop for a request it forwards to the receiving host as it received it.
 * @param hop the id of the relay's pairing with the receiving host, and the grant it relays under with its generation
 * @param request the request as the relay received it
 * @param privateKey the relay's Ed25519 key
 * @param now the signing time in epoch milliseconds
 * @returns the five headers to add; `input` when the request already carries a relay header (L3 A rule 1), carries a
 *   header twice, names no audience or has no path, or when the hop is malformed
 */
export declare function signRelayHop(hop: {
    readonly relayKeyId: string;
    readonly grantId: string;
    readonly generation: number;
}, request: RelayRequest, privateKey: KeyObject, now?: number): {
    readonly ok: true;
    readonly headers: Readonly<Record<string, string>>;
} | {
    readonly ok: false;
    readonly reason: 'input';
};
/**
 * The receiving host reads the hop a request carries.
 * @param request the request as received
 * @returns the signed fields and the signature; `none` when the request carries no relay header at all; `input` when a
 *   header the digest or the proof reads comes twice, a relay header is not one of the five, one of the five is missing
 *   or malformed, or the request names no audience or has no path
 */
export declare function readRelayHop(request: RelayRequest): {
    readonly ok: true;
    readonly fields: RelayHopFields;
    readonly signature: string;
} | {
    readonly ok: false;
    readonly reason: RelayHopRefusal;
};
/**
 * Whether the relay signed this hop under its pinned key, within the OriginClaim time window.
 * @param fields what `readRelayHop` read
 * @param signature the request's signature
 * @param publicKey the key pinned for the receiving host's pairing with the relay (base64 SPKI DER)
 * @param now the time to hold `ts` against, in epoch milliseconds
 * @returns `ok`; `stale` when ts is more than five minutes from now, or either is not a number; `bad-sig` when the
 *   signature does not verify
 */
export declare function verifyRelayHop(fields: RelayHopFields, signature: string, publicKey: string, now?: number): 'ok' | 'stale' | 'bad-sig';
