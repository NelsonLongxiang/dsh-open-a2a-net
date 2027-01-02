/**
 * T5-B: the two reads between this plugin and dsh-prompt-templates' wrap-up self-check, kept apart from the wiring so
 * they can be tested on their own (#765 review M6, M7).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/self-check-read
 */
/** One session's self-check log from the prompt-templates service; undefined when the service is absent or its check is off. */
export function readSelfChecks(svc, sessionId) {
    const s = svc;
    if (typeof s?.selfChecks !== 'function' || typeof s.selfCheckEnabled !== 'function' || s.selfCheckEnabled() !== true)
        return undefined;
    return s.selfChecks(sessionId);
}
/**
 * Read through the plugin's own in-host service, so no route and no credential is involved. Metadata only: lesson counts,
 * the cards the seat has switched on, and which card went in when. A part the plugin lacks or fails on is left out.
 */
export function readSeatNotes(svc, sessionId) {
    const s = svc;
    const part = (read) => { try {
        return read();
    }
    catch {
        return undefined;
    } };
    const lessons = part(() => {
        const counts = typeof s?.lessonSummary === 'function' ? s.lessonSummary(sessionId, { limit: 1 }).counts : undefined;
        return typeof counts?.right === 'number' && typeof counts.wrong === 'number' ? { right: counts.right, wrong: counts.wrong } : undefined;
    });
    const templates = part(() => typeof s?.templates === 'function' ? s.templates(sessionId).filter(card => card.inject_enabled === true).map(card => ({ id: card.id, name: card.name })) : undefined);
    const interventions = part(() => typeof s?.interventions === 'function'
        // The service lists newest or oldest first by its own rule: order by time here.
        ? [...s.interventions({ sessionId, limit: 100 })].sort((a, b) => a.at.localeCompare(b.at)).map(row => ({ at: row.at, source: row.source, template: row.template_name }))
        : undefined);
    return { ...(lessons !== undefined ? { lessons } : {}), ...(templates !== undefined ? { templates } : {}), ...(interventions !== undefined ? { interventions } : {}) };
}
/**
 * Whether any team on this host holds an open ticket for the session (undefined when the host runs no superagent team).
 * Any plugin on the same host can ask, about any session, across this host's teams; the answer is a yes or no, never the
 * ticket.
 */
export function holdsOpenTicket(teams, sessionId) {
    return teams === undefined ? undefined : teams.some(team => team.executor.bindingOf(String(sessionId)) !== undefined);
}
