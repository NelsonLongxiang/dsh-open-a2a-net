export function readWaitedAtStop(value) {
    const { at, ran, words } = (value ?? {});
    return typeof at === 'number' && typeof ran === 'boolean' && typeof words === 'object' && words !== null && Object.values(words).every(noted => typeof noted === 'number') ? { at, ran, words: words } : undefined;
}
const kindOf = (message) => message.source?.kind;
/** Each splice and boundary of a log in turn. `claimed` has what was taken for a step that has not begun: it is the session's own only once it has. */
function replay(events, on) {
    const queues = { 'next-step': [], 'next-turn': [] };
    let claimed = [];
    for (let i = 0; i < events.length; i += 1) {
        const row = events.at(i), time = typeof row?.time === 'number' ? row.time : 0;
        if (row?.type === 'agent/inbox/spliced') {
            const { target, start, removedCount, inserted, outcome } = row.data ?? {};
            if (target !== 'next-step' && target !== 'next-turn')
                continue;
            const comes = Array.isArray(inserted) ? inserted : [], goes = queues[target].splice(Number(start ?? 0), Number(removedCount ?? 0), ...comes);
            if (outcome === 'canceled')
                on.removed?.(goes, target, time);
            else
                claimed.push(...goes.map(message => [message, target]));
            if (comes.length > 0) {
                claimed = claimed.filter(([{ id }]) => !comes.some(one => one.id === id));
                on.came?.(comes, time);
            }
        }
        else if (row?.type === 'step/start' || (row?.type === 'session/end-seed' && row.data?.inherited === true))
            claimed = [];
        else if (row?.type === 'turn/end') {
            for (const [message, target] of claimed)
                on.unbegun?.([message], target);
            claimed = [];
        }
    }
    return { queues, claimed: claimed.map(([message]) => message) };
}
/**
 * What to keep of a session when the host is told to stop: everything that waits for it, and what it has just taken. What an earlier stop noted and
 * nobody has put back yet stays noted.
 * @param ofRun - whether a message is what a ticket says to its member: a team gives the ticket out anew after a restart.
 */
export function noteAtStop(session, earlier, at, ofRun) {
    const words = [...session.queued, ...(session.ran ? takenNotBegun(session.events) : [])].flatMap(({ id }) => ofRun(id) ? [] : [[String(id), at]]);
    return words.length === 0 ? undefined : { at, ran: session.ran, words: { ...earlier?.words, ...Object.fromEntries(words) } };
}
/** What a session at work has taken for a step that has not begun. The log is read from its end: only when there is such a step is all of it gone through. */
export function takenNotBegun(events) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const row = events.at(i);
        if (row?.type === 'step/start' || row?.type === 'turn/start' || row?.type === 'turn/end')
            return [];
        if (row?.type === 'agent/inbox/spliced' && Number(row.data?.removedCount ?? 0) > 0 && row.data?.outcome !== 'canceled')
            return replay(events, {}).claimed;
    }
    return [];
}
/**
 * @param events - the log of a session.
 * @param noted - the numbers of what waited when its host was told to stop, and when that was.
 * @returns those of them that the host gave up and that have not been put back since, in the order in which the session would have heard them, without
 *   what a goal says to itself; and whether one of them begins a turn: what the host itself lays beside the next step does not.
 */
export function givenUpAtStop(events, noted) {
    const lost = new Map(), settled = new Set();
    const lose = (messages, order, target) => { for (const message of messages)
        if (Object.hasOwn(noted, message.id) && !settled.has(message.id) && kindOf(message) !== 'goal')
            lost.set(message.id, [order, message, target]); };
    replay(events, {
        removed: (messages, target, time) => { lose(messages.filter(({ id }) => time >= (noted[id] ?? Infinity)), target === 'next-step' ? 1 : 2, target); },
        // What waits again is not lost any more; when that was since the stop, it was put back, whatever became of it then.
        came: (messages, time) => { for (const { id } of messages) {
            lost.delete(id);
            if (time >= (noted[id] ?? Infinity))
                settled.add(id);
        } },
        unbegun: (messages, target) => { lose(messages, 0, target); },
    });
    const given = [...lost.values()].sort(([a], [b]) => a - b);
    return { words: given.map(([, message]) => message), begins: given.some(([, message, target]) => target === 'next-turn' || ['user', 'a2a-owner-proxy', 'a2a-relay'].includes(String(kindOf(message)))) };
}
