/**
 * #1477 3b-3b-ii-a: the relay R's `POST /a2a/relay/<grantId>/direct` (docs/design/1477-relay-forward.md). A host A that
 * cannot reach B hands R the request it would send B straight. R takes it only under a grant its owner approved for this
 * A and this B, and only when A signed exactly the request B will receive: the same method, path and body, for B's
 * audience, under the key R pinned for A. R then adds its proof for the one hop, sends the request to B's `/a2a/direct`
 * and hands B's answer back. R vouches for nothing to B: B checks A's signature under its own pinned key (C-min §4.3
 * item 1). Every refusal about R's records or A's identity is the same opaque 404, after the rate per address, so a
 * caller cannot learn which grants or pairings R holds (item 3).
 * #1477 3b-5 (docs/design/1477-relay-first-contact.md §4.1, §4.3, §8): two requests to R itself. `GET /a2a/relay/offers`
 * lists to a host R is paired with the grant pairs R relays with that host at one end, each signed as an offer
 * (src/relay-offer.ts); `GET /a2a/relay/<grantId>/card` hands the grant's source the target's card as R reads it.
 * `POST /a2a/relay/<grantId>/pair` (§4.2) forwards the source's proposal to the target's `/a2a/pair/propose` as `direct`
 * forwards, only under a grant pair, with R's offer for the grant in `x-a2a-grant-offer` for B to check.
 * `POST /a2a/relay/<grantId>/check` (§10) forwards a double-sided check to the target's `/a2a/link-check` the same way.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/relay-forward
 */
import { type KeyObject } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { PinnedVerdict, PinnedVerifyInput } from '../pinned-verify.ts';
/** The mount: `/a2a/relay/<grantId>/<face>`. */
export declare const RELAY_FORWARD_PATH = "/a2a/relay";
/** R's offers to a host it is paired with (#1477 3b-5). */
export declare const RELAY_OFFERS_PATH = "/a2a/relay/offers";
/** Requests taken in per sliding minute: from one address, and in all (as `/a2a/relay-result`). */
export declare const RELAY_FORWARD_RATE: {
    readonly perSource: 60;
    readonly total: 240;
};
/** The time B has to answer: the budget a direct send has (`src/a2a-client.ts`). */
export declare const RELAY_FORWARD_TIMEOUT_MS = 15000;
/** The largest answer from B handed back to A: the cap a direct request has. */
export declare const RELAY_FORWARD_MAX_ANSWER_BYTES: number;
/** Why R turned a request away. The caller is told only `relay-capability-missing` and `relay-unreachable` by name. */
export type RelayForwardRefusal = 'path' | 'relayed' | 'grant' | 'claim' | 'capability' | 'unreachable';
/** How requests fared here since the host started (state). */
export interface RelayForwardCounts {
    forwarded: number;
    refused: Partial<Record<RelayForwardRefusal, number>>;
}
/** Why R turned B's result for A away (3b-3b-ii-d). Only `relay-unreachable` is told by name. */
export type RelayResultForwardRefusal = 'relayed' | 'grant' | 'input' | 'signature' | 'audience' | 'unreachable';
/** How B's results for A fared here since the host started (state), apart from requests. */
export interface RelayResultForwardCounts {
    forwarded: number;
    refused: Partial<Record<RelayResultForwardRefusal, number>>;
}
/** What R sends B, and what comes back. */
export interface RelayForwardSend {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Buffer;
}
export interface RelayForwardAnswer {
    readonly status: number;
    readonly contentType?: string;
    readonly body: Buffer;
}
export interface RelayForwardFaceDeps {
    readonly ctx: Context;
    readonly relayGrantsPath: string;
    readonly pairedPeersPath: string;
    /** A's claim on this host's pinned path, for the request as B will receive it (the host's verifier and book). */
    readonly verifyClaim: (input: PinnedVerifyInput) => PinnedVerdict;
    /** B's card, from the cache or fetched; undefined when it cannot be had. R hands it to A as its card cache holds it (3b-5 §4.1). */
    readonly card: (baseUrl: string) => Promise<unknown>;
    /** This host's node key: R signs the hop and its offers with it. */
    readonly privateKey: KeyObject;
    /** This host's own addresses: a request to R itself (its offers) is signed for one of them. */
    readonly audiences: () => readonly string[];
    /** Send the request to B within the budget; `unreachable` when no whole answer comes back in time. */
    readonly send?: (request: RelayForwardSend) => Promise<RelayForwardAnswer | 'unreachable'>;
    /** The host's only way out to peers (`peerFetch`: nothing leaves an isolated host); the sender goes through it. */
    readonly fetch?: typeof globalThis.fetch;
    readonly counts: RelayForwardCounts;
    /** B's results for A (3b-3b-ii-d), counted apart from requests. */
    readonly resultCounts?: RelayResultForwardCounts;
    readonly logger?: {
        readonly info: (msg: string) => void;
        readonly warn: (msg: string) => void;
        readonly debug?: (msg: string) => void;
    };
    readonly now?: () => number;
}
/**
 * The headers R carries to B: A's `x-a2a-caller…` headers, `X-A2A-Body-Sha256` and `Content-Type`, each as received.
 * Nothing else crosses: no cookie, no key, no forwarding header (design §4).
 * @param rawHeaders the request's headers, name and value in turn
 * @returns the headers by lower-case name; undefined when one of them comes twice
 */
export declare function carriedHeaders(rawHeaders: readonly string[]): Record<string, string> | undefined;
/** B's card declares that B takes a face through a relay, by the face's capability (L4 A, 3b-5 §2). */
export declare const declares: (card: unknown, capability: string) => boolean;
/**
 * Send over HTTP within the budget and read at most the answer cap; anything short of a whole answer is `unreachable`.
 * No redirect is followed: a 3xx comes back as an answer, and its `Location` is not handed on.
 * @param request where to, the headers and the body
 * @param fetchImpl the host's way out to peers
 */
export declare function sendOverHttp(request: RelayForwardSend, fetchImpl?: typeof globalThis.fetch): Promise<RelayForwardAnswer | 'unreachable'>;
/**
 * Register `POST /a2a/relay/<grantId>/<face>`, `POST /a2a/relay/<grantId>/result` for B's result for A (3b-3b-ii-d), and
 * `GET /a2a/relay/offers` and `GET /a2a/relay/<grantId>/card` (3b-5).
 * @param webServer the host's web server
 * @param d the context, the two books' paths, the host's pinned verifier, B's card, the node key, this host's addresses,
 *   the sender and the counts
 */
export declare function registerRelayForwardFace(webServer: WebServer, d: RelayForwardFaceDeps): void;
