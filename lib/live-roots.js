import { isDeskSessionId } from "./desk.js";
function safeDepth(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
        ? value
        : undefined;
}
/**
 * Delegation depth of a live agent: 0 = top-level. Mirrors the harness'
 * authoritative max(persisted session header, runtime options); invalid
 * values read as absent (never throwing) — see the module comment.
 */
export function delegationDepthOf(agent) {
    const carrier = agent;
    return Math.max(safeDepth(carrier.options?.subagentDepth) ?? 0, safeDepth(carrier.session?.header?.delegationDepth) ?? 0);
}
/** Whether a live agent is top-level (not inside any subagent tree). */
export function isTopLevelAgent(agent) {
    return delegationDepthOf(agent) === 0;
}
/**
 * Live top-level agents on this host: `roots()` where the host still has
 * it (exact pre-0.2.2 semantics, so old hosts change nothing), else
 * `list()` filtered by delegation depth. A missing registry, a surface
 * with neither method, or a throwing method all degrade to `[]`.
 */
export function liveRootAgents(registry) {
    if (registry === undefined || registry === null)
        return [];
    const surface = registry;
    try {
        if (typeof surface.roots === 'function')
            return [...surface.roots()].filter(agent => !isDeskSessionId(String(agent.id)));
        if (typeof surface.list === 'function')
            return surface.list().filter(agent => isTopLevelAgent(agent) && !isDeskSessionId(String(agent.id)));
    }
    catch {
        return [];
    }
    return [];
}
