export declare const SEAT_TOKEN_TAG = "wm-seat-token/1";
/** A token is exchanged again when less than this is left of it. */
export declare const SEAT_TOKEN_REFRESH_MS: number;
/** The market issues one-hour tokens (spec: expires_in 3600); an answer claiming longer than this, counted from the request, is not believed. */
export declare const SEAT_TOKEN_TTL_MS: number;
/** The bytes the node key signs (the market verifies exactly these). */
export declare function seatTokenCanonical(root: string, host: string, seatId: string, ts: number, nonce: string, aud: string): string;
/** Why no token could be had: the market's answer, or the transport. */
export type SeatTokenFailure = 'refused' | 'rate-limited' | 'bad-request' | 'unreachable' | 'no-seat';
export declare class SeatTokenError extends Error {
    readonly code: SeatTokenFailure;
    readonly retryAfterSeconds?: number | undefined;
    constructor(code: SeatTokenFailure, message: string, retryAfterSeconds?: number | undefined);
}
/** The node's identity at the market: its registered root, its key fingerprint, and a signer with the node key. */
export interface SeatSigner {
    /** The root (origin) this host is registered under at the market. */
    readonly root: () => string;
    /** The node public key's fingerprint, first 8 hex (canvasOwnerFingerprint). */
    readonly host: () => string;
    /** base64 Ed25519 signature of `text` with the node private key. */
    readonly sign: (text: string) => string;
}
export type SeatTokenFetch = (url: string, init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
}) => Promise<{
    status: number;
    headers: {
        get(name: string): string | null;
    };
    json(): Promise<unknown>;
}>;
export interface SeatTokenDeps {
    readonly signer: SeatSigner;
    readonly now?: () => number;
    readonly fetch?: SeatTokenFetch;
}
/** One market's seat tokens, keyed by seat id; in memory only. */
export declare class SeatTokens {
    private readonly market;
    private readonly d;
    private readonly held;
    private readonly inflight;
    /** @param market - the market's origin (its MCP server URL's origin); it is also the audience the request names. */
    constructor(market: string, d: SeatTokenDeps);
    private now;
    /** A usable token for the seat: the held one while more than {@link SEAT_TOKEN_REFRESH_MS} is left, else a fresh exchange. */
    tokenFor(seatId: string): Promise<string>;
    /** The market refused the token on a call (401): forget it, so the next call exchanges a new one. */
    drop(seatId: string): void;
    /** Seats holding a token now and when each expires (no token), for the team page. */
    status(): Array<{
        seatId: string;
        expiresAt: string;
    }>;
    private exchange;
}
