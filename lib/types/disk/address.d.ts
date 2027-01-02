/** Host-assigned identities are opaque. Only a validated path below a piece can name files. */
export interface Piece {
    member: string;
    piece: string;
}
export interface Address extends Piece {
    path: string;
    version?: string;
}
export type Refusal = 'not-found' | 'invalid' | 'conflict' | 'dirty' | 'blocked' | 'unavailable' | 'unresolved' | 'busy';
export declare class DiskError extends Error {
    readonly code: Refusal;
    readonly paths: string[];
    readonly last?: string;
    readonly attempt?: string;
    constructor(code: Refusal, fields?: {
        paths?: string[];
        last?: string;
        attempt?: string;
    });
}
export declare function missing(): never;
export declare function invalid(): never;
export declare function keys(input: object, allowed: string[]): void;
export declare function isCommit(id: unknown): id is string;
export declare function pieceName(name: string): string;
export declare function leaf(s: string): string;
export declare function address(team: string, self: string, at: string): Address;
export declare function uri(team: string, ref: Piece, version: string, path?: string): string;
