import type { A2aPeerCard } from './types.ts';
/** A verified, operator-linked host's full card at link time. */
export interface CliHomeCandidate {
    readonly url: string;
    readonly linked: boolean;
    readonly card?: A2aPeerCard;
}
/** Canonical root HTTP(S) origin; address aliases remain distinct trust decisions. */
export declare function cliHomeOrigin(value: unknown): string | undefined;
export type CliHomeDecision = {
    readonly ok: true;
    readonly home?: string;
} | {
    readonly ok: false;
    readonly error: string;
};
/** Read-only projection of the same fresh evidence used by explicit home validation. */
export declare function cliHomeChoices(handle: string, candidates: readonly CliHomeCandidate[], locallyHeld?: boolean): {
    homes: string[];
    unreadable: number;
    held?: true;
};
/** Count origins, not URL aliases: two card URLs on one host are one home. */
export declare function decideCliHome(handle: string, requested: unknown, candidates: readonly CliHomeCandidate[], locallyHeld?: boolean): CliHomeDecision;
