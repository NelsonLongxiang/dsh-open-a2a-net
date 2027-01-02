/** #990: default upper bound on cached peer cards (tracked peers and delegates stay protected). */
export const CARD_CACHE_CAP = 256;
/**
 * #990: Map-compatible peer-card cache that evicts expired and oldest unprotected entries
 * once the table exceeds `cap`, while preserving active tracked peers and delegates.
 */
export class BoundedCardCache extends Map {
    cap;
    ttlMs;
    protectedUrls;
    now;
    constructor(options = {}) {
        super();
        this.cap = Math.max(1, options.cap ?? CARD_CACHE_CAP);
        this.ttlMs = options.ttlMs ?? (() => 0);
        this.protectedUrls = options.protectedUrls;
        this.now = options.now ?? Date.now;
    }
    set(url, entry) {
        super.delete(url);
        super.set(url, entry);
        if (this.size > this.cap)
            this.prune();
        return this;
    }
    prune() {
        const keep = new Set(this.protectedUrls?.() ?? []);
        const ttl = this.ttlMs();
        if (ttl > 0) {
            const now = this.now();
            for (const [key, entry] of this) {
                if (this.size <= this.cap)
                    return;
                if (keep.has(key))
                    continue;
                if (now - entry.at >= ttl)
                    super.delete(key);
            }
        }
        for (const key of this.keys()) {
            if (this.size <= this.cap)
                return;
            if (keep.has(key))
                continue;
            super.delete(key);
        }
    }
}
