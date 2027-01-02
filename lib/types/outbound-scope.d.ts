/** One sender scope gate shared by model routing and home-host CLI forwarding. */
export interface OutboundScopeRecords {
    readonly zone: string;
    id8(id: string): string;
    canvasNames(): readonly string[];
    canvasMembers(name: string): readonly string[];
    canvasTeam(name: string): string;
    memberHandle?(ref: string): string;
    peerOrgs(): Iterable<readonly {
        team?: unknown;
        members?: unknown;
        superagentTeam?: unknown;
    }[]>;
    warmPeers(): Promise<unknown>;
}
/**
 * Owner ruling 2026-11-12 (superagent outbound O4): the sender scope of a forwarded send. A superagent team's own A2A
 * identity sits in no canvas team, so it declares no scope of its own; an approved outbound card being sent to `team`
 * is its scope for that send. Every other sender, and that identity at any other time, goes through {@link outboundScope}.
 */
export declare function forwardScope(cardAuthorized: (handle: string, team: string) => boolean, scope: () => Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}>, handle: string, team: string): Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}>;
export declare function outboundScope(r: OutboundScopeRecords, id: string, handle: string, team: string): Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}>;
