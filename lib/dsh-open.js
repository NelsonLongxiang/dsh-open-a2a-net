/**
 * Sessions of this host opened from a web page: what there is to choose from, and the opening itself by the host's own
 * `sessionController.create`. The new session joins the network. What the host says of a failure stays in its log.
 * @module @nelsonlongxiang/dsh-open-a2a-net/dsh-open
 */
import { createHash } from 'node:crypto';
import { thrown } from "./unattended.js";
/** The folders of a workspace, first the one a new session starts in: its `path` up to DSH 0.3, from 0.4.0 on the directories of its environment. */
export function workspaceFolders(registry, { path, defaultEnvironmentId }) {
    if (path !== undefined)
        return [path];
    const resources = defaultEnvironmentId === undefined ? undefined : registry.environments?.get(defaultEnvironmentId)?.resources;
    return (resources ?? []).flatMap(resource => resource.kind === 'dir' && resource.path !== undefined ? [resource.path] : []);
}
/**
 * The host's workspaces, in the order it keeps them, and its presets. A workspace names the preset its latest session
 * ran, or the host's own choice; one whose folder is not known is left out. @returns undefined when this version of the host offers no way to open a session.
 */
export async function dshOpenInfo(d) {
    const registry = d.service('workspaceRegistry'), offered = d.service('agentPresets');
    if (registry === undefined || typeof d.service('sessionController')?.create !== 'function')
        return undefined;
    const presets = (await offered?.list() ?? []).filter(row => row.broken === undefined).map(({ id, name }) => ({ id, name: name ?? id })), usable = new Set(presets.map(p => p.id));
    const archived = new Set(registry.archivedSessionIds), at = d.mtimes();
    const workspaces = registry.list().flatMap(workspace => {
        const { id, title, sessionIds } = workspace, [path] = workspaceFolders(registry, workspace);
        if (path === undefined)
            return [];
        const latest = sessionIds.filter(session => !archived.has(session)).sort((a, b) => (at.get(b) ?? 0) - (at.get(a) ?? 0));
        const preset = [...latest.map(session => d.presetOf(session)), offered?.defaultId].find(p => p !== undefined && usable.has(p));
        return [{ id, title, path, ...(preset !== undefined ? { preset } : {}) }];
    });
    return { workspaces, presets };
}
/** The number of a request gives its session's: the same request finds the session it opened, also after this host was started again. */
function sessionOf(request) {
    const hex = createHash('sha256').update(request).digest('hex');
    return `session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
/** Open a session in a workspace and take it into the network. One that could not join was opened all the same. */
export async function openDshSession(d, workspaceId, preset, request) {
    const sessionId = sessionOf(request), into = d.service('workspaceRegistry').list().find(w => w.sessionIds.includes(sessionId));
    if (into !== undefined && into.id !== workspaceId)
        return { ok: false, status: 409, code: 'request-id-conflict', error: 'this request_id was used for something else' };
    let id = sessionId, ran;
    // Opened before, perhaps without coming into its workspace: asked for that number once more, DSH would make another one then.
    if (d.has(sessionId))
        ran = d.presetOf(sessionId);
    else {
        const full = d.checkMemory();
        if (full !== undefined)
            return { ok: false, status: 409, code: 'not-live', why: full.why, error: full.error };
        try {
            const made = await d.service('sessionController').create({ sessionId, workspaceId, ...(preset !== undefined ? { agentPreset: preset } : {}) });
            id = made.sessionId;
            ran = made.agentPreset ?? preset;
        }
        catch (error) {
            d.warn(`a2a: this DSH host could not open a session: ${thrown(error)}`);
            return { ok: false, status: 502, code: 'open-failed', error: 'this DSH host could not open the session' };
        }
    }
    const joined = d.joined(id) ? { ok: true } : d.join(id);
    if (!joined.ok)
        d.warn(`a2a: session ${id} was opened, but could not join the network: ${joined.error ?? ''}`);
    return { ok: true, id, joined: joined.ok, ...(ran !== undefined ? { preset: ran } : {}) };
}
