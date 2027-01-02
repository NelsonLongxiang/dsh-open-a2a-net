/**
 * #1408: wake a joined session that a superagent team handover found cold.
 *
 * A team hands work to its seats through the host relay (an assignment or an
 * input to a member, a candidate card to the router, a remote team's work to a
 * member this host serves). The relay only reaches a session whose node is
 * mounted, so a seat that is joined but not loaded refuses the handover.
 *
 * A refused handover starts the seat's wake — the same single-flight
 * materialization a route to a cold team pays — and once the seat is loaded
 * the team retries at once. The handover itself
 * still reports refused (the relay is synchronous; the team's own retry
 * delivers), so callers keep their exact contract. A wake that fails waits out
 * a quiet period before a handover may start another: a wake is a full log
 * replay, and the team retries every 30 seconds.
 *
 * A failed wake is remembered with its reason (#1502): a member the host
 * unloaded for being idle still counts as loaded for its team, so the team's
 * health says the wake failed for as long as its work keeps asking for it.
 * @module @nelsonlongxiang/dsh-open-a2a-net/handover-wake
 */
/** What one refused handover did about the cold seat. */
export type HandoverWake = 'not-joined' | 'archived' | 'live' | 'waking' | 'cooldown' | 'no-face' | 'started';
/** What the handover wake needs from the host. */
export interface HandoverWakeDeps {
    /** Whether the session holds a join intent (a seat joined to the network). */
    readonly joined: (id: string) => boolean;
    /** Whether the workspace archive holds the session (archive is closure: it never wakes). */
    readonly archived: (id: string) => boolean;
    /** Whether the session's Agent is already live (nothing to wake). */
    readonly live: (id: string) => boolean;
    /** Start, or join, the session's materialization; undefined when the host composes no wake face. */
    readonly materialize: (id: string) => Promise<unknown> | undefined;
    /** The seat is loaded. */
    readonly woken: (id: string) => void;
    /** Say why a wake did not succeed. */
    readonly warn: (message: string) => void;
    /** Clock seam for tests. */
    readonly now?: () => number;
    /** Quiet period after a failed wake before a handover may start another; default 10 minutes. */
    readonly retryAfterMs?: number;
}
/** Quiet period after a failed handover wake. */
export declare const HANDOVER_WAKE_RETRY_MS: number;
/** #990: upper bound on failed-wake cooldown entries after expired ones are swept. */
export declare const HANDOVER_WAKE_QUIET_CAP = 1024;
/** #1502: why a seat's last handover wake failed, and when. */
export interface HandoverWakeRefusal {
    /** The wake guard's reason (`memory-budget`, `heap-expansion`, ...), or `wake-failed` for any other failure. */
    readonly reason: string;
    /** When the wake failed, on the wake's clock. */
    readonly at: number;
}
/** The handover wake, and what it remembers of the seats whose wake failed (#1502). */
export type HandoverWakeFn = ((id: string) => HandoverWake) & {
    /**
     * Why the seat's last handover wake failed, until the seat wakes, is found live, unjoined or archived, or two quiet
     * periods pass with no wake failing for it again: a team that keeps retrying keeps it said across the quiet period.
     */
    readonly refused: (id: string) => HandoverWakeRefusal | undefined;
};
/**
 * Build the handover wake.
 * @param d - what it needs from the host.
 * @returns the function a refused handover calls with the seat's session id (it never throws), with `refused`.
 */
export declare function createHandoverWake(d: HandoverWakeDeps): HandoverWakeFn;
