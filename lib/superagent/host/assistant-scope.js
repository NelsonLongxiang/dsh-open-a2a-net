/**
 * #931 R2b-a (design docs/design/931-team-assistant-remaining-design.md §2.2): what the owner lets a team's observer do
 * through the `a2a_user` tool. This file is the setting only: how it is parsed, stamped and restored. No tool reads it yet.
 *
 * Fail-closed throughout: it is off unless the browser owner turns it on; a command is allowed only if the manifest
 * (src/user-commands-manifest.ts) lists it as something a team scope may ever allow; the stamp is the host's own.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/assistant-scope
 */
import { USER_COMMAND_SPECS } from "../../user-commands-manifest.js";
export const ASSISTANT_SCOPE_API_WRITES_MAX = 16;
export const ASSISTANT_API_PATH_MAX = 200;
/**
 * The write paths an assistant may ever be given: a closed list that code review adds to, one path at a time. A call through
 * `a2a_user api` lands on the owner's route with the owner's authority, so no path is on it until someone has shown that what
 * it does is within what a team assistant may do. None is yet: until one is, `apiWriteAllow` takes nothing.
 */
export const ASSISTANT_API_WRITE_ROUTES = [];
/**
 * Whatever the list says, a path that begins with one of these is refused: the owner's own hand (delegates, settings, the
 * canvas, the host's administration, the team's own settings, decisions, staffing, members and consent, and so every route
 * under `superagent`) and a seat's stop or release. A prefix, not a path segment: `canvas-layout` and `admin-x` begin with one.
 */
export const ASSISTANT_API_NEVER_WRITE_ROUTES = ['/__dsh_a2a/owner-delegates', '/__dsh_a2a/owner-settings', '/__dsh_a2a/node-ops', '/__dsh_a2a/admin', '/__dsh_a2a/canvas', '/__dsh_a2a/fleet-canvas-op', '/__dsh_a2a/superagent',
    '/__dsh_a2a/user/session/stop', '/__dsh_a2a/user/session/release', '/__dsh_a2a/user/session/answer', '/__dsh_a2a/desk'];
const LISTED = new Map(USER_COMMAND_SPECS.map(spec => [spec.command, spec]));
/** A path in its plain form: under the host's own routes, with nothing to resolve, decode or escape. */
export function plainApiPathFault(path) {
    if (typeof path !== 'string' || path.length > ASSISTANT_API_PATH_MAX || !/^\/__dsh_a2a\/[A-Za-z0-9._~/-]+$/.test(path))
        return `is not a plain path under /__dsh_a2a/ of at most ${String(ASSISTANT_API_PATH_MAX)} characters`;
    if (path.split('/').some(part => part === '.' || part === '..') || path.includes('//') || path.endsWith('/'))
        return 'is not in its normal form';
    return undefined;
}
/** Whether a path begins with a write-forbidden route prefix (case-insensitive, prefix match). */
export function isNeverWriteRoute(path) {
    const lower = path.toLowerCase();
    return ASSISTANT_API_NEVER_WRITE_ROUTES.some(route => lower.startsWith(route));
}
/** A write path in its plain form: under the host's own routes, with nothing to resolve, decode or escape. */
function pathFault(path, registered) {
    const plain = plainApiPathFault(path);
    if (plain !== undefined)
        return plain;
    if (isNeverWriteRoute(path))
        return 'is a route no scope may name';
    if (!registered.includes(path))
        return 'is not a route an assistant may be given';
    return undefined;
}
/**
 * @param raw - the settings value; null clears the scope.
 * @param registered - the write paths that may be named; only tests give another list.
 * @returns the rule (without a stamp), undefined for off, or the reason it is refused.
 */
export function parseAssistantScope(raw, registered = ASSISTANT_API_WRITE_ROUTES) {
    if (raw === null)
        return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw))
        return 'assistantScope must be an object or null';
    const { enabled = false, allow = [], apiWriteAllow, armedAt: _stamp, ...unknown } = raw;
    const extra = Object.keys(unknown)[0];
    if (extra !== undefined)
        return `assistantScope.${extra} is not a setting`;
    if (typeof enabled !== 'boolean')
        return 'assistantScope.enabled must be true or false';
    if (!Array.isArray(allow) || allow.length > USER_COMMAND_SPECS.length || allow.some(name => typeof name !== 'string') || new Set(allow).size !== allow.length)
        return 'assistantScope.allow must be a list of distinct command names';
    for (const name of allow) {
        const spec = LISTED.get(name);
        if (spec === undefined)
            return `assistantScope.allow names "${name.slice(0, 60)}", which is not a command of a2a user`;
        if (spec.category === 'admin-forbidden')
            return `assistantScope.allow names "${name}", which an assistant may never use`;
    }
    // One order, so the same scope compares equal however it was written.
    const ordered = USER_COMMAND_SPECS.map(spec => spec.command).filter(name => allow.includes(name));
    let writes = [];
    if (apiWriteAllow !== undefined) {
        if (!Array.isArray(apiWriteAllow) || apiWriteAllow.length > ASSISTANT_SCOPE_API_WRITES_MAX || new Set(apiWriteAllow).size !== apiWriteAllow.length)
            return `assistantScope.apiWriteAllow must be at most ${String(ASSISTANT_SCOPE_API_WRITES_MAX)} distinct paths`;
        for (const path of apiWriteAllow) {
            const fault = pathFault(path, registered);
            if (fault !== undefined)
                return `assistantScope.apiWriteAllow: ${typeof path === 'string' ? path.slice(0, 80) : typeof path} ${fault}`;
        }
        writes = [...apiWriteAllow].sort();
        if (writes.length > 0 && !ordered.includes('api'))
            return 'assistantScope.apiWriteAllow needs api in assistantScope.allow';
    }
    return { enabled, allow: ordered, ...(writes.length > 0 ? { apiWriteAllow: writes } : {}) };
}
/**
 * The stamp the new scope takes effect from. Turning it on, or widening it (a command or a write path it did not allow before),
 * restamps it now; tightening keeps the stamp. A scope that is off carries none.
 */
export function armAssistantScope(previous, next, now) {
    if (next === undefined)
        return undefined;
    const { armedAt: _drop, ...rest } = next;
    if (!next.enabled)
        return rest;
    const before = previous?.enabled === true ? previous : undefined;
    const wider = before === undefined || before.armedAt === undefined
        || next.allow.some(name => !before.allow.includes(name)) || (next.apiWriteAllow ?? []).some(path => !(before.apiWriteAllow ?? []).includes(path));
    return { ...rest, armedAt: wider ? now : before.armedAt };
}
/**
 * The scope as it was stored: a stamp that is missing or not a time loads a scope that is on as off.
 * @param raw - the stored value.
 */
export function restoreAssistantScope(raw) {
    const rule = parseAssistantScope(raw);
    if (typeof rule !== 'object')
        return undefined;
    const stamp = raw !== null && typeof raw === 'object' ? raw.armedAt : undefined;
    if (!rule.enabled)
        return rule;
    return typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)) ? { ...rule, armedAt: stamp } : { ...rule, enabled: false };
}
