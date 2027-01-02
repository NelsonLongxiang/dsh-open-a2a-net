import { resolveCanonicalAction } from "./tool-manifest.js";
export const MEMBER_CARD_PILOT_ACTIONS = [
    ['member', 'rules-propose'],
    ['member', 'rules-apply'],
    ['card', 'cast'],
    ['card', 'draft'],
    ['card', 'queue'],
];
const str = { type: 'string' };
const num = { type: 'number' };
const strArr = { type: 'array', items: str };
const objArr = { type: 'array', items: { type: 'object', additionalProperties: true } };
const none = { type: 'object', properties: {} };
/** L2/L3 help per action: params mirror `src/superagent/host/tools.ts`; nothing here grants anything. */
export const MEMBER_CARD_ACTION_HELP = Object.freeze({
    'member/rules-propose': Object.freeze({
        summary: 'Team member only: propose the whole new text of your own role and rules for owner approval (nothing changes until applied).',
        requiredParams: ['rules', 'reason'],
        paramsSchema: {
            type: 'object',
            properties: {
                role: str,
                rules: objArr,
                reason: str,
            },
            required: ['rules', 'reason'],
        },
        preconditions: ['Team member session only.'],
        sideEffects: 'Records a pending member-scoped rule proposal; changes nothing until owner agrees and member/rules-apply runs.',
        example: { rules: [{ name: 'style', text: 'Keep replies concise', enabled: true }], reason: 'Clarify reply format' },
    }),
    'member/rules-apply': Object.freeze({
        summary: 'Team member only: apply your pending member-scoped role and rules proposal after the owner agreed in this session.',
        requiredParams: [],
        paramsSchema: none,
        preconditions: ['Team member session only.', 'Owner replied in this session after the proposal (D10) or approved via structured consent.'],
        sideEffects: 'Writes the approved role and rules for this member.',
        example: {},
    }),
    'card/cast': Object.freeze({
        summary: 'Team observer only: cast a prompt-template or custom card into another session of your team with reason and basis.',
        requiredParams: ['session_id', 'template_id', 'reason', 'basis'],
        paramsSchema: {
            type: 'object',
            properties: {
                session_id: str,
                template_id: str,
                reason: str,
                basis: str,
                mode: str,
                when: str,
                then: str,
                expires_hours: num,
            },
            required: ['session_id', 'template_id', 'reason', 'basis'],
        },
        preconditions: ['Team observer session only.', 'Owner has enabled observerCast on this team and dsh-prompt-templates cast service is present.'],
        sideEffects: 'Queues, inserts, triggers, or arms a card release for the target team session.',
        example: { session_id: 'session-member-1', template_id: 'tpl-review', reason: 'Remind checklist before PR', basis: 'ticket:t-12345678', mode: 'queue' },
    }),
    'card/draft': Object.freeze({
        summary: 'Team observer only: list, create, update, or delete custom cards written for named members of your team.',
        requiredParams: [],
        paramsSchema: {
            type: 'object',
            properties: {
                action: str,
                id: str,
                name: str,
                content: str,
                for: strArr,
                scene: str,
                from: str,
            },
        },
        preconditions: ['Team observer session only.', 'Owner has enabled observerCardDraft on this team (at most 50 cards per team).'],
        sideEffects: 'None for list; creates, updates, or deletes a team-scoped custom card for create/update/delete.',
        example: { action: 'list' },
    }),
    'card/queue': Object.freeze({
        summary: 'Team observer only: list cast cards and armed releases for your team, or withdraw a waiting cast or armed release.',
        requiredParams: [],
        paramsSchema: {
            type: 'object',
            properties: {
                action: str,
                session_id: str,
                id: str,
                state: str,
            },
        },
        preconditions: ['Team observer session only.'],
        sideEffects: 'None for list; withdraws a waiting cast or armed release when action is withdraw.',
        example: { action: 'list' },
    }),
});
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function memberCardCapabilityId(domain, action) {
    const entry = resolveCanonicalAction(domain, action);
    if (entry === undefined || !MEMBER_CARD_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
        throw new Error(`${domain}/${action} is not an S3d member/card action`);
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
        presentationMeta: { card: 'generic', title: key, kind: key === 'card/queue' ? 'read' : 'other', rawInput: {} },
        // peerContent comes from the manifest entry via the dispatcher (never overridden here).
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/** Enroll the five `member/*` and `card/*` actions from the host's already-registered legacy tools. */
export function enrollMemberCardPilot(dispatcher, lookup) {
    const enrolled = [];
    for (const [domain, action] of MEMBER_CARD_PILOT_ACTIONS) {
        const capabilityId = memberCardCapabilityId(domain, action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        const key = `${domain}/${action}`;
        dispatcher.enroll({
            capabilityId,
            help: MEMBER_CARD_ACTION_HELP[key],
            execute: async (params, ctx) => wrap(key, await tool.execute(params, callerExec(ctx))),
        });
        enrolled.push(capabilityId);
    }
    return enrolled;
}
