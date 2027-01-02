/**
 * Bounded, quality-scored peer store (GNUnet hostlist semantics, slice 2).
 * The configured peer list is a seed set, not the network: referral URLs
 * learned from fetched cards join the store, are bounded and quality-scored,
 * and persist across restarts. Failed fetches degrade a peer; a bad peer that
 * keeps failing is evicted, while seeds stay for the lifetime of the config
 * that named them. Design basis:
 * .agents/notes/proposed/feature/2026-08-16-gnunet-prior-art-for-a2a-topology.md.
 * @module @nelsonlongxiang/dsh-open-a2a-net/peer-store
 */
import type { Shut } from './peer-door.ts';
/** Hard cap on tracked peers, seeds included (hostlist bound: 30). */
export declare const PEER_CAP = 30;
/** Initial quality score of a seed or newly offered peer. */
export declare const INITIAL_SCORE = 10000;
/** Quality penalty on a failed fetch. */
export declare const FAILURE_PENALTY = 100;
/** Quality reward on a successful fetch. */
export declare const SUCCESS_REWARD = 100;
/** Score floor: at or below this a non-seed peer is evicted. */
export declare const EVICTION_FLOOR = 0;
/**
 * Eviction cooldown (the zombie-referral breaker): an evicted dead address
 * is refused by {@link PeerStore.offer} for this long — without it the
 * address comes straight back through a linked peer's card advertising
 * (evict → learn → fail → evict forever; observed grinding .156:3081 down
 * 3400 points). v1 keeps the window FIXED at 24h (dead-letter TTL
 * convention); progressive backoff is a future note, not this slice.
 */
export declare const EVICTION_COOLDOWN_MS: number;
/** Ledger bound: the newest 64 evictions survive (LRU by evictedAt). */
export declare const EVICTION_LEDGER_CAP = 64;
/** One eviction-ledger row: when a URL was evicted (epoch ms). */
export interface EvictionRecord {
    readonly url: string;
    readonly evictedAt: number;
}
/** One tracked peer. */
export interface PeerRecord {
    readonly url: string;
    score: number;
    readonly seed: boolean;
    /** The signed-card session the peer served last, when a fetch revealed it. */
    readonly session?: string;
    /** Epoch ms of the last contact attempt (success or failure) — the host
     *  rail's health lamp reads the recency of this (#20 W-C). */
    lastContactAt?: number;
    /** Whether that last attempt SUCCEEDED (gh#24): the lamp distinguishes a
     *  fresh success (green) from a fresh failure (red); recency alone made
     *  a dead peer glow green. */
    lastContactOk?: boolean;
    /** The HTTP answer it failed with, when there was one: a login in front of the peer shows there. Not read back at a start. */
    lastContactShut?: Shut;
}
/** The persisted store document (whole-file read/write, small by design). */
export interface PeerStoreSnapshot {
    readonly peers: readonly PeerRecord[];
    /** Eviction ledger (gh#46): absent on pre-cooldown files = empty. */
    readonly evictions?: readonly EvictionRecord[];
}
/**
 * Bounded, quality-scored peer collection with whole-file persistence.
 * Pure of any network: the caller drives fetch outcomes through
 * {@link noteFailure} / {@link noteSuccess} and feeds referral URLs through
 * {@link offer}.
 */
export declare class PeerStore {
    private readonly path;
    private readonly cap;
    private readonly persistDebounceMs;
    private readonly peers;
    /** Eviction ledger (gh#46): url → when it was evicted. Seeds never enter. */
    private readonly evictions;
    private readonly now;
    /**
     * @param seeds - the configured seed URLs; always retained (never evicted).
     * @param path - persistence file (`<dsh-home>/a2a/peers.json`); empty = no persistence.
     * @param cap - peer bound, seeds included (default {@link PEER_CAP}).
     */
    constructor(seeds: readonly string[], path: string, cap?: number, persistDebounceMs?: number, now?: () => number);
    /**
     * (Re)apply the configured seed set. The constructor calls it at boot; the #838 H hot reload calls it again when the
     * owner changes `peers`: new URLs become seeds, a removed one loses its immunity (it is no longer owner-configured)
     * and keeps what it learned, so ordinary eviction can drop it.
     */
    setSeeds(seeds: readonly string[]): void;
    /**
     * Every tracked peer URL: seeds first (in first-tracked order), then
     * offered peers by score descending (equal scores keep first-tracked order).
     * @returns the ordered peer URLs.
     */
    list(): readonly string[];
    /**
     * The operator-established subset (gh#8 N9): URLs that came from the
     * config seed set — never the referral-learned tail. Team-name resolution
     * rides this basis so a self-naming host nobody linked cannot capture
     * routes; probing and visibility keep the full list.
     */
    listSeeded(): readonly string[];
    /** Whether the store has room for one more peer. */
    private hasRoom;
    /**
     * Offer a referral URL learned from a fetched card. Bounded: an unknown
     * URL only joins when under the cap; a known URL changes nothing.
     * @param url - the referred card URL.
     * @param owner - the owner chose this address (a pairing through a relay): the cooldown does not hold it back.
     * @returns whether the peer is tracked (freshly joined or already known).
     */
    offer(url: string, owner?: boolean): boolean;
    /**
     * Drop one tracked peer outright — a self-referral (a peer listing this
     * node's own URL back at it) must not linger as a tracked peer. Seeds are
     * config-owned and stay.
     * @param url - the peer to forget.
     */
    drop(url: string): void;
    /**
     * Note a failed fetch of one peer. Every peer records the failed attempt
     * (the host-rail lamp turns red for a seed and a learned peer alike,
     * gh#24); only a non-seed's score drops, and an at-or-below-floor peer is
     * evicted, so a bad referral disappears rather than degrading forever.
     * Seeds are config-owned and never penalized.
     * @param url - the peer that failed.
     * @param shut - its HTTP answer, when it gave one.
     */
    noteFailure(url: string, shut?: Shut): void;
    /**
     * Note a successful fetch of one peer.
     * @param url - the peer that answered with a verified card.
     */
    noteSuccess(url: string): void;
    /**
     * The epoch ms of the last contact attempt with one tracked peer (#20 W-C
     * host-rail health lamp), or undefined when the store never touched it.
     */
    lastContact(url: string): number | undefined;
    /** The HTTP answer the last contact failed with, when there was one. */
    lastContactShut(url: string): Shut | undefined;
    /**
     * Whether the last contact attempt succeeded (gh#24) — undefined when no
     * attempt was ever recorded.
     */
    lastContactOk(url: string): boolean | undefined;
    /**
     * The current quality score of one tracked peer, for state reporting.
     * @param url - the peer URL.
     * @returns the score, or undefined when the peer is not tracked.
     */
    score(url: string): number | undefined;
    /**
     * Record the signed-card session a tracked peer served. The session is the
     * node identity (the same fact the self-referral guard judges), so learning
     * it per URL is what lets the caller collapse alias spellings of one node
     * (loopback vs LAN IP) into a single tracked peer.
     * @param url - the tracked peer the card came from.
     * @param session - the verified card's session label; empty is ignored.
     */
    learnSession(url: string, session: string): void;
    /**
     * The strongest tracked URL known to serve one node identity — seeds beat
     * referrals, then the higher score wins (ties keep first-tracked order).
     * @param session - the signed-card session to look up.
     * @returns the winning peer URL, or undefined when none is tracked.
     */
    bySession(session: string): string | undefined;
    /** Load a persisted snapshot on construction, if present. */
    private restore;
    /** Keep the ledger at its LRU bound: the oldest evictions fall off. */
    private pruneLedger;
    /**
     * Persist the current peer set (no-op when no path was configured).
     * Writes are debounced and asynchronous: a sweep that settles dozens of
     * fetch outcomes must not fire one synchronous writeFileSync per change
     * (each blocks the event loop for milliseconds on Windows). The dirty
     * flag coalesces the whole window into one async write; `flush()` lets
     * tests and teardown await the final state on disk. A crash inside the
     * window loses at most `persistDebounceMs` of score deltas — seeds are
     * re-seeded from config on every boot, and scores rebuild on contact.
     */
    private dirty;
    private closed;
    private writeChain;
    private pendingTimer;
    private persist;
    private writePending;
    /** Final teardown: drain once, then late peer responses cannot recreate this home. */
    close(): Promise<void>;
    /**
     * Await the last scheduled write (tests and teardown). Resolves when the
     * debounced write chain has settled with the current in-memory state.
     */
    flush(): Promise<void>;
}
