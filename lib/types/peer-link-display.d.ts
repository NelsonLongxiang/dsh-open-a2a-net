/** Host-specific badge projection only. Never use this to admit callers or choose CLI homes. */
import type { A2aPeerCard } from './types.ts';
export declare function peerLinkDisplay(peerUrl: string, d: {
    readonly card: A2aPeerCard | undefined;
    /** #1477: this host's owner paired with the peer under the card's key, and reaches it through a relay: neither seeds the other. */
    readonly relayPaired?: boolean;
    readonly ownUrl: string;
    /** Display aliases only; not an authorization or CLI-home proof. */
    readonly ownAudiences?: readonly string[];
    /** #787: local claim URLs this host declared specifically for this peer (admission uses the same set). */
    readonly ownPeerClaimUrls?: readonly string[];
    readonly seeds: readonly string[];
    readonly refs: readonly string[];
    readonly ownHandles: ReadonlySet<string>;
    readonly cards: readonly A2aPeerCard[];
}): {
    link: 'linked' | 'stranger';
    verified: boolean;
};
