/**
 * #838 Slice 1 T3: can this peer take a live network change?
 *
 * A later paired blueprint will send network changes to another host. A host older than the hot-load release (0.8.5) reads its
 * network keys only at start, so a change sent there is written but not in force until it restarts, and a host older than the
 * `targetHost` check cannot refuse a blueprint aimed at another host. Before sending, the sender needs an honest answer.
 *
 * The only evidence that counts as "supported" is a signed capability bit on the peer's card (`liveNetConfig`,
 * `blueprintTargetHost`): capabilities are inside the signature, so the peer itself said it. The card `version` is NOT signed:
 * it can say "too old" (a hint, worded as one), never "new enough", because a lie in that direction would turn a silent
 * non-reload into a reported success. A peer that is not provably old and has no bit is `unknown`, and `unknown` is never
 * treated as supported. Nothing here makes a request or reads a credential.
 * @module @nelsonlongxiang/dsh-open-a2a-net/peer-net-capability
 */
/** The first release that hot-loads the network keys (#995). Anything older reads them at start only. */
export declare const LIVE_NET_CONFIG_SINCE: readonly [0, 8, 5];
export type NetCapabilityState = 'supported' | 'unsupported' | 'unknown';
/** `signed-capability`: the peer's own signed bit. `version-hint`: the unsigned version says the peer predates the feature. `none`: nothing to go on. */
export type NetCapabilityBasis = 'signed-capability' | 'version-hint' | 'none';
export interface PeerNetCapabilityVerdict {
    readonly state: NetCapabilityState;
    readonly basis: NetCapabilityBasis;
}
export interface PeerNetCapability {
    readonly liveNetConfig: PeerNetCapabilityVerdict;
    readonly blueprintTargetHost: PeerNetCapabilityVerdict;
    /** Owner-facing sentences; empty when nothing stands out. A version hint is worded as an unsigned hint. */
    readonly notes: readonly string[];
}
/** The slice of a peer card this reads. `capabilities` is signed; `version` is not. */
export interface CapabilityCard {
    readonly capabilities?: unknown;
    readonly version?: unknown;
}
/** The capability names this host declares on its own signed card (src/index.ts), so a newer peer can read them here. */
export declare const NET_CAPABILITY_BITS: {
    readonly liveNetConfig: true;
    readonly blueprintTargetHost: true;
};
/** The numeric `major.minor.patch` core of a version string, or undefined when it is not one. A prerelease tag is ignored. */
export declare function versionCore(version: unknown): readonly [number, number, number] | undefined;
export declare function peerNetCapability(card: CapabilityCard | undefined): PeerNetCapability;
