/**
 * T5-B: the two reads between this plugin and dsh-prompt-templates' wrap-up self-check, kept apart from the wiring so
 * they can be tested on their own (#765 review M6, M7).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/self-check-read
 */

export type SelfCheckRead = ReadonlyArray<{ kind: string; conclusion: string | null; deadline: string | null; at: string }>

/** One session's self-check log from the prompt-templates service; undefined when the service is absent or its check is off. */
export function readSelfChecks(svc: unknown, sessionId: string): SelfCheckRead | undefined {
  const s = svc as { selfChecks?: (id: string) => unknown; selfCheckEnabled?: () => boolean } | undefined
  if (typeof s?.selfChecks !== 'function' || typeof s.selfCheckEnabled !== 'function' || s.selfCheckEnabled() !== true) return undefined
  return s.selfChecks(sessionId) as SelfCheckRead
}

/** What the prompt-templates service says of one seat for the observer's summary (#931 R1e); each part absent when unread. */
export interface SeatNotes {
  readonly lessons?: { readonly right: number; readonly wrong: number }
  readonly templates?: ReadonlyArray<{ readonly id: string; readonly name: string }>
  readonly interventions?: ReadonlyArray<{ readonly at: string; readonly source: string; readonly template: string }>
}

/**
 * Read through the plugin's own in-host service, so no route and no credential is involved. Metadata only: lesson counts,
 * the cards the seat has switched on, and which card went in when. A part the plugin lacks or fails on is left out.
 */
export function readSeatNotes(svc: unknown, sessionId: string): SeatNotes {
  const s = svc as {
    lessonSummary?: (id: string, options?: { limit: number }) => { counts?: { right?: unknown; wrong?: unknown } }
    templates?: (id: string) => ReadonlyArray<{ id: string; name: string; inject_enabled?: boolean }>
    interventions?: (filter: { sessionId: string; limit: number }) => ReadonlyArray<{ at: string; source: string; template_name: string }>
  } | undefined
  const part = <T>(read: () => T | undefined): T | undefined => { try { return read() } catch { return undefined } }
  const lessons = part(() => {
    const counts = typeof s?.lessonSummary === 'function' ? s.lessonSummary(sessionId, { limit: 1 }).counts : undefined
    return typeof counts?.right === 'number' && typeof counts.wrong === 'number' ? { right: counts.right, wrong: counts.wrong } : undefined
  })
  const templates = part(() => typeof s?.templates === 'function' ? s.templates(sessionId).filter(card => card.inject_enabled === true).map(card => ({ id: card.id, name: card.name })) : undefined)
  const interventions = part(() => typeof s?.interventions === 'function'
    // The service lists newest or oldest first by its own rule: order by time here.
    ? [...s.interventions({ sessionId, limit: 100 })].sort((a, b) => a.at.localeCompare(b.at)).map(row => ({ at: row.at, source: row.source, template: row.template_name }))
    : undefined)
  return { ...(lessons !== undefined ? { lessons } : {}), ...(templates !== undefined ? { templates } : {}), ...(interventions !== undefined ? { interventions } : {}) }
}

/**
 * Whether any team on this host holds an open ticket for the session (undefined when the host runs no superagent team).
 * Any plugin on the same host can ask, about any session, across this host's teams; the answer is a yes or no, never the
 * ticket.
 */
export function holdsOpenTicket(teams: ReadonlyArray<{ executor: { bindingOf: (member: string) => unknown } }> | undefined, sessionId: string): boolean | undefined {
  return teams === undefined ? undefined : teams.some(team => team.executor.bindingOf(String(sessionId)) !== undefined)
}
