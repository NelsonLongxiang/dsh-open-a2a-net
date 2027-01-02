/**
 * Unmasked-identity suppression: decentralized gossip mirrors peer lists back
 * and forth, so every alias of this node's own address comes home as an
 * inbound referral within minutes of being dropped. Fetching one is the
 * identity check that drops it (the fetched card carries our session id),
 * but the next inbound referral re-offers the same URL seconds later, and
 * the peer store flickers between present and dropped forever.
 *
 * The same flicker plagues alias spellings of OTHER tracked nodes: a peer
 * reached as both loopback and LAN IP drops one spelling on the alias
 * collapse, and the next mirrored referral re-offers it. This filter
 * therefore remembers each URL whose fetch revealed a settled identity —
 * self or an already-tracked peer — for a window far beyond any realistic
 * offer cadence: offers inside the window are refused without a network
 * round-trip. Shape-agnostic on purpose — alias spellings never seen before
 * (localhost vs 127.0.0.1 vs a hostname) suppress naturally once their first
 * fetch unmasks them.
 * @module @nelsonlongxiang/dsh-open-a2a-net/self-suppress
 */
/** How long an identity-revealing URL stays suppressed after its unmasking fetch. */
export declare const SELF_REFERRAL_SUPPRESS_MS: number;
/** Upper bound on remembered self-referral URLs inside the suppression window. */
export declare const SELF_REFERRAL_CAP = 512;
/** Bounded memory of URLs whose recent fetch proved they serve a known identity. */
export declare class SelfReferralFilter {
    private readonly remembered;
    private readonly now;
    /** @param now - injectable clock for deterministic tests. */
    constructor(now?: () => number);
    /**
     * Record that fetching `url` served this node's own card. Expired entries
     * prune first, so the map stays bounded by the live offer cadence.
     */
    remember(url: string): void;
    /**
     * Whether one inbound referral is still worth offering to the store.
     * A URL unmasked as self inside the suppression window refuses without a
     * fetch; every other URL passes through unchanged.
     */
    shouldOffer(url: string): boolean;
    /** Drop entries past the window (called from the mutating entry points). */
    private prune;
}
