export type OriginClaimByPeerReason = 'unparsable-peer' | 'peer-userinfo' | 'peer-protocol' | 'peer-query-or-fragment' | 'unparsable-claim' | 'claim-userinfo' | 'claim-protocol' | 'claim-query-or-fragment' | 'conflict';
export interface OriginClaimPeerRule {
    readonly kind: 'origin' | 'mount';
    /** Origin (`https://hub.example.invalid`) or origin+path (`https://f.example/node`). */
    readonly key: string;
    readonly claimUrl: string;
}
export interface IgnoredOriginClaimByPeer {
    readonly peer: string;
    readonly claimUrl: string;
    readonly reason: OriginClaimByPeerReason;
}
export interface NormalizedOriginClaimByPeer {
    readonly rules: readonly OriginClaimPeerRule[];
    readonly ignored: readonly IgnoredOriginClaimByPeer[];
}
/**
 * Drop unusable entries; when two keys normalize to the same peer with
 * different claim URLs, drop every copy of that peer.
 */
export declare function normalizeOriginClaimByPeer(input: Readonly<Record<string, unknown>> | undefined): NormalizedOriginClaimByPeer;
/** The effective map operators can inspect: normalized peer key → local claim URL. */
export declare function originClaimByPeerMap(rules: readonly OriginClaimPeerRule[]): Record<string, string>;
/**
 * The first exact rule for `targetUrl`: longest matching mount path, else
 * an origin rule for that exact origin. No suffix or sibling-path match.
 */
export declare function matchOriginClaimByPeer(targetUrl: string, rules: readonly OriginClaimPeerRule[]): OriginClaimPeerRule | undefined;
/** The callerUrl to sign for `targetUrl`, or `defaultUrl` when no rule matches. */
export declare function claimUrlForTarget(targetUrl: string, rules: readonly OriginClaimPeerRule[], defaultUrl: string): string;
/** Local card URLs this host recognizes as itself when judging `peerUrl`. */
export declare function ownClaimUrlsForPeer(peerUrl: string, rules: readonly OriginClaimPeerRule[], defaultUrl: string): string[];
/** Every local claim URL the operator named (the default plus every mapped value). */
export declare function allOwnClaimUrls(rules: readonly OriginClaimPeerRule[], defaultUrl: string): string[];
/** Whether a peer card lists one of our claim URLs (root: origin match; mount: exact path). */
export declare function cardListsOwnClaim(peers: readonly string[] | undefined, ownClaimUrls: readonly string[]): boolean;
/** Whether `callerUrl` is one of this host's own card URLs (self-call, not a bilateral seed). */
export declare function isOwnClaimCaller(callerUrl: string, ownClaimUrls: readonly string[]): boolean;
/** A one-line warning for an ignored mapping; never includes userinfo or a raw secret-shaped value. */
export declare function originClaimByPeerWarning(row: IgnoredOriginClaimByPeer): string;
