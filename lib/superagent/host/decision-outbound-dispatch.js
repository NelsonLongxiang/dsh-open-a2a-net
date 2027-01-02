import { resolveCanonicalAction } from "./tool-manifest.js";
export const DECISION_OUTBOUND_PILOT_ACTIONS = [
    ['decision', 'propose'],
    ['decision', 'decide'],
    ['outbound', 'request'],
];
const str = { type: 'string' };
const bool = { type: 'boolean' };
const strArr = { type: 'array', items: str };
const obj = { type: 'object', additionalProperties: true };
/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts` exactly; nothing here grants anything. */
export const DECISION_OUTBOUND_ACTION_HELP = Object.freeze({
    'decision/propose': Object.freeze({
        summary: 'Team observer only: raise a decision card to the owner with options, recommended choice, and reason.',
        requiredParams: ['question', 'options', 'recommended', 'reason'],
        paramsSchema: {
            type: 'object',
            properties: {
                question: str,
                options: strArr,
                recommended: str,
                level: str,
                reason: str,
                inputs: obj,
                files: strArr,
                supersedes: str,
                ticket_id: str,
            },
            required: ['question', 'options', 'recommended', 'reason'],
        },
        preconditions: ['Team observer session only.'],
        sideEffects: 'Creates a decision card waiting for the owner (and supersedes an older card if supersedes is set).',
        example: {
            question: 'Retry failed deploy?',
            options: ['Retry', 'Hold'],
            recommended: 'Hold',
            level: 'P1',
            reason: 'Need owner sign-off before re-running migration.',
        },
    }),
    'decision/decide': Object.freeze({
        summary: 'Named approver or observer: decide an eligible waiting decision card (read kind=cards for exact generation), or revoke a team message grant with revoke_grant=true.',
        requiredParams: ['card_id', 'option', 'reason'],
        paramsSchema: {
            type: 'object',
            properties: {
                card_id: str,
                revoke_grant: bool,
                generation: str,
                option: str,
                reason: str,
            },
            required: ['card_id', 'option', 'reason'],
        },
        preconditions: [
            'Team member (named approver) or observer only; never decide a card you proposed yourself.',
            'Read ticket/read kind=cards for the exact generation on delegated local decisions; revoke_grant=true is observer-only with option="revoke".',
        ],
        sideEffects: 'Records the decision on the waiting card (triggering host-side execution if approved) or revokes the named peer-message grant.',
        example: {
            card_id: 'card-01',
            generation: 'gen-1',
            option: 'Approve',
            reason: 'Scope verified against team rules.',
        },
    }),
    'outbound/request': Object.freeze({
        summary: 'Team session only: raise a P0 decision card asking another A2A team for help on an open ticket (host sends only after approval).',
        requiredParams: ['ticket_id', 'address', 'text', 'why'],
        paramsSchema: {
            type: 'object',
            properties: {
                ticket_id: str,
                address: str,
                text: str,
                why: str,
                files: strArr,
            },
            required: ['ticket_id', 'address', 'text', 'why'],
        },
        preconditions: [
            'Team router (any open ticket), member or observer (held ticket only).',
            'address must be <zone>/<id8>, <zone>/canvas/<name> (optionally @<fp8>), or an admitted CLI handle <zone>/<16 hex>; text <=4000 chars.',
        ],
        sideEffects: 'Creates a P0 outbound decision card waiting for owner or named-approver approval; sends nothing externally until approved.',
        example: {
            ticket_id: 'tk-1',
            address: 'ops/canvas/build',
            text: 'Please confirm release tag checksum.',
            why: 'Required before publishing package.',
        },
    }),
});
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function decisionOutboundCapabilityId(domain, action) {
    const entry = resolveCanonicalAction(domain, action);
    if (entry === undefined || !DECISION_OUTBOUND_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
        throw new Error(`${domain}/${action} is not an S3i decision/outbound action`);
    }
    return entry.capabilityId;
}
function callerExec(ctx) {
    const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
        ? ctx.agent
        : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined);
    return agent !== undefined ? { agent } : {};
}
function wrap(key, raw) {
    const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' });
    const ok = value.ok === true;
    const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined;
    return {
        ok,
        value,
        presentationMeta: { card: 'generic', title: key, kind: 'other', rawInput: {} },
        // peerContent comes strictly from A2A_TOOL_MANIFEST via the dispatcher (`local` for all three).
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/** Enroll `decision/propose`, `decision/decide`, and `outbound/request` from already-registered legacy tools. */
export function enrollDecisionOutboundPilot(dispatcher, lookup) {
    const enrolled = [];
    for (const [domain, action] of DECISION_OUTBOUND_PILOT_ACTIONS) {
        const key = `${domain}/${action}`;
        const capabilityId = decisionOutboundCapabilityId(domain, action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        dispatcher.enroll({
            capabilityId,
            help: DECISION_OUTBOUND_ACTION_HELP[key],
            execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
        });
        enrolled.push(key);
    }
    return enrolled;
}
