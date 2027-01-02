import { clip } from "./cards.js";
import { cleanName } from "./health-reminders.js";
export const TEAM_ROLE_SECTION_NAME = 'a2a:team-role';
export const TEAM_ROLE_SECTION_ORDER = 8900;
export const TEAM_ROLE_VARIABLE_NAME = 'a2a_team_role';
export const TEAM_ROLE_HEADER = '以下是你所在团队当前的角色与规则，由属主在团队设置中维护；以工具与宿主的实际限制为准。';
/**
 * Who the router can name as `member`: the same candidates its ticket card lists (the host's pool), local sessions that are
 * not observers and remote workers. The card drops their role and rules when this section is on, so every one of them must
 * appear here with them; an observer takes no tickets and is not a candidate.
 */
function routerCandidates(team) {
    const s = team.settings;
    return [...s.members.filter(id => !s.observers.includes(id)), ...(team.remoteWorkers ?? [])];
}
function renderRouterBody(team) {
    const s = team.settings;
    const enabledTeamRules = s.rules.filter(r => r.enabled);
    const dispatch = s.dispatch.trim();
    const children = team.children ?? [];
    const memberLines = [];
    for (const id of routerCandidates(team)) {
        const profile = s.profiles[id];
        const repo = s.repos[id];
        const enabledRules = (profile?.rules ?? []).filter(r => r.enabled);
        const name = cleanName(team.displayName(id)) ?? id;
        const meta = ['member'];
        if (typeof repo === 'string' && repo !== '')
            meta.push(`repository ${repo}`);
        if (typeof profile?.role === 'string' && profile.role.trim() !== '')
            meta.push(`role: ${clip(profile.role, 200)}`);
        memberLines.push(`- ${name} · ${meta.join(' · ')}`);
        for (const rule of enabledRules)
            memberLines.push(`  - takes (${rule.name}): ${clip(rule.text, 400)}`);
    }
    const hasContent = enabledTeamRules.length > 0 || dispatch !== '' || children.length > 0 || memberLines.length > 0;
    if (!hasContent)
        return '';
    const lines = [TEAM_ROLE_HEADER];
    if (children.length > 0) {
        lines.push(`Root child teams: ${children.map(c => `${c.ref} (up to ${String(c.slots)} at once)`).join('; ')}`);
    }
    if (enabledTeamRules.length > 0) {
        lines.push('Team intake rules:');
        for (const rule of enabledTeamRules)
            lines.push(`- ${rule.name}: ${clip(rule.text, 600)}`);
    }
    if (memberLines.length > 0) {
        lines.push('Team members:');
        lines.push(...memberLines);
    }
    if (dispatch !== '') {
        lines.push('Dispatch rules:', clip(dispatch, 2_000));
    }
    return lines.join('\n');
}
function renderMemberBody(team, sessionId) {
    const s = team.settings;
    const profile = s.profiles[sessionId];
    const enabledOwnRules = (profile?.rules ?? []).filter(r => r.enabled);
    const enabledTeamRules = s.rules.filter(r => r.enabled);
    const roleText = typeof profile?.role === 'string' && profile.role.trim() !== '' ? profile.role : undefined;
    if (roleText === undefined && enabledOwnRules.length === 0 && enabledTeamRules.length === 0)
        return '';
    const lines = [TEAM_ROLE_HEADER];
    if (roleText !== undefined)
        lines.push(`your role: ${clip(roleText, 200)}`);
    for (const rule of enabledOwnRules)
        lines.push(`your rule ${rule.name}: ${clip(rule.text, 600)}`);
    for (const rule of enabledTeamRules)
        lines.push(`team rule ${rule.name}: ${clip(rule.text, 600)}`);
    return lines.join('\n');
}
function cacheFingerprint(team, sessionId, role) {
    const s = team.settings;
    if (role === 'router') {
        return JSON.stringify({
            t: team.teamKey,
            r: role,
            rev: team.revisions,
            rules: s.rules,
            dispatch: s.dispatch,
            children: team.children ?? [],
            members: routerCandidates(team).map(id => ({
                id,
                name: cleanName(team.displayName(id)) ?? id,
                repo: s.repos[id] ?? null,
                profile: s.profiles[id] ?? null,
            })),
        });
    }
    return JSON.stringify({
        t: team.teamKey,
        r: role,
        rev: [team.revisions.team ?? 0, team.revisions[`member:${sessionId}`] ?? 0],
        profile: s.profiles[sessionId] ?? null,
        rules: s.rules,
    });
}
function nonNegFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function foldProviderCacheUsageEvent(acc, raw) {
    if (raw === null || typeof raw !== 'object')
        return;
    const ev = raw;
    if (ev.type !== 'assistant/message')
        return;
    acc.assistantSteps += 1;
    const data = ev.data !== null && typeof ev.data === 'object' ? ev.data : undefined;
    const usage = data?.usage !== null && typeof data?.usage === 'object' ? data.usage : undefined;
    if (usage === undefined)
        return;
    const inp = nonNegFinite(usage.inputTokens);
    const out = nonNegFinite(usage.outputTokens);
    const cacheRead = nonNegFinite(usage.cacheReadTokens);
    const cacheWrite = nonNegFinite(usage.cacheWriteTokens);
    if (inp !== undefined || out !== undefined || cacheRead !== undefined || cacheWrite !== undefined)
        acc.usageReportedSteps += 1;
    if (inp !== undefined)
        acc.inputTokens += inp;
    if (out !== undefined)
        acc.outputTokens += out;
    if (cacheRead !== undefined) {
        acc.cacheReportedSteps += 1;
        acc.cacheReadTokens += cacheRead;
    }
    if (cacheWrite !== undefined)
        acc.cacheWriteTokens += cacheWrite;
}
/**
 * #961 S2a: summarize provider token & prefix-cache usage across live in-memory DSH session events.
 * Reads only numeric `assistant/message` `data.usage` counters (never prompt text, role prose, or credentials).
 */
export function summarizeProviderCacheUsage(sessionEventsList) {
    let sessionsScanned = 0;
    const acc = {
        assistantSteps: 0,
        usageReportedSteps: 0,
        cacheReportedSteps: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
    };
    for (const events of sessionEventsList) {
        sessionsScanned += 1;
        if (events === null || events === undefined || typeof events.length !== 'number' || typeof events.at !== 'function')
            continue;
        for (let i = 0; i < events.length; i += 1)
            foldProviderCacheUsageEvent(acc, events.at(i));
    }
    return { sessionsScanned, ...acc };
}
/**
 * Create a WeakMap-watermarked incremental provider-cache usage summarizer (#990).
 * Each live session folds only events appended since the previous poll (O(1) when idle),
 * resets automatically if a log shrinks or its watermark anchor event changes, and releases
 * memory automatically when the session object is garbage-collected.
 */
export function createProviderCacheUsageTracker() {
    const watermarks = new WeakMap();
    return {
        summarize(sessions) {
            let sessionsScanned = 0;
            const total = {
                assistantSteps: 0,
                usageReportedSteps: 0,
                cacheReportedSteps: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
            };
            for (const { key, events } of sessions) {
                sessionsScanned += 1;
                if (events === null || events === undefined || typeof events.length !== 'number' || typeof events.at !== 'function')
                    continue;
                const len = events.length;
                let wm = watermarks.get(key);
                if (wm === undefined || len < wm.nextSeq || (wm.nextSeq > 0 && events.at(wm.nextSeq - 1) !== wm.lastEvent)) {
                    wm = {
                        nextSeq: 0,
                        lastEvent: undefined,
                        assistantSteps: 0,
                        usageReportedSteps: 0,
                        cacheReportedSteps: 0,
                        inputTokens: 0,
                        outputTokens: 0,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                    };
                    watermarks.set(key, wm);
                }
                for (let i = wm.nextSeq; i < len; i += 1)
                    foldProviderCacheUsageEvent(wm, events.at(i));
                wm.nextSeq = len;
                wm.lastEvent = len > 0 ? events.at(len - 1) : undefined;
                total.assistantSteps += wm.assistantSteps;
                total.usageReportedSteps += wm.usageReportedSteps;
                total.cacheReportedSteps += wm.cacheReportedSteps;
                total.inputTokens += wm.inputTokens;
                total.outputTokens += wm.outputTokens;
                total.cacheReadTokens += wm.cacheReadTokens;
                total.cacheWriteTokens += wm.cacheWriteTokens;
            }
            return { sessionsScanned, ...total };
        },
    };
}
/** Create a cached, never-throwing resolver for the `a2a_team_role` system-prompt variable (#961 R2). */
export function createTeamRolePromptResolver(deps) {
    const cache = new Map();
    let hits = 0;
    let misses = 0;
    let errors = 0;
    let notAssembled = 0;
    let fallbacks = 0;
    let lastAssembledAt = null;
    const clock = deps.now ?? Date.now;
    const compute = (sessionId, count) => {
        try {
            if (typeof sessionId !== 'string' || sessionId === '')
                return { text: '', status: 'unavailable' };
            if (!deps.enabled()) {
                cache.delete(sessionId);
                return { text: '', status: 'unavailable' };
            }
            const injected = deps.fault?.(sessionId);
            if (injected === 'read-error') {
                cache.delete(sessionId);
                if (count)
                    errors += 1;
                deps.warn?.(`superagent: team-role prompt render failed: injected ${injected}`);
                return { text: '', status: 'unavailable' };
            }
            if (injected === 'not-assembled') {
                cache.delete(sessionId);
                if (count)
                    notAssembled += 1;
                deps.warn?.(`superagent: team-role prompt not assembled for ${sessionId}: injected ${injected}`);
                return { text: '', status: 'unavailable' };
            }
            const team = deps.teamOfSession(sessionId);
            if (team === undefined) {
                cache.delete(sessionId);
                return { text: '', status: 'unavailable' };
            }
            const role = team.roleOf(sessionId);
            // Only team roles ('router' | 'member' | 'observer') get the section; builder, personal-assistant ('assistant'), and others always get ''.
            if (role !== 'router' && role !== 'member' && role !== 'observer') {
                cache.delete(sessionId);
                return { text: '', status: 'unavailable' };
            }
            const key = cacheFingerprint(team, sessionId, role);
            const cached = cache.get(sessionId);
            if (cached !== undefined && cached.key === key) {
                if (count) {
                    hits += 1;
                    lastAssembledAt = clock();
                }
                return { text: cached.text, status: cached.text === '' ? 'empty' : 'resident' };
            }
            if (count)
                misses += 1;
            const text = role === 'router' ? renderRouterBody(team) : renderMemberBody(team, sessionId);
            // A probe renders but never stores: the cache and the counters stay exactly what real prompt assemblies made them.
            if (count) {
                cache.set(sessionId, { key, text });
                lastAssembledAt = clock();
            }
            return { text, status: text === '' ? 'empty' : 'resident' };
        }
        catch (error) {
            if (typeof sessionId === 'string' && sessionId !== '')
                cache.delete(sessionId);
            if (count)
                errors += 1;
            deps.warn?.(`superagent: team-role prompt render failed: ${error instanceof Error ? error.message : String(error)}`);
            return { text: '', status: 'unavailable' };
        }
    };
    const resolve = (sessionId) => compute(sessionId, true).text;
    return {
        resolve,
        status: sessionId => compute(sessionId, false).status,
        clearCache: () => { cache.clear(); },
        stats: () => ({ hits, misses }),
        metrics: () => ({
            enabled: deps.enabled(),
            hits,
            misses,
            errors,
            notAssembled,
            fallbacks,
            cacheSize: cache.size,
            lastAssembledAt,
        }),
        recordFallback: () => { fallbacks += 1; },
    };
}
/** #961 S2: the host's probe — true only while a resolver exists and its section is not `unavailable` for the session. */
export function teamRoleResidentProbe(resolver) {
    return sessionId => { const r = resolver(); return r !== undefined && r.status(sessionId) !== 'unavailable'; };
}
/** Register `a2a:team-role` (order 8900) and `a2a_team_role` when enabled; returns disposers. */
export function registerTeamRolePrompt(systemPrompt, deps) {
    const resolver = createTeamRolePromptResolver(deps);
    if (!deps.enabled())
        return { resolver, dispose: () => { } };
    const disposeVar = systemPrompt.variable(TEAM_ROLE_VARIABLE_NAME, (context) => {
        const id = context.agent !== undefined ? String(context.agent.id) : undefined;
        return resolver.resolve(id);
    });
    const disposeSec = systemPrompt.section({
        name: TEAM_ROLE_SECTION_NAME,
        order: TEAM_ROLE_SECTION_ORDER,
        text: `{{${TEAM_ROLE_VARIABLE_NAME}}}`,
    });
    return {
        resolver,
        dispose: () => {
            disposeSec();
            disposeVar();
            resolver.clearCache();
        },
    };
}
