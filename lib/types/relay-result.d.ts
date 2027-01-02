/**
 * #1477 3b-3a (L5 A): the signed result that a receiving host returns for a task it got through a relay, and the sending
 * host's reading of it. The body is the receipt text exactly as receipt envelope v2 writes it (header line, machine line,
 * prose); the task id comes from the header line. The signature is Ed25519 over a tagged array, built the way OriginClaim
 * builds its own (src/origin-claim.ts): `JSON.stringify(["a2a-relay-result/1", audienceA, taskId, outcome, disposition,
 * bodySha256, ts])`, with an absent outcome or disposition written as null and ts in epoch milliseconds. Only receipts
 * that settle a task are results; the three that only mark one (acknowledged, progress, attention with a question) are not.
 * Spec and frozen vector: docs/design/1477-relay-result.md. This module only signs, reads and verifies; the sending host's
 * face and its settlement come with it in 3b-3a, the relay's forwarding in 3b-3b.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-result
 */
import { type KeyObject } from 'node:crypto';
export declare const RELAY_RESULT_TAG = "a2a-relay-result/1";
export declare const RELAY_RESULT_PATH = "/a2a/relay-result";
/** A result is one receipt; 64 KiB is far above any receipt a host writes. */
export declare const RELAY_RESULT_MAX_BYTES: number;
export declare const RELAY_RESULT_TS_HEADER = "x-a2a-result-ts";
export declare const RELAY_RESULT_AUD_HEADER = "x-a2a-result-aud";
export declare const RELAY_RESULT_SIG_HEADER = "x-a2a-result-sig";
/** What the signature covers; `outcome` and `disposition` are what the receipt parser reads, or null. */
export interface RelayResultFields {
    readonly audience: string;
    readonly taskId: string;
    readonly outcome: string | null;
    readonly disposition: string | null;
    readonly bodySha256: string;
    readonly ts: number;
}
/** Why a request is not a readable result: bad headers or body (`input`), or a receipt that does not settle a task. */
export type RelayResultRefusal = 'input' | 'not-a-result';
/**
 * The exact text the signature is over.
 * @param f the signed fields
 */
export declare function relayResultCanonical(f: RelayResultFields): string;
/**
 * The receipt in a body, when the body is UTF-8 text holding a receipt that settles a task.
 * @param body the request body's bytes
 */
export declare function resultIn(body: Uint8Array): {
    readonly ok: true;
    readonly text: string;
    readonly taskId: string;
    readonly outcome: string | null;
    readonly disposition: string | null;
} | {
    readonly ok: false;
    readonly reason: RelayResultRefusal;
};
/**
 * The receiving host signs a result for the host that sent the task.
 * @param body the receipt text's bytes, sent as they are
 * @param audience the sending host's origin
 * @param privateKey this host's Ed25519 key
 * @param now the signing time in epoch milliseconds
 * @returns the three headers to send with the body, or why the body is not a result
 */
export declare function signRelayResult(body: Uint8Array, audience: string, privateKey: KeyObject, now?: number): {
    readonly ok: true;
    readonly headers: Readonly<Record<string, string>>;
} | {
    readonly ok: false;
    readonly reason: RelayResultRefusal;
};
/**
 * The sending host reads a result request: the three headers and a body holding a receipt that settles a task.
 * @param body the request body's bytes, as received
 * @param header the request's header, by lower-case name
 * @returns the signed fields, the signature and the receipt text they were read from (the text to settle with), or why
 *   it is not a readable result
 */
export declare function readRelayResult(body: Uint8Array, header: (name: string) => string | undefined): {
    readonly ok: true;
    readonly fields: RelayResultFields;
    readonly signature: string;
    readonly text: string;
} | {
    readonly ok: false;
    readonly reason: RelayResultRefusal;
};
/**
 * Whether a result was signed under the receiving host's pinned key.
 * @param fields what `readRelayResult` read
 * @param signature the request's signature
 * @param publicKey the key pinned for the receiving host's pairing (base64 SPKI DER)
 */
export declare function verifyRelayResult(fields: RelayResultFields, signature: string, publicKey: string): boolean;
