/**
 * Canvas change notification (owner ruling 2026-10-29: single owner + mirror).
 *
 * A canvas team belongs to the host that created it. Peers MIRROR it from the
 * owner's full card (`canvasOrg`, rendered through the state face's
 * `peerOrg`) and EDIT it through the fleet relay (`/__dsh_a2a/fleet-canvas-op`
 * → the owner's `/a2a/canvas-op`). Nothing is replicated, so there is no
 * merge: the owner's store is the single truth. What was missing is
 * freshness — a mirror only moved when the 60s card-cache window lapsed.
 *
 * This face closes that gap with a content-free ping:
 * - SEND: any change to this host's canvas store (local board, a peer's
 *   canvas-op, a leave/archive prune) schedules one debounced
 *   `POST /a2a/canvas-changed` to every tracked peer that is linked to this
 *   host by the same predicate the card face uses to serve the full card —
 *   exactly the peers that can see `canvasOrg` at all. The body is empty:
 *   the ping says "re-read my card", never what changed.
 * - RECEIVE: a verified OriginClaim from a TRACKED peer marks that peer's
 *   cached card stale (the card stays readable — no frame flicker) and
 *   refetches it through the shared single-flight cache; the board's next
 *   3s poll renders the new org. Per-peer rate limit; a caller whose claimed
 *   URL is not exactly a tracked peer with a cached card is refused before
 *   its claim is verified (nothing is fetched on its say-so), an unsigned one
 *   right after.
 * @module src/faces/canvas-notify
 */
import type { IncomingMessage } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type WebServer from '@deepseek-ai/dsh-host-webserver';
import type { A2aPeerCard } from '../types.ts';
import type { CanvasStore } from '../canvas-store.ts';
import type { PeerStore } from '../peer-store.ts';
import type { CardCacheEntry } from '../runtime.ts';
import { type OriginClaimTarget } from '../origin-claim.ts';
/** Coalesce a burst of store writes (a drag that adds three members) into one ping. */
export declare const CANVAS_NOTIFY_DEBOUNCE_MS = 400;
/** A peer's pings refresh its card at most this often. */
export declare const CANVAS_REFRESH_MIN_GAP_MS = 1000;
/** #990: upper bound on per-peer refresh timestamps after expired entries are swept. */
export declare const CANVAS_REFRESH_TRACK_CAP = 256;
/** The captures this face needs from `apply()`. */
export interface CanvasNotifyDeps {
    readonly ctx: Context;
    readonly logger: ReturnType<Context['logger']>;
    readonly peerStore: PeerStore;
    readonly canvasStore: CanvasStore;
    readonly cardCache: Map<string, CardCacheEntry>;
    readonly originClaimHeaders: (target: OriginClaimTarget) => Record<string, string>;
    readonly verifyOriginClaim: (req: IncomingMessage, options?: {
        readonly rawBody?: Uint8Array;
    }) => Promise<{
        ok: true;
        caller: string;
        callerUrl: string;
        card: A2aPeerCard;
    } | {
        ok: false;
        reason: string;
    }>;
    readonly callerLinkedToThisHost: (caller: string, callerUrl: string, callerCard: A2aPeerCard | undefined) => boolean;
    readonly cachedCardFetch: (url: string) => Promise<A2aPeerCard | undefined>;
    /** gh#193: the host's guarded peer fetch (refuses while isolated). */
    readonly peerFetch: typeof globalThis.fetch;
}
/**
 * Re-read one peer's card now. Each pass pre-stales the entry (the literal
 * carries no missAt) so it is a GENUINE refetch: pass 1 may join a flight
 * that started before the peer's change; pass 2 always starts after the
 * first settled — that one is the answer. A miss keeps the last good card
 * inside cachedCardFetch itself (the missAt window); there is nothing to
 * restore here.
 * @param d - the card cache and its single-flight fetch.
 * @param url - the tracked peer URL.
 */
export declare function refreshPeerCard(d: Pick<CanvasNotifyDeps, 'cardCache' | 'cachedCardFetch'>, url: string): Promise<void>;
export type CanvasPingRefusalCode = 'canvas-ping-method' | 'canvas-ping-peer' | 'untrusted-origin' | 'canvas-ping-closing';
/**
 * #282 S1 R6: the one next step of a refused change ping. Fixed text: it says no more about this host than the error does.
 * @param code - which refusal.
 * @returns the step to take.
 */
export declare function canvasPingRefusalNext(code: CanvasPingRefusalCode, reason?: string): string;
/**
 * Register the receive face and subscribe the send side to the canvas store.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link CanvasNotifyDeps}.
 */
export declare function registerCanvasNotify(webServer: WebServer, d: CanvasNotifyDeps): void;
