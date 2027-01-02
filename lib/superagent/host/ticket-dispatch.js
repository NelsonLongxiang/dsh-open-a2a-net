import { resolveCanonicalAction } from "./tool-manifest.js";
export const TICKET_PILOT_ACTIONS = ['read', 'report', 'ack', 'handback', 'request', 'note'];
const str = { type: 'string' };
/** L2/L3 help per action: params mirror the legacy tools' parameters; no business text is copied into help. */
export const TICKET_ACTION_HELP = Object.freeze({
    read: Object.freeze({
        summary: 'Read where your work stands: your tickets, one ticket, a card, or (observer) the team view.',
        requiredParams: ['kind'],
        paramsSchema: { type: 'object', required: ['kind'], properties: { kind: str, ticket_id: str, card_id: str, task_id: str, session_id: str, since: str, source: str, limit: { type: 'number' }, view: str, turns: { type: 'number' } } },
        sideEffects: 'none',
        roleNotes: { member: 'kind mine | ticket | card | outbound_result.', observer: 'Also kind team | decisions | context (session_id, view turns|errors, turns 1..20) | health | balance | scorecard | library | templates | interventions.' },
        example: { kind: 'mine' },
    }),
    report: Object.freeze({
        summary: 'Report on the ticket you hold: progress, waiting, ready, blocked, failed or dropped.',
        requiredParams: ['ticket_id', 'state', 'summary'],
        paramsSchema: { type: 'object', required: ['ticket_id', 'state', 'summary'], properties: {
                ticket_id: str, state: str, summary: str, confirm: { type: 'boolean' },
                deliverable: { type: 'object', required: ['result', 'to'], properties: { result: str, to: str }, additionalProperties: false },
                peer_channel: { type: 'object', additionalProperties: true },
                question: str, options: { type: 'array', items: str }, recommended: str, level: str,
                inputs: { type: 'object', additionalProperties: true },
                pull_request: str, run_id: str,
                delivery_evidence: { type: 'object', required: ['head', 'base', 'tree', 'verdict'], properties: { head: str, base: str, tree: str, verdict: str }, additionalProperties: false },
                answers: str, files: { type: 'array', items: str }, file_to: str, delivery_key: str, ygl: { type: 'array', items: str },
            } },
        preconditions: ['You hold the ticket.'],
        sideEffects: 'Records the report on the ticket; ready may hand it to a person.',
        example: { ticket_id: '<id>', state: 'progress', summary: '...' },
    }),
    ack: Object.freeze({
        summary: 'Acknowledge a person\'s message on your ticket before acting on it.',
        requiredParams: ['trigger_id', 'text'],
        paramsSchema: { type: 'object', required: ['trigger_id', 'text'], properties: { trigger_id: str, text: str } },
        preconditions: ['The trigger reached a ticket you hold.'],
        sideEffects: 'Posts or records the acknowledgement; the message becomes yours.',
    }),
    handback: Object.freeze({
        summary: 'Hand back a message that asks for work beyond your ticket, so the router assesses it.',
        requiredParams: ['trigger_id', 'reason'],
        paramsSchema: { type: 'object', required: ['trigger_id', 'reason'], properties: { trigger_id: str, reason: str } },
        preconditions: ['The trigger reached a ticket you hold; once per message.'],
        sideEffects: 'Returns the message to the router.',
    }),
    request: Object.freeze({
        summary: 'Propose work nobody asked for yet; the router decides whether and who.',
        requiredParams: ['text'],
        paramsSchema: { type: 'object', required: ['text'], properties: { text: str } },
        sideEffects: 'Files an agent request; does not assign it to you.',
    }),
    note: Object.freeze({
        summary: 'Observer only: leave a factual note on one of the team\'s open tickets.',
        requiredParams: ['ticket_id', 'text'],
        paramsSchema: { type: 'object', required: ['ticket_id', 'text'], properties: { ticket_id: str, text: str } },
        sideEffects: 'The note reaches the member holding the ticket as a fact.',
    }),
});
/** The capability id each pilot action resolves to on the closed manifest (never a hand-written tool name). */
export function ticketCapabilityId(action) {
    const entry = resolveCanonicalAction('ticket', action);
    if (entry === undefined)
        throw new Error(`ticket/${action} is not on the manifest`);
    return entry.capabilityId;
}
function callerExec(ctx) {
    // Forward the real agent object; only when the caller gave none, the executor session stands in (as S1 does).
    const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
        ? ctx.agent
        : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined);
    return agent !== undefined ? { agent } : {};
}
function wrap(action, raw) {
    const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the ticket tool returned no object' });
    const ok = value.ok === true;
    const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined;
    return {
        ok,
        value,
        presentationMeta: { card: 'generic', title: `ticket (${action})`, kind: action === 'read' ? 'read' : 'other', rawInput: {} },
        // peerContent and outboundBody are left to the dispatcher, which takes them from the manifest entry: ticket/read is an
        // outbound-body carrier and must stay tainted; setting false here would launder it.
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/**
 * Enroll the six `ticket` actions. `lookup` returns the registered legacy tool for a capability id; an action whose
 * legacy tool is not registered on this host is not enrolled at all (no empty action, no fallback).
 */
export function enrollTicketPilot(dispatcher, lookup) {
    const enrolled = [];
    for (const action of TICKET_PILOT_ACTIONS) {
        const capabilityId = ticketCapabilityId(action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        dispatcher.enroll({
            capabilityId,
            help: TICKET_ACTION_HELP[action],
            execute: async (params, ctx) => wrap(action, await tool.execute({ ...params }, callerExec(ctx))),
        });
        enrolled.push(action);
    }
    return enrolled;
}
