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
/** Quiet period after a failed handover wake. */
export const HANDOVER_WAKE_RETRY_MS = 10 * 60_000;
/** #990: upper bound on failed-wake cooldown entries after expired ones are swept. */
export const HANDOVER_WAKE_QUIET_CAP = 1024;
/**
 * Build the handover wake.
 * @param d - what it needs from the host.
 * @returns the function a refused handover calls with the seat's session id (it never throws), with `refused`.
 */
export function createHandoverWake(d) {
    const now = d.now ?? Date.now;
    const retryAfterMs = d.retryAfterMs ?? HANDOVER_WAKE_RETRY_MS;
    const waking = new Set();
    const quietUntil = new Map();
    const refusals = new Map();
    const recordQuiet = (id, at, reason) => {
        for (const [key, expires] of quietUntil) {
            if (expires <= at)
                quietUntil.delete(key);
        }
        quietUntil.delete(id);
        quietUntil.set(id, at + retryAfterMs);
        while (quietUntil.size > HANDOVER_WAKE_QUIET_CAP) {
            quietUntil.delete(quietUntil.keys().next().value);
        }
        for (const [key, refusal] of refusals) {
            if (refusal.at + 2 * retryAfterMs <= at)
                refusals.delete(key);
        }
        refusals.delete(id);
        refusals.set(id, { reason, at });
        while (refusals.size > HANDOVER_WAKE_QUIET_CAP) {
            refusals.delete(refusals.keys().next().value);
        }
    };
    const forget = (id) => { quietUntil.delete(id); refusals.delete(id); };
    const wake = (id) => {
        try {
            if (!d.joined(id)) {
                forget(id);
                return 'not-joined';
            }
            if (d.archived(id)) {
                forget(id);
                return 'archived';
            }
            if (d.live(id)) {
                forget(id);
                return 'live';
            }
            if (waking.has(id))
                return 'waking';
            const until = quietUntil.get(id);
            if (until !== undefined) {
                if (until > now())
                    return 'cooldown';
                quietUntil.delete(id);
            }
            const flight = d.materialize(id);
            if (flight === undefined)
                return 'no-face';
            waking.add(id);
            flight.then(() => {
                // Loaded, and yet not running here: retried at once, the team would only have it woken again, without end.
                if (!d.live(id))
                    throw new Error('the host loaded it, but it is not running');
                waking.delete(id);
                forget(id);
                try {
                    d.woken(id);
                }
                catch (error) {
                    d.warn(`a2a: seat ${id} woke for a team handover, but the retry did not start: ${String(error)}`);
                }
            }).catch((error) => {
                waking.delete(id);
                // A refusal by the wake guard carries its reason (WakeBlockedError); any other failure is said as `wake-failed`.
                const reason = error?.reason;
                recordQuiet(id, now(), typeof reason === 'string' && reason !== '' ? reason : 'wake-failed');
                d.warn(`a2a: seat ${id} could not be woken for a team handover (next try in ${String(Math.round(retryAfterMs / 60_000))} min): ${error instanceof Error ? error.message : String(error)}`);
            });
            return 'started';
        }
        catch (error) {
            d.warn(`a2a: handover wake for ${id} failed before it started: ${String(error)}`);
            return 'no-face';
        }
    };
    return Object.assign(wake, {
        refused: (id) => {
            const refusal = refusals.get(id);
            return refusal !== undefined && now() < refusal.at + 2 * retryAfterMs ? refusal : undefined;
        },
    });
}
