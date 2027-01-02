/**
 * #838 Slice 2a, first piece: the paired blueprint object — one signed proposal that names two hosts and the network change each
 * of them would make, so two owners can each agree to their own half (the later slices).
 *
 * This is the OBJECT only. It reads no file, makes no request, writes no configuration and opens no route. Nothing here is a
 * pairing record (that is #952 P1, a long-lived trust record): a paired blueprint is one short-lived proposal.
 *
 * What `verifyPairBlueprint` proves: the object is whole (no field changed since signing), self-consistent (each host's id
 * carries the fingerprint of its own key), unexpired, and signed by one of the two hosts it names. What it does NOT prove: that
 * either key belongs to the host the reader means. A key here is checked against an 8-hex fingerprint only, which is far too
 * short to be an identity. Trust comes from the first-contact step that pins the other host's key from a card fetched from it
 * (a later slice); until then a verified object is a well-formed claim, never an authorisation, and nothing may act on it.
 *
 * Each half is then an ordinary `targetHost` blueprint for the host it names: the executor still checks every parameter, the
 * owner still confirms, and the other host's half is never run here.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pair-blueprint
 */
import { type KeyObject } from 'node:crypto';
export declare const PAIR_VERSION = 1;
/** A paired blueprint lives at most this long (the invite it will travel with expires in 15 minutes). */
export declare const PAIR_TTL_MAX_MS: number;
/** How far ahead of this host's clock a signing time may be. */
export declare const PAIR_SKEW_MS: number;
/** The largest wire form read (UTF-8 bytes). */
export declare const PAIR_WIRE_MAX: number;
/** The only operations a pair may carry: this host's network lists, one entry at a time. Anything else is refused. */
export declare const PAIR_OPS: readonly ["network.peer.add", "network.peer.remove", "network.originClaimByPeer.set", "network.audience.add", "network.audience.remove"];
export type PairOp = typeof PAIR_OPS[number];
export interface PairOpInput {
    readonly op: PairOp;
    readonly params: Readonly<Record<string, string>>;
}
/** A host as a blueprint's `targetHost` names it (`<team>@<fp8>`), with the public key the fingerprint is taken from. */
export interface PairHost {
    readonly id: string;
    readonly publicKey: string;
}
export interface PairBlueprint {
    readonly v: typeof PAIR_VERSION;
    readonly pairId: string;
    readonly issuedAt: number;
    readonly expires: number;
    /** Exactly two, in a fixed order; `ops[i]` is the half for `hosts[i]`. */
    readonly hosts: readonly [PairHost, PairHost];
    readonly ops: readonly [readonly PairOpInput[], readonly PairOpInput[]];
    /** Index into `hosts` of the host whose node key signed. */
    readonly signer: 0 | 1;
}
export type SignedPairBlueprint = PairBlueprint & {
    readonly signature: string;
};
export type PairRefusal = 'malformed' | 'version' | 'too-large' | 'ttl' | 'expired' | 'not-yet' | 'host' | 'key' | 'ops' | 'signer' | 'signature' | 'own-host' | 'own-key';
export type PairVerification = {
    readonly ok: true;
    readonly blueprint: SignedPairBlueprint;
} | {
    readonly ok: false;
    readonly reason: PairRefusal;
    readonly detail: string;
};
/**
 * Sign a paired blueprint with one of the two hosts' node keys.
 * @param fields what is proposed; `issuedAt` and `expires` are epoch milliseconds
 * @param privateKey the signing host's ed25519 node key; it must be the key `hosts[signer]` names
 * @param options as for `verifyPairBlueprint`: `emptyHalves` for a pairing proposed through a relay
 * @returns the signed object, or why it cannot be made (the same refusals verification gives)
 */
export declare function signPairBlueprint(fields: PairBlueprint, privateKey: KeyObject, options?: {
    readonly emptyHalves?: boolean;
}): SignedPairBlueprint | {
    readonly ok: false;
    readonly reason: PairRefusal;
    readonly detail: string;
};
/**
 * Read a paired blueprint from outside. Pure: no I/O. Anything unexpected is a refusal with a short code, never a throw.
 * @param input the object, or its JSON text
 * @param now the reader's clock, epoch milliseconds
 * @param options `emptyHalves`: both halves carry no operation, as in a pairing proposed through a relay (3b-5 §9). Only
 *   the relayed branch sets it; it is never read off the blueprint. By default each half carries at least one.
 */
export declare function verifyPairBlueprint(input: unknown, now: number, options?: {
    readonly emptyHalves?: boolean;
}): PairVerification;
/** What one host may take from a verified pair: its own half, as input for an ordinary `targetHost` blueprint. */
export interface PairHalf {
    readonly targetHost: string;
    readonly ops: readonly PairOpInput[];
    readonly other: PairHost;
    readonly pairId: string;
    readonly expires: number;
}
/**
 * This host's half of a verified pair. The other host's half is never returned.
 * @param blueprint a verified object
 * @param own this host's id (`<team>@<fp8>`), and its public key when the reader has it (checked when given)
 */
export declare function halfFor(blueprint: SignedPairBlueprint, own: {
    readonly id: string;
    readonly publicKey?: string;
}): PairHalf | {
    readonly ok: false;
    readonly reason: PairRefusal;
    readonly detail: string;
};
