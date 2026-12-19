/**
 * Shared A2A runtime types (gh#77): shapes that used to be declared inside
 * `apply()` and are now read by the face modules as well.
 * @module src/runtime
 */
import type { A2aPeerCard } from './types.ts'

/**
 * Recent routing activity for the network panel: a bounded ring of the
 * latest inbound and outbound route outcomes, newest last. The state route
 * serves a copy; the panel derives unread badges from new entries.
 */
export interface RouteActivityEntry {
  readonly ts: number
  readonly dir: 'in' | 'out' | 'fwd'
  readonly team: string
  readonly peer: string
  readonly ok: boolean
}

/**
 * In-flight outbound routes: a route registers on dial and unregisters on
 * settlement, so the panel can show collaboration in progress ("who is
 * waiting on whom") — the state route serves a snapshot.
 */
export interface InFlightRoute {
  readonly id: number
  readonly team: string
  readonly peer: string
  readonly startedAt: number
}

/** One peer-card cache entry: when it was fetched and what came back. */
export interface CardCacheEntry { at: number; card: A2aPeerCard | undefined; missAt?: number }

/** #990: default upper bound on cached peer cards (tracked peers and delegates stay protected). */
export const CARD_CACHE_CAP = 256

/** Options for {@link BoundedCardCache}. */
export interface BoundedCardCacheOptions {
  readonly cap?: number
  readonly ttlMs?: () => number
  readonly protectedUrls?: () => Iterable<string>
  readonly now?: () => number
}

/**
 * #990: Map-compatible peer-card cache that evicts expired and oldest unprotected entries
 * once the table exceeds `cap`, while preserving active tracked peers and delegates.
 */
export class BoundedCardCache extends Map<string, CardCacheEntry> {
  private readonly cap: number
  private readonly ttlMs: () => number
  private readonly protectedUrls?: () => Iterable<string>
  private readonly now: () => number

  constructor(options: BoundedCardCacheOptions = {}) {
    super()
    this.cap = Math.max(1, options.cap ?? CARD_CACHE_CAP)
    this.ttlMs = options.ttlMs ?? (() => 0)
    this.protectedUrls = options.protectedUrls
    this.now = options.now ?? Date.now
  }

  override set(url: string, entry: CardCacheEntry): this {
    super.delete(url)
    super.set(url, entry)
    if (this.size > this.cap) this.prune()
    return this
  }

  private prune(): void {
    const keep = new Set(this.protectedUrls?.() ?? [])
    const ttl = this.ttlMs()
    if (ttl > 0) {
      const now = this.now()
      for (const [key, entry] of this) {
        if (this.size <= this.cap) return
        if (keep.has(key)) continue
        if (now - entry.at >= ttl) super.delete(key)
      }
    }
    for (const key of this.keys()) {
      if (this.size <= this.cap) return
      if (keep.has(key)) continue
      super.delete(key)
    }
  }
}
