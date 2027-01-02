import { type NetCapabilityState } from './peer-net-capability.ts';
/** The slice of a cached peer card the inventory reads. */
export interface InventoryCard {
    readonly team?: string;
    readonly publicKey?: string;
    readonly capabilities?: unknown;
    readonly version?: unknown;
}
/** One cache row: `miss` is set when the last fetch of this peer's card failed. */
export interface InventoryCardRow {
    readonly url: string;
    readonly card: InventoryCard | undefined;
    readonly miss?: boolean;
}
export type InventoryCardState = 'cached' | 'not-cached' | 'last-fetch-failed' | 'no-key';
export interface PairingEdge {
    /** The peer exactly as written in `peers` (the first spelling, when one peer is written two ways). */
    readonly baseUrl: string;
    /** Other spellings of the same peer in `peers`; a pairing would hold one. */
    readonly alsoWrittenAs: readonly string[];
    readonly cardState: InventoryCardState;
    /** The team the cached card names; absent without a card. */
    readonly team?: string;
    /** First 8 hex of sha256 over the cached card's public key; `unknown` without one. */
    readonly fingerprint: string;
    /** The per-peer claim URL `originClaimByPeer` holds for this peer, if any: hand configuration that only serves this link. */
    readonly claimOverride?: string;
    /** #838 T3: whether this peer takes a live network change and honors a blueprint's target host, read from its cached card. `unknown` is never `supported`. */
    readonly netConfig: {
        readonly liveNetConfig: NetCapabilityState;
        readonly blueprintTargetHost: NetCapabilityState;
    };
    /** What the owner should look at before pairing this link; empty when nothing stands out. */
    readonly notes: readonly string[];
}
export interface PairingInventory {
    /** This host's own fingerprint, so the other host's inventory can be read against this one. */
    readonly ownFingerprint: string;
    readonly edges: readonly PairingEdge[];
    /** Counts the owner reads at a glance. */
    readonly summary: {
        readonly links: number;
        readonly withFingerprint: number;
        readonly withoutFingerprint: number;
        readonly withClaimOverride: number;
        readonly audiences: number;
    };
    readonly notes: readonly string[];
}
export declare function pairingInventory(args: {
    readonly peers: readonly string[];
    readonly originClaimByPeer: Readonly<Record<string, string>>;
    readonly originClaimAudiences: readonly string[];
    readonly cards: readonly InventoryCardRow[];
    /** This host's own public key (base64 SPKI), for the own fingerprint. */
    readonly ownPublicKey?: string;
}): PairingInventory;
