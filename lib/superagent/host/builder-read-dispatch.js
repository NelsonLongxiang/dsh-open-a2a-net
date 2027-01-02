import { resolveCanonicalAction } from "./tool-manifest.js";
export const BUILDER_READ_PILOT_ACTIONS = [
    ['builder', 'inventory'],
    ['builder', 'rule-templates'],
    ['builder', 'net-doctor'],
];
const str = { type: 'string' };
const none = { type: 'object', properties: {} };
/** L2/L3 help per action: params mirror the legacy builder tools' parameters; nothing here grants anything. */
export const BUILDER_READ_ACTION_HELP = Object.freeze({
    'builder/inventory': Object.freeze({
        summary: 'Team builder only: read-only inventory of host teams, canvases, members, rules, candidates and staffing ledger (never credentials or paths).',
        requiredParams: [],
        paramsSchema: none,
        sideEffects: 'none',
        example: {},
    }),
    'builder/rule-templates': Object.freeze({
        summary: 'Team builder only: read built-in rule templates for team, dispatch or member intake drafts.',
        requiredParams: [],
        paramsSchema: { type: 'object', properties: { scope: str } },
        sideEffects: 'none',
        example: { scope: 'team' },
    }),
    'builder/net-doctor': Object.freeze({
        summary: 'Team builder only, read-only: inspect this host network keys, offline checks, and optional double-sided check against one configured peer.',
        requiredParams: [],
        paramsSchema: { type: 'object', properties: { peer: str } },
        sideEffects: 'none locally; passing peer sends one read-only link-check to that configured peer.',
        example: {},
    }),
});
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function builderReadCapabilityId(domain, action) {
    const entry = resolveCanonicalAction(domain, action);
    if (entry === undefined || !BUILDER_READ_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
        throw new Error(`${domain}/${action} is not an S3b builder-read action`);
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
        presentationMeta: { card: 'generic', title: key, kind: 'read', rawInput: {} },
        // peerContent comes from the manifest entry via the dispatcher (never overridden here).
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/** Enroll the three read-only builder actions. An action whose legacy tool is not registered on this host is skipped. */
export function enrollBuilderReadPilot(dispatcher, lookup) {
    const enrolled = [];
    for (const [domain, action] of BUILDER_READ_PILOT_ACTIONS) {
        const key = `${domain}/${action}`;
        const capabilityId = builderReadCapabilityId(domain, action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        dispatcher.enroll({
            capabilityId,
            help: BUILDER_READ_ACTION_HELP[key],
            execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
        });
        enrolled.push(key);
    }
    return enrolled;
}
