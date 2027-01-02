import type { A2aPeerCard } from './types.ts';
/** One local session the peer canvas holds. */
export interface ScopeHintLocal {
    /** Local session id. */
    readonly id: string;
    /** Its `<zone>/<id8>` handle. */
    readonly handle: string;
    /** Whether the session is on the network (joined). */
    readonly joined: boolean;
    /** This host's canvas teams the session is a member of (the places the remote session can be added). */
    readonly canvases: readonly string[];
}
/** A peer session that shares a peer canvas with local sessions but is declared nowhere on this host. */
export interface ScopeHint {
    /** The peer URL whose card publishes both the canvas and the session. */
    readonly peer: string;
    /** The peer's canvas team (`<zone>/canvas/<name>`). */
    readonly peerCanvas: string;
    /** The remote session team (`<zone>/<id8>`). */
    readonly remote: string;
    /** The key-pinned reference to add (`<zone>/<id8>@<fp8>`), when the card's key yields one. */
    readonly memberRef?: string;
    /** The remote session's published name. */
    readonly name: string;
    /** The local sessions that peer canvas holds. */
    readonly local: readonly ScopeHintLocal[];
}
export interface ScopeHintInput {
    /** Tracked peers with their cached verified cards (unreachable ones are left out by the caller). */
    readonly cards: ReadonlyArray<{
        readonly url: string;
        readonly card: A2aPeerCard;
    }>;
    /** Local-first handle resolution: a canvas ref to a local session id (joined or live), or undefined. */
    readonly resolveLocal: (ref: string) => string | undefined;
    readonly joined: (id: string) => boolean;
    readonly handleOf: (id: string) => string;
    readonly canvasesOf: (id: string) => readonly string[];
    /** Whether any canvas on this host already holds this reference (raw slots: a suspended one is still declared). */
    readonly declared: (ref: string) => boolean;
}
/** Bounded: a board shows a handful of suggestions, never a fleet census. */
export declare const SCOPE_HINT_CAP = 64;
export declare function scopeHints(input: ScopeHintInput): ScopeHint[];
