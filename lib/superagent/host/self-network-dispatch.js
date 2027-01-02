import { resolveCanonicalAction } from "./tool-manifest.js";
export const SELF_NETWORK_PILOT_ACTIONS = [
    ['self', 'whoami'], ['network', 'teams'], ['network', 'status'], ['network', 'tasks'], ['network', 'probe'],
];
const str = { type: 'string' };
const none = { type: 'object', properties: {} };
/** L2/L3 help per action: params mirror the legacy tools' parameters; nothing here grants anything. */
export const SELF_NETWORK_ACTION_HELP = Object.freeze({
    'self/whoami': Object.freeze({
        summary: 'Read this session: node id, joined state, team handle, memberships, scope switches and approval status.',
        requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
    }),
    'network/teams': Object.freeze({
        summary: 'List reachable A2A teams in your collaboration circle; pass query to filter.',
        requiredParams: [], paramsSchema: { type: 'object', properties: { query: str } }, sideEffects: 'none (a query may look one referral hop further).',
        example: { query: 'ops' },
    }),
    'network/status': Object.freeze({
        summary: 'Read network health: tracked peers, routes in flight, recent routing activity, delivery and receipt capacity.',
        requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
    }),
    'network/tasks': Object.freeze({
        summary: 'Read the task ledger: receipts still owed, dead-lettered rows and the archive of settled receipts.',
        requiredParams: [], paramsSchema: none, sideEffects: 'none', example: {},
    }),
    'network/probe': Object.freeze({
        summary: 'Probe tracked peers (or one url) for reachability and round-trip latency.',
        requiredParams: [], paramsSchema: { type: 'object', properties: { url: str, maxLatencyMs: { type: 'number' } } },
        sideEffects: 'One card fetch per probed peer; changes nothing.', example: {},
    }),
});
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function selfNetworkCapabilityId(domain, action) {
    const entry = resolveCanonicalAction(domain, action);
    if (entry === undefined || !SELF_NETWORK_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action))
        throw new Error(`${domain}/${action} is not an S3a action`);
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
        ok, value,
        presentationMeta: { card: 'generic', title: key, kind: 'read', rawInput: {} },
        // peerContent / outboundBody come from the manifest entry via the dispatcher: teams and probe carry what peers
        // published or sent, and setting false here would launder it.
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/** Enroll the five read-only actions. An action whose legacy tool is not registered on this host is not enrolled at all. */
export function enrollSelfNetworkPilot(dispatcher, lookup) {
    const enrolled = [];
    for (const [domain, action] of SELF_NETWORK_PILOT_ACTIONS) {
        const key = `${domain}/${action}`;
        const capabilityId = selfNetworkCapabilityId(domain, action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        dispatcher.enroll({
            capabilityId,
            help: SELF_NETWORK_ACTION_HELP[key],
            execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
        });
        enrolled.push(key);
    }
    return enrolled;
}
