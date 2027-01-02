import { originClaimRefusalNext } from "../origin-claim.js";
import { attended, registerFace } from "./route-policy.js";
import { unattended } from "../unattended.js";
/** Coalesce a burst of store writes (a drag that adds three members) into one ping. */
export const CANVAS_NOTIFY_DEBOUNCE_MS = 400;
/** A peer's pings refresh its card at most this often. */
export const CANVAS_REFRESH_MIN_GAP_MS = 1_000;
/** #990: upper bound on per-peer refresh timestamps after expired entries are swept. */
export const CANVAS_REFRESH_TRACK_CAP = 256;
const SEND_TIMEOUT_MS = 5_000;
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
export async function refreshPeerCard(d, url) {
    for (let pass = 0; pass < 2; pass += 1) {
        const hit = d.cardCache.get(url);
        if (hit !== undefined)
            d.cardCache.set(url, { at: 0, card: hit.card });
        await d.cachedCardFetch(url);
    }
}
/**
 * #282 S1 R6: the one next step of a refused change ping. Fixed text: it says no more about this host than the error does.
 * @param code - which refusal.
 * @returns the step to take.
 */
export function canvasPingRefusalNext(code, reason) {
    switch (code) {
        case 'canvas-ping-method': return 'send the ping to /a2a/canvas-changed with POST';
        case 'canvas-ping-peer': return 'this host takes a ping only from a peer it tracks and has read a card from: have it add your URL as a peer, and send that same URL in X-A2A-Caller-URL';
        case 'untrusted-origin': return originClaimRefusalNext(reason) ?? 'fix what the reason in the error names (sign with the key on your card, as the team that card names, with a current time), then ping again';
        case 'canvas-ping-closing': return 'ping again once this host is back';
    }
}
/**
 * Register the receive face and subscribe the send side to the canvas store.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link CanvasNotifyDeps}.
 */
export function registerCanvasNotify(webServer, d) {
    const { ctx, logger, peerStore, canvasStore, originClaimHeaders, verifyOriginClaim, callerLinkedToThisHost } = d;
    // ── send ──
    let timer;
    const recipients = () => peerStore.list().filter(url => {
        const card = d.cardCache.get(url)?.card;
        // The card face's own predicate (bare-zone caller, as originClaimHeaders
        // signs it): only a peer that is served the full card ever sees canvasOrg.
        return card !== undefined && callerLinkedToThisHost(card.team, url, card);
    });
    // Who was linked at the last flush. A change can end a link (dissolving
    // the only team that names a peer's handle), and that peer must still
    // hear about it — its next card read is what drops the mirror.
    let lastRecipients = [];
    const flush = () => {
        timer = undefined;
        const now = recipients();
        const tracked = new Set(peerStore.list()); // an untracked peer gets no more envelopes
        const targets = new Set([...now, ...lastRecipients.filter(url => tracked.has(url))]);
        lastRecipients = now;
        for (const url of targets) {
            const target = url.replace(/\/$/, '') + '/a2a/canvas-changed';
            // #1158 review: sign inside the promise chain. flush runs in a timer, so a signer that throws (a host team that
            // cannot be an HTTP header, ORIGIN_CLAIM_CALLER_NOT_ASCII) must land in the rejection handler below, not escape as
            // an uncaughtException that takes the host down.
            void Promise.resolve().then(() => d.peerFetch(target, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...originClaimHeaders({ url: target, method: 'POST', body: '{}' }) },
                body: '{}',
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
            })).then(async (reply) => {
                const out = await reply.json().catch(() => undefined);
                if (out?.ok !== true)
                    logger.debug(`a2a: canvas-changed ping to ${url} not taken: ${typeof out?.error === 'string' ? out.error : `HTTP ${String(reply.status)}`}`);
            }).catch((error) => {
                // A down peer re-reads the card on its own TTL once it is back.
                logger.debug(`a2a: canvas-changed ping to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
    };
    ctx.effect(() => canvasStore.onChange(() => {
        if (timer === undefined)
            timer = setTimeout(flush, CANVAS_NOTIFY_DEBOUNCE_MS);
    }), 'a2a: canvas change notifier');
    ctx.effect(() => () => {
        if (timer !== undefined)
            clearTimeout(timer);
        timer = undefined;
    }, 'a2a: canvas change notifier timer');
    // ── receive ──
    const lastRefresh = new Map();
    const trailing = new Map();
    const refresh = (url) => {
        const now = Date.now();
        for (const [key, at] of lastRefresh) {
            if (now - at >= CANVAS_REFRESH_MIN_GAP_MS)
                lastRefresh.delete(key);
        }
        lastRefresh.delete(url);
        lastRefresh.set(url, now);
        while (lastRefresh.size > CANVAS_REFRESH_TRACK_CAP) {
            lastRefresh.delete(lastRefresh.keys().next().value);
        }
        unattended(d.logger, `a2a: reading the card of ${url} again`, () => refreshPeerCard(d, url));
    };
    let disposed = false;
    ctx.effect(() => () => {
        disposed = true;
        for (const handle of trailing.values())
            clearTimeout(handle);
        trailing.clear();
        lastRefresh.clear();
    }, 'a2a: canvas-changed trailing refreshes');
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/canvas-changed',
        handler: (req, res) => {
            const send = (payload) => {
                const text = JSON.stringify(payload);
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
                res.end(text);
            };
            const refuse = (code, error, reason) => { send({ ok: false, code, error, next: canvasPingRefusalNext(code, reason) }); };
            // Retain only bounded raw ping bytes for Sig3 verification; cut off oversized uploads.
            let size = 0;
            const chunks = [];
            req.on('data', (chunk) => { size += chunk.length; if (size > 4 * 1024) {
                req.destroy();
                return;
            } chunks.push(chunk); });
            req.on('end', () => {
                attended(res, ctx, async () => {
                    if (req.method !== 'POST') {
                        refuse('canvas-ping-method', 'POST required');
                        return;
                    }
                    // Tracked first, from the claimed URL: it must BE a tracked peer URL
                    // whose card is already cached, so verifying the claim never fetches
                    // anything a caller chose (no stranger host, no path on a peer).
                    const claimed = String(req.headers['x-a2a-caller-url'] ?? '').replace(/\/$/, '');
                    const tracked = claimed === '' ? [] : peerStore.list().filter(url => url.replace(/\/$/, '') === claimed && d.cardCache.get(url)?.card !== undefined);
                    if (tracked.length === 0) {
                        refuse('canvas-ping-peer', 'caller is not a tracked peer of this host');
                        return;
                    }
                    const claim = await verifyOriginClaim(req, { rawBody: Buffer.concat(chunks) });
                    if (!claim.ok) {
                        refuse('untrusted-origin', `untrusted-origin: OriginClaim verification failed (${claim.reason})`, claim.reason);
                        return;
                    }
                    if (disposed) {
                        refuse('canvas-ping-closing', 'host is shutting down');
                        return;
                    }
                    // Rate limit without losing an update: a ping inside the gap is
                    // deferred to one trailing refresh at the gap's end, never dropped.
                    let refreshed = 0;
                    let deferred = 0;
                    for (const url of tracked) {
                        const wait = CANVAS_REFRESH_MIN_GAP_MS - (Date.now() - (lastRefresh.get(url) ?? 0));
                        if (wait <= 0) {
                            refresh(url);
                            refreshed += 1;
                            continue;
                        }
                        deferred += 1;
                        if (!trailing.has(url))
                            trailing.set(url, setTimeout(() => { trailing.delete(url); refresh(url); }, wait));
                    }
                    send({ ok: true, refreshed, deferred });
                });
            });
        },
    }), 'a2a: canvas-changed peer route');
}
