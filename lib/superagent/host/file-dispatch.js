import { resolveCanonicalAction } from "./tool-manifest.js";
export const FILE_PILOT_ACTIONS = [
    ['file', 'fetch'],
    ['file', 'grants'],
    ['file', 'revoke'],
];
const str = { type: 'string' };
const none = { type: 'object', properties: {} };
/** L2/L3 help per action: params mirror `src/tools/files.ts` exactly; nothing here grants anything. */
export const FILE_ACTION_HELP = Object.freeze({
    'file/fetch': Object.freeze({
        summary: 'Fetch a granted file by its full "[A2A file] v1 …" (or same-host local) reference line, verifying sha256 and size.',
        requiredParams: ['ref'],
        paramsSchema: { type: 'object', properties: { ref: str }, required: ['ref'] },
        sideEffects: 'Cross-host refs write verified bytes under <workspace>/a2a-inbox/; same-host local refs verify in place. Result counts as peer content.',
        example: { ref: '[A2A file] v1 sha256=<64 hex> size=128 name=report.md from=http://peer.example:3080' },
    }),
    'file/grants': Object.freeze({
        summary: 'List live file-channel grants created by this session along with store occupancy and ceilings.',
        requiredParams: [],
        paramsSchema: none,
        sideEffects: 'none',
        example: {},
    }),
    'file/revoke': Object.freeze({
        summary: 'Revoke one live file-channel grant created by this session (by sha256 and target), reclaiming unreferenced blob bytes.',
        requiredParams: ['sha256', 'to'],
        paramsSchema: { type: 'object', properties: { sha256: str, to: str }, required: ['sha256', 'to'] },
        sideEffects: 'Removes this session\'s matching grant and deletes the blob when no grant remains.',
        example: { sha256: '0000000000000000000000000000000000000000000000000000000000000000', to: 'ops/canvas/team' },
    }),
});
/** The capability id each action resolves to on the closed manifest (never a hand-written tool name). */
export function fileCapabilityId(domain, action) {
    const entry = resolveCanonicalAction(domain, action);
    if (entry === undefined || !FILE_PILOT_ACTIONS.some(([d, a]) => d === domain && a === action)) {
        throw new Error(`${domain}/${action} is not an S3c file action`);
    }
    return entry.capabilityId;
}
function callerExec(ctx) {
    const agent = ctx.agent !== undefined && typeof ctx.agent === 'object' && ctx.agent !== null
        ? ctx.agent
        : (ctx.executorSession !== undefined ? { id: ctx.executorSession } : undefined);
    return {
        ...(agent !== undefined ? { agent } : {}),
        signal: ctx.signal ?? new AbortController().signal,
    };
}
function wrap(key, raw) {
    const value = (raw !== null && typeof raw === 'object' ? raw : { ok: false, code: 'bad-result', error: 'the tool returned no object' });
    const ok = value.ok === true;
    const errorCode = !ok && typeof value.code === 'string' ? value.code : undefined;
    return {
        ok,
        value,
        presentationMeta: { card: 'generic', title: key, kind: key === 'file/revoke' ? 'write' : 'read', rawInput: {} },
        // peerContent comes strictly from A2A_TOOL_MANIFEST via the dispatcher (`file/fetch` is remote-capable).
        ...(errorCode !== undefined ? { errorCode } : {}),
    };
}
/** Enroll the three `s3-core` file actions. Any action whose legacy tool is not registered on this host is skipped. */
export function enrollFilePilot(dispatcher, lookup) {
    const enrolled = [];
    for (const [domain, action] of FILE_PILOT_ACTIONS) {
        const key = `${domain}/${action}`;
        const capabilityId = fileCapabilityId(domain, action);
        const tool = lookup(capabilityId);
        if (tool === undefined)
            continue;
        dispatcher.enroll({
            capabilityId,
            help: FILE_ACTION_HELP[key],
            execute: async (params, ctx) => wrap(key, await tool.execute({ ...params }, callerExec(ctx))),
        });
        enrolled.push(key);
    }
    return enrolled;
}
