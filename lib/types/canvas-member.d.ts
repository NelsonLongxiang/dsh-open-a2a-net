export interface QualifiedMember {
    handle: string;
    fingerprint: string;
}
/** CLI handles keep their existing home/deposit rules and are never parsed as session members. */
export declare function splitQualifiedMember(ref: string): QualifiedMember | undefined;
/**
 * docs/design/superagent-root-team.md R7: a root team's child is another team, named by its canvas address and the
 * fingerprint of the key of the host that owns it: `<zone>/canvas/<name>@<fp8>`.
 */
export interface TeamRef {
    zone: string;
    name: string;
    team: string;
    fingerprint: string;
}
export declare function splitTeamRef(ref: string): TeamRef | undefined;
/** Whether `key` is a well-formed ed25519 key whose fingerprint the ref names. */
export declare function validKeyFor(fingerprint: string, key: string): boolean;
export declare function validTeamOwner(ref: string, key: string): boolean;
export declare function validMemberOwner(ref: string, key: string): boolean;
export declare function qualifiedSessionMember(handle: string, key: string): string | undefined;
export type MemberProvenance = 'local-id' | 'confirmed-local' | 'confirmed-remote' | 'unknown' | 'cli' | 'conflict';
export declare function memberProvenance(ref: string, ownerKey: string | undefined, ownKey: string): MemberProvenance;
/**
 * Whether a caller declares a capability on its verified card (superagent-market-progress-roster P1/P3): the caller is a
 * canvas remote member whose full key this host pinned (exactly one key across the canvases), and a cached verified card
 * with that key carries `capabilities[name] === true`. A CLI identity, an unpinned caller or a card not fetched yet
 * declares nothing.
 */
export declare function pinnedCallerDeclares(caller: string, name: string, members: readonly string[], ownerKeyOf: (ref: string) => string | undefined, cards: Iterable<{
    publicKey?: unknown;
    capabilities?: unknown;
} | undefined>): boolean;
