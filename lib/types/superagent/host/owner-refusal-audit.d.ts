import type { IncomingMessage } from 'node:http';
/** Lines kept per window; refusals past it are counted, not written. */
export declare const REFUSAL_MAX_PER_WINDOW = 30;
/** The window, in milliseconds. */
export declare const REFUSAL_WINDOW_MS = 60000;
/** The live file is moved to `.1` once it reaches this size (1 MiB). */
export declare const REFUSAL_FILE_MAX_BYTES: number;
/** What was refused: the status, the code the refusal carried, and for a token why. */
export interface OwnerRefusal {
    readonly status: 401 | 403;
    readonly code: string;
    readonly reason?: string;
}
export interface RefusalLimits {
    readonly maxPerWindow?: number;
    readonly windowMs?: number;
    readonly maxBytes?: number;
}
type Req = Pick<IncomingMessage, 'headers'> & Partial<Pick<IncomingMessage, 'method' | 'url'>>;
/** The first 12 hex digits of the SHA-256 of a credential: enough to tell two apart, nothing to guess it from. */
export declare function credentialFingerprint(secret: string): string;
export declare class OwnerRefusalAudit {
    private readonly path;
    private readonly now;
    private readonly limits;
    private windowStart;
    private written;
    private dropped;
    private readonly seen;
    /**
     * @param path - `<dsh-home>/a2a/owner-refusals-audit.jsonl`.
     * @param now - the clock.
     * @param limits - the rate and size bounds (tests pass small ones).
     */
    constructor(path: string, now?: () => Date, limits?: RefusalLimits);
    /**
     * Keep one refused request. The same request object is kept once, however many layers refuse it.
     * @returns whether a line was written (false: already kept, over the rate bound, or the file could not be written).
     */
    record(request: Req, refusal: OwnerRefusal): boolean;
    private append;
}
export {};
