export interface TicketFileSource {
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly name: string;
    readonly size: number;
    readonly project: string;
}
export declare class TicketFileSourceError extends Error {
    readonly code: string;
    constructor(code: string);
}
/** #1420 A: a ticket's own directory in the member's workspace, a2a-tickets/<yyyy-mm>/<ticket id> (executor.ts TICKET_DIR_FOLDER). */
export declare const TICKET_DIR_FOLDER = "a2a-tickets";
/** Resolve a Host-known cwd spelling against the immutable assignment root, without following source-file links. */
export declare function resolveTicketFilePaths(workspace: string, cwd: string, paths: readonly string[]): string[];
/** All paths are checked and read before the caller creates any grant. No scans or ambient system homes. */
export declare function readTicketFileSources(workspace: string, ticketId: string, paths: readonly string[], repo?: string): TicketFileSource[];
