import type { A2aPeerCard } from './types.ts';
export type TeamSeenAs = 'host-team' | 'session' | 'canvas';
export interface TeamHost {
    readonly url: string;
    readonly session: string;
    readonly seenAs: TeamSeenAs;
    readonly linked: boolean;
}
export interface TeamLocation {
    /** `linked`: a host the operator linked lists it. `unlinked-claim`: only hosts this host is not linked to claim it. `unknown`: no held card lists it. */
    readonly state: 'linked' | 'unlinked-claim' | 'unknown';
    readonly hosts: readonly TeamHost[];
    /** One sentence for the sender: what to do next. Never a command that sends anything. */
    readonly next: string;
}
export declare const LOCATE_HOSTS_MAX = 5;
/**
 * Canonicalize an HTTP(S) peer URL for linked-set matching, deduplication, and safe display:
 * normalizes scheme/host/default port, strips userinfo, query, fragment, trailing slashes, and control characters,
 * while preserving distinct non-root mounted card paths. Falls back to `clean(bare(url))` for non-HTTP(S) inputs.
 */
export declare function canonicalPeerUrl(url: string): string;
/**
 * @param team the team the sender addressed (plain, or owner-qualified with `@<fp8>`)
 * @param linked the operator-linked peer URLs (seeded peers and delegate records)
 * @param cards every card this host holds, linked or learned by referral
 */
export declare function locateTeam(team: string, linked: readonly string[], cards: ReadonlyArray<{
    readonly url: string;
    readonly card: A2aPeerCard | undefined;
}>): TeamLocation;
