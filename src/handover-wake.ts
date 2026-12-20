/**
 * #1408: wake a joined session that a superagent team handover found cold.
 *
 * A team hands work to its seats through the host relay (an assignment or an
 * input to a member, a candidate card to the router, a remote team's work to a
 * member this host serves). The relay only reaches a session whose node is
 * mounted, so a seat that is joined but not loaded refused every handover, and
 * the team retried until something else loaded it. Boot prewarm and the
 * reconciler used to be that something; with `wakeJoinedOnBoot` and
 * `wakeReconcile` off (the #990 out-of-memory stop-gap) nothing did, and the
 * health check could only ask a person to open the session.
 *
 * With `superagentWakeColdMembers` on, a refused handover starts the seat's
 * wake — the same single-flight materialization a route to a cold team pays —
 * and once the seat is loaded the team retries at once. The handover itself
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
export type HandoverWake =
  | 'off' | 'not-joined' | 'archived' | 'live' | 'waking' | 'cooldown' | 'no-face' | 'started'

/** What the handover wake needs from the host. */
export interface HandoverWakeDeps {
  /** Whether a handover wakes this seat: the host opted in (`superagentWakeColdMembers`), or the host itself unloaded the seat for being idle (#1488). */
  readonly enabled: (id: string) => boolean
  /** Whether the session holds a join intent (a seat joined to the network). */
  readonly joined: (id: string) => boolean
  /** Whether the workspace archive holds the session (archive is closure: it never wakes). */
  readonly archived: (id: string) => boolean
  /** Whether the session's Agent is already live (nothing to wake). */
  readonly live: (id: string) => boolean
  /** Start, or join, the session's materialization; undefined when the host composes no wake face. */
  readonly materialize: (id: string) => Promise<unknown> | undefined
  /** The seat is loaded: retry the handovers that waited for it. */
  readonly woken: (id: string) => void
  /** Say why a wake did not succeed. */
  readonly warn: (message: string) => void
  /** Clock seam for tests. */
  readonly now?: () => number
  /** Quiet period after a failed wake before a handover may start another; default 10 minutes. */
  readonly retryAfterMs?: number
}

/** Quiet period after a failed handover wake. */
export const HANDOVER_WAKE_RETRY_MS = 10 * 60_000
/** #990: upper bound on failed-wake cooldown entries after expired ones are swept. */
export const HANDOVER_WAKE_QUIET_CAP = 1024

/** #1502: why a seat's last handover wake failed, and when. */
export interface HandoverWakeRefusal {
  /** The wake guard's reason (`memory-budget`, `heap-expansion`, ...), or `wake-failed` for any other failure. */
  readonly reason: string
  /** When the wake failed, on the wake's clock. */
  readonly at: number
}

/** The handover wake, and what it remembers of the seats whose wake failed (#1502). */
export type HandoverWakeFn = ((id: string) => HandoverWake) & {
  /**
   * Why the seat's last handover wake failed, until the seat wakes, is found live, unjoined or archived, or two quiet
   * periods pass with no wake failing for it again: a team that keeps retrying keeps it said across the quiet period.
   */
  readonly refused: (id: string) => HandoverWakeRefusal | undefined
}

/**
 * Build the handover wake.
 * @param d - what it needs from the host.
 * @returns the function a refused handover calls with the seat's session id (it never throws), with `refused`.
 */
export function createHandoverWake(d: HandoverWakeDeps): HandoverWakeFn {
  const now = d.now ?? Date.now
  const retryAfterMs = d.retryAfterMs ?? HANDOVER_WAKE_RETRY_MS
  const waking = new Set<string>()
  const quietUntil = new Map<string, number>()
  const refusals = new Map<string, HandoverWakeRefusal>()
  const recordQuiet = (id: string, at: number, reason: string): void => {
    for (const [key, expires] of quietUntil) {
      if (expires <= at) quietUntil.delete(key)
    }
    quietUntil.delete(id)
    quietUntil.set(id, at + retryAfterMs)
    while (quietUntil.size > HANDOVER_WAKE_QUIET_CAP) {
      quietUntil.delete(quietUntil.keys().next().value!)
    }
    for (const [key, refusal] of refusals) {
      if (refusal.at + 2 * retryAfterMs <= at) refusals.delete(key)
    }
    refusals.delete(id)
    refusals.set(id, { reason, at })
    while (refusals.size > HANDOVER_WAKE_QUIET_CAP) {
      refusals.delete(refusals.keys().next().value!)
    }
  }
  const forget = (id: string): void => { quietUntil.delete(id); refusals.delete(id) }
  const wake = (id: string): HandoverWake => {
    try {
      if (!d.enabled(id)) return 'off'
      if (!d.joined(id)) { forget(id); return 'not-joined' }
      if (d.archived(id)) { forget(id); return 'archived' }
      if (d.live(id)) { forget(id); return 'live' }
      if (waking.has(id)) return 'waking'
      const until = quietUntil.get(id)
      if (until !== undefined) {
        if (until > now()) return 'cooldown'
        quietUntil.delete(id)
      }
      const flight = d.materialize(id)
      if (flight === undefined) return 'no-face'
      waking.add(id)
      flight.then(() => {
        waking.delete(id)
        forget(id)
        try { d.woken(id) } catch (error) { d.warn(`a2a: seat ${id} woke for a team handover, but the retry did not start: ${String(error)}`) }
      }, (error: unknown) => {
        waking.delete(id)
        // A refusal by the wake guard carries its reason (WakeBlockedError); any other failure is said as `wake-failed`.
        const reason = (error as { readonly reason?: unknown } | null | undefined)?.reason
        recordQuiet(id, now(), typeof reason === 'string' && reason !== '' ? reason : 'wake-failed')
        d.warn(`a2a: seat ${id} could not be woken for a team handover (next try in ${String(Math.round(retryAfterMs / 60_000))} min): ${error instanceof Error ? error.message : String(error)}`)
      })
      return 'started'
    } catch (error) {
      d.warn(`a2a: handover wake for ${id} failed before it started: ${String(error)}`)
      return 'no-face'
    }
  }
  return Object.assign(wake, {
    refused: (id: string): HandoverWakeRefusal | undefined => {
      const refusal = refusals.get(id)
      return refusal !== undefined && now() < refusal.at + 2 * retryAfterMs ? refusal : undefined
    },
  })
}
