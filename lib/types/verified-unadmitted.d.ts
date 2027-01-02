export declare const VERIFIED_UNADMITTED_MAX = 16;
export interface VerifiedUnadmittedInput {
    readonly caller: string;
    readonly callerOrigin: string;
    readonly signerKey: string;
    readonly targetTeam: string;
    readonly isCli: boolean;
}
export interface VerifiedUnadmittedRow {
    readonly caller: string;
    readonly callerOrigin: string;
    readonly signerFp8: string;
    readonly targetTeam: string;
    readonly isCli: boolean;
    readonly count: number;
    readonly lastAt: number;
}
export declare class VerifiedUnadmittedRing {
    private readonly rows;
    private readonly max;
    private readonly now;
    constructor(options?: {
        readonly max?: number;
        readonly now?: () => number;
    });
    /** Record one cryptographically verified caller that lacked admission for `targetTeam`. Returns true if recorded. */
    record(input: VerifiedUnadmittedInput): boolean;
    /** Newest-first read-only snapshot of verified-but-unadmitted inbound attempts. */
    list(): readonly VerifiedUnadmittedRow[];
}
