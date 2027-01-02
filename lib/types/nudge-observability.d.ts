/** Observation only; no scheduling, delivery or ledger authority. */
export interface NudgeEscalations {
    queued: number;
    unavailable: number;
    failed: number;
    lastAt?: number;
    lastError?: string;
}
export declare function safeObservationCode(error: unknown, fallback: string): string;
export declare class NudgeObservability {
    private readonly warn;
    private readonly now;
    private value;
    constructor(warn: (message: string) => void, now?: () => number);
    snapshot(): NudgeEscalations;
    note(result: 'queued' | 'unavailable' | 'failed', team: string, ref: string, error?: unknown): void;
}
