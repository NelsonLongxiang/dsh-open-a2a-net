import type { A2aPeerCard } from './types.ts';
export interface CanvasOwner {
    team: string;
    /** Owner-qualified canvas id (`<zone>/canvas/<name>@<fp8>`) when the owner's public key is known (#282 S2). */
    id?: string;
    name: string;
    owner: string;
    memberCount: number;
    local: boolean;
    members: readonly string[];
    scopeMembers?: readonly string[];
}
export declare function canvasOwners(local: readonly {
    name: string;
    team: string;
    members: readonly string[];
}[], ownUrl: string, peers: readonly {
    url: string;
    card: A2aPeerCard;
}[], ownPublicKey?: string): CanvasOwner[];
export declare function canvasMemberships(owners: readonly CanvasOwner[], handle: string, localId?: string, resolveLocal?: (ref: string) => string | undefined): Omit<CanvasOwner, 'members' | 'scopeMembers'>[];
export declare function canvasFailure(team: string, owners: readonly CanvasOwner[], reason: string): string;
