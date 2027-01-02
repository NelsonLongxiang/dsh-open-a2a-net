/**
 * superagent: the team page search over one team's records (moved out of host/index.ts for the #570 line ratchet).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/search
 */
import { ticketStage } from "../upstream/dsh-superagent/src/core/index.js";
import { clip } from "./cards.js";
/**
 * The team page's 搜索 (upstream's search): a person looks for a request, a thread, a ticket, or a decision card by
 * words, an id, a link or a #number. This team's records only (the page names the team it is showing).
 * @param query - what the person typed, already trimmed.
 * @param decisions - optional decision book so team search also finds decision cards and supersede lineage (#1125).
 * @returns the matching items, newest activity first, at most 30.
 */
export function searchTeam(store, query, decisions) {
    const q = query.trim();
    if (q === '')
        return { ok: true, results: [] };
    if (q.length > 200)
        return { ok: false, code: 'query', error: 'the search text is at most 200 characters' };
    const needle = q.toLowerCase();
    // #tail: a ticket id's short tail (the ids are hex), as a person reads them off a card; either case.
    const hash = /^#([0-9a-fA-F]{1,8})$/.exec(q)?.[1]?.toLowerCase();
    const has = (...texts) => texts.some(text => text !== undefined && text.toLowerCase().includes(needle));
    const results = [];
    const push = (kind, id, title, at, extra) => {
        if (results.length >= 30 || results.some(row => row.kind === kind && row.id === id))
            return;
        results.push({ kind, id, title, ...(at !== undefined ? { at } : {}), ...extra });
    };
    const matchedTickets = store.tickets.where((ticket) => {
        const thread = ticket.channels[0]?.thread;
        const numbered = hash !== undefined && ticket.id.endsWith(hash);
        return numbered || has(ticket.id, ticket.title, ticket.mandate?.scope, ticket.attention?.question, thread);
    }, 30);
    for (const ticket of matchedTickets) {
        const thread = ticket.channels[0]?.thread;
        push('ticket', ticket.id, ticket.title, ticket.updatedAt, { stage: ticket.ended !== undefined ? 'ended' : ticketStage(ticket).stage, thread });
    }
    if (decisions !== undefined && results.length < 30) {
        const cards = decisions.list();
        for (let i = cards.length - 1; i >= 0 && results.length < 30; i -= 1) {
            const card = cards[i];
            const numbered = hash !== undefined && card.id.toLowerCase().endsWith(hash);
            if (!numbered && !has(card.id, card.supersedes, card.supersededBy?.cardId, card.supersededBy?.reason, card.question, card.reason, card.decided?.text, card.withdrawn?.reason, card.relatedTicketId, card.ticketId))
                continue;
            const state = card.supersededBy !== undefined ? 'superseded'
                : card.withdrawn !== undefined ? 'withdrawn'
                    : card.decided !== undefined ? 'decided'
                        : 'open';
            const at = card.supersededBy?.at ?? card.withdrawn?.at ?? card.decided?.at ?? card.at;
            const ticket = card.relatedTicketId ?? card.ticketId;
            push('card', card.id, clip(card.question, 120), at, {
                state,
                source: card.source,
                ...(card.supersededBy !== undefined ? { supersededBy: card.supersededBy.cardId } : {}),
                ...(card.supersedes !== undefined ? { supersedes: card.supersedes } : {}),
                ...(card.decided !== undefined ? { decided: card.decided.text.split('\n')[0] } : {}),
                ...(ticket !== undefined ? { ticket } : {}),
            });
        }
    }
    const ticketIdForThread = (threadId) => store.tickets.findNewestId(t => t.channels.some(c => c.thread === threadId));
    const threads = results.length < 30 ? store.threads.list() : [];
    if (results.length < 30) {
        for (const thread of threads) {
            if (results.length >= 30)
                break;
            const texts = [...new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? []), ...store.decisions.byThread(thread.key).flatMap(d => d.triggerIds)])]
                .map(id => store.triggers.get(id)).filter((t) => t !== undefined);
            const hit = texts.find(t => has(t.id, t.text));
            if (hit === undefined && !has(thread.key, thread.ref.id))
                continue;
            const text = hit?.text ?? store.triggers.get(thread.pending[0] ?? '')?.text ?? '';
            push('request', thread.ref.id, clip(text, 120), thread.lastAt ?? thread.createdAt, { key: thread.key, ticket: ticketIdForThread(thread.ref.id) });
        }
    }
    // A trigger id the person pasted: name the thread it belongs to (the trigger list itself is not enumerable).
    const byTrigger = /^wb-[0-9a-f-]{36}$/.test(q) || /^\d+$/.test(q) ? q : undefined;
    if (byTrigger !== undefined && results.length < 30) {
        for (const thread of threads) {
            if (results.length >= 30)
                break;
            const ids = [...new Set([...thread.pending, ...(thread.evaluating?.triggerIds ?? []), ...store.decisions.byThread(thread.key).flatMap(d => d.triggerIds)])];
            if (ids.includes(byTrigger) && !results.some(row => row.id === thread.ref.id)) {
                const text = store.triggers.get(byTrigger)?.text ?? '';
                push('request', thread.ref.id, clip(text, 120), thread.lastAt ?? thread.createdAt, { key: thread.key, ticket: ticketIdForThread(thread.ref.id) });
            }
        }
    }
    results.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
    return { ok: true, results: results.slice(0, 30) };
}
