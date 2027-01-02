/**
 * Seat tokens for the workbench market's MCP (market spec seat-token-exchange-spec.md; owner 2026-11-13: the host signs the
 * exchange with its node key, and teams on one host are not isolated from each other — recorded legacy difference L22).
 *
 * The host exchanges, per seat, a one-hour bearer token at `POST <market origin>/api/a2a/seat-token`. The request is signed with
 * the node's Ed25519 key over `JSON.stringify(["wm-seat-token/1", root, host, seat_id, ts, nonce, aud])`. The token lives only in
 * this process's memory, is exchanged again before it expires, and is never written anywhere. When no token can be had, the
 * caller gets a clear error: there is no fallback to a long-lived token.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/seat-token
 */
import { randomBytes } from 'node:crypto';
export const SEAT_TOKEN_TAG = 'wm-seat-token/1';
/** A token is exchanged again when less than this is left of it. */
export const SEAT_TOKEN_REFRESH_MS = 5 * 60_000;
/** The market issues one-hour tokens (spec: expires_in 3600); an answer claiming longer than this, counted from the request, is not believed. */
export const SEAT_TOKEN_TTL_MS = 60 * 60_000;
/** Clock difference tolerated between this host and the market when checking an answer's expiry. */
const SKEW_MS = 60_000;
const SEAT_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const TIMEOUT_MS = 15_000;
/** The bytes the node key signs (the market verifies exactly these). */
export function seatTokenCanonical(root, host, seatId, ts, nonce, aud) {
    return JSON.stringify([SEAT_TOKEN_TAG, root, host, seatId, ts, nonce, aud]);
}
export class SeatTokenError extends Error {
    code;
    retryAfterSeconds;
    constructor(code, message, retryAfterSeconds) {
        super(message);
        this.code = code;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}
/** One market's seat tokens, keyed by seat id; in memory only. */
export class SeatTokens {
    market;
    d;
    held = new Map();
    inflight = new Map();
    /** @param market - the market's origin (its MCP server URL's origin); it is also the audience the request names. */
    constructor(market, d) {
        this.market = market;
        this.d = d;
    }
    now() { return this.d.now?.() ?? Date.now(); }
    /** A usable token for the seat: the held one while more than {@link SEAT_TOKEN_REFRESH_MS} is left, else a fresh exchange. */
    async tokenFor(seatId) {
        const held = this.held.get(seatId);
        if (held !== undefined && held.expiresAt - this.now() > SEAT_TOKEN_REFRESH_MS)
            return held.token;
        const running = this.inflight.get(seatId);
        if (running !== undefined)
            return await running;
        const exchange = this.exchange(seatId).finally(() => { this.inflight.delete(seatId); });
        this.inflight.set(seatId, exchange);
        return await exchange;
    }
    /** The market refused the token on a call (401): forget it, so the next call exchanges a new one. */
    drop(seatId) { this.held.delete(seatId); }
    /** Seats holding a token now and when each expires (no token), for the team page. */
    status() {
        return [...this.held].map(([seatId, h]) => ({ seatId, expiresAt: new Date(h.expiresAt).toISOString() }));
    }
    async exchange(seatId) {
        if (!SEAT_ID.test(seatId))
            throw new SeatTokenError('no-seat', `seat id ${seatId} is not one the market's roster can hold`);
        const ts = this.now();
        const nonce = randomBytes(24).toString('base64url');
        const root = this.d.signer.root(), host = this.d.signer.host(), aud = this.market;
        const sig = this.d.signer.sign(seatTokenCanonical(root, host, seatId, ts, nonce, aud));
        const body = JSON.stringify({ v: 1, root, host, seat_id: seatId, ts, nonce, aud, sig });
        const send = this.d.fetch ?? (async (url, init) => await fetch(url, { ...init, redirect: 'error' }));
        let response;
        try {
            response = await send(`${this.market}/api/a2a/seat-token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
        }
        catch (error) {
            throw new SeatTokenError('unreachable', `the market at ${this.market} could not be reached for a seat token: ${String(error instanceof Error ? error.message : error).slice(0, 200)}`);
        }
        if (response.status === 429) {
            const after = Number(response.headers.get('retry-after'));
            throw new SeatTokenError('rate-limited', `the market limits seat-token exchanges; try again${Number.isFinite(after) && after > 0 ? ` in ${String(after)}s` : ' later'}`, Number.isFinite(after) && after > 0 ? after : undefined);
        }
        if (response.status === 401)
            throw new SeatTokenError('refused', 'the market refused this host a token for that seat (it checks: this host active with its pinned key, the seat in this host\'s latest roster, the seat not revoked)');
        if (response.status === 400)
            throw new SeatTokenError('bad-request', 'the market could not read the seat-token request');
        if (response.status !== 200)
            throw new SeatTokenError('unreachable', `the market answered HTTP ${String(response.status)} for a seat token`);
        let out;
        try {
            out = await response.json();
        }
        catch {
            throw new SeatTokenError('unreachable', 'the market\'s seat-token answer was not JSON');
        }
        const received = this.now();
        const expires = typeof out.expires_at === 'string' ? Date.parse(out.expires_at) : typeof out.expires_in === 'number' ? received + out.expires_in * 1_000 : NaN;
        if (typeof out.token !== 'string' || out.token === '' || /\s/.test(out.token) || out.token_type !== 'Bearer' || !Number.isFinite(expires) || out.seat?.seat_id !== seatId || out.seat?.host !== host) {
            throw new SeatTokenError('unreachable', 'the market\'s seat-token answer was not a token for this seat');
        }
        // Checked against when the answer arrived and the one-hour contract: an expired token, or one claiming to outlive it, is
        // never kept nor sent to an MCP server.
        if (expires <= received || expires > ts + SEAT_TOKEN_TTL_MS + SKEW_MS) {
            throw new SeatTokenError('unreachable', `the market's seat-token answer expires ${new Date(expires).toISOString()}, outside the one-hour token it issues`);
        }
        this.held.set(seatId, { token: out.token, expiresAt: expires });
        return out.token;
    }
}
