/**
 * #990: unload a session joined to the network whose runtime has been idle past a
 * threshold and that has no in-flight ticket or queued turn: a team's router,
 * observer, assistant or member, or a session outside every team.
 *
 * The installed host exposes no public session dispose/unload/close API.
 * `SessionController.resolveAgent` resumes a cold session; `AgentHandle.dispose`
 * is only available to the owner that created the handle. This path therefore
 * disposes the unique Cordis effect labeled `agentLoop.lifecycle(<id>)`, the
 * same ownership the host tears down when a session closes. Disposing that
 * outer effect releases runtime residency. It does not delete session
 * persistence, team tickets, or team goals. What comes for the session next
 * wakes it through the normal `resolveAgent` resume.
 *
 * Rollback switch: `superagentIdleUnload: false` (or the process env
 * `DSH_SUPERAGENT_IDLE_UNLOAD=0`, which forces the same switch off).
 */
export const IDLE_UNLOAD_ENV = 'DSH_SUPERAGENT_IDLE_UNLOAD';
export const IDLE_UNLOAD_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
/** What the host still does at a session's end holds it for a few seconds more (projection-cache and subprocess timers run up to 5 s): after this its memory can be given back. */
export const IDLE_UNLOAD_SETTLE_MS = 6_000;
/** Upper bound on the resume owed to a wake that waited through a release; a slower one is left to that waiter's own retry. */
export const IDLE_UNLOAD_RESUME_TIMEOUT_MS = 30 * 1000;
/** How long a sweep waits for one unload: what a plugin still does at a session's end may never finish, and the others are due as well. */
export const IDLE_UNLOAD_RELEASE_TIMEOUT_MS = 60 * 1000;
/** How long a seat counts as open in a page after the page last said so. A hidden tab's timers run about once a minute. */
export const OPEN_IN_PAGE_MS = 3 * 60 * 1000;
/** What the host's own list says of each session it has stored, read without loading any, the last used first. */
export async function storedSessions(controller) {
    const host = controller;
    if (typeof host?.list !== 'function')
        throw new Error('this host does not list its sessions');
    const { items } = await host.list({}, AbortSignal.timeout(60_000));
    // `folder`: where it works now, which may be another than the one it began in. `talk`: one a person talks to. A subagent's belongs to another session, and nothing was said yet in a blank one.
    return new Map(items.map(({ sessionId, origin, blank, cwd, projections }) => [String(sessionId), { title: projections?.values?.title, ...(cwd !== undefined ? { workspace: cwd } : {}), folder: projections?.values?.workingDirectory ?? cwd, preset: projections?.values?.agentPreset, choice: projections?.values?.modelSelection?.next, queued: projections?.values?.inbox?.['next-turn'], steered: projections?.values?.inbox?.['next-step'], goal: projections?.values?.goal, talk: origin !== 'subagent' && blank !== true }]));
}
/** The rollback switch. Unset env does not override config; `0`/`false`/`off` forces off. */
export function idleUnloadEnabled(configFlag, env = process.env[IDLE_UNLOAD_ENV]) {
    if (env === '0' || env === 'false' || env === 'off')
        return false;
    return configFlag !== false;
}
/** Last activity is the newest event's own timestamp. Missing time fails closed; creation age is not idle time. */
export function lastActivityMs(events) {
    if (events === undefined || typeof events.length !== 'number' || events.length < 1 || typeof events.at !== 'function')
        return undefined;
    const event = events.at(events.length - 1);
    const time = event !== null && typeof event === 'object' && 'time' in event ? event.time : undefined;
    return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
}
export function unloadBlockers(member, nowMs, thresholdMs) {
    const blocked = [];
    if (!member.loaded)
        blocked.push('not-loaded');
    if (member.archived)
        blocked.push('archived');
    if (member.busy === true)
        blocked.push('busy');
    else if (member.busy !== false)
        blocked.push('busy-unknown');
    if (member.idleSinceMs === undefined || !Number.isFinite(member.idleSinceMs) || member.idleSinceMs > nowMs)
        blocked.push('idle-unknown');
    else if (nowMs - member.idleSinceMs < thresholdMs)
        blocked.push('below-threshold');
    if (member.queues === undefined)
        blocked.push('queue-unknown');
    else if (member.queues.queued > 0 || member.queues.steered > 0)
        blocked.push('queue-non-empty');
    if (member.shellJobsQuiet === false)
        blocked.push('active-shell-jobs');
    else if (member.shellJobsQuiet !== true)
        blocked.push('shell-jobs-unknown');
    if (member.executorBackgroundJobs === true)
        blocked.push('executor-background-jobs');
    else if (member.executorBackgroundJobs !== false)
        blocked.push('executor-jobs-unknown');
    // Its wake slot is held for the whole unload.
    if (member.unloading)
        blocked.push('unloading');
    else if (member.materializing === true)
        blocked.push('materializing');
    else if (member.materializing !== false)
        blocked.push('materializing-unknown');
    if (member.openTickets === undefined)
        blocked.push('tickets-unknown');
    else if (member.openTickets !== 0)
        blocked.push('open-tickets');
    if (member.pendingOutbox === undefined)
        blocked.push('outbox-unknown');
    else if (member.pendingOutbox !== 0)
        blocked.push('pending-outbox');
    if (member.pendingDecisions === undefined)
        blocked.push('decisions-unknown');
    else if (member.pendingDecisions !== 0)
        blocked.push('pending-decisions');
    if (member.subagentRunning)
        blocked.push('subagent-running');
    if (member.armedRelease)
        blocked.push('armed-release');
    if (member.hostingTerminal)
        blocked.push('shared-terminal');
    if (member.openInPage)
        blocked.push('open-in-page');
    if (member.unsettledTasks === true)
        blocked.push('unsettled-tasks');
    else if (member.unsettledTasks !== false)
        blocked.push('tasks-unknown');
    if (member.goalRunning === true)
        blocked.push('goal-active');
    else if (member.goalRunning !== false)
        blocked.push('goal-unknown');
    if (member.wakeRefusal !== undefined)
        blocked.push('wake-' + member.wakeRefusal);
    return blocked;
}
export function findLifecycleDispose(fibers, id, effectSymbol) {
    if (id === '' || id.includes('\n') || id.includes('\r'))
        return { ok: false, reason: 'bad-id' };
    const ownerLabel = 'agentLoop.lifecycle(' + id + ')';
    const scopeLabel = 'agentLoop.scope(' + id + ')';
    const owners = [];
    const scopes = [];
    const seen = new Set();
    for (const fiber of fibers) {
        if (seen.has(fiber))
            continue;
        seen.add(fiber);
        if (typeof fiber.getEffects !== 'function' || fiber._disposables == null || typeof fiber._disposables[Symbol.iterator] !== 'function') {
            return { ok: false, reason: 'lifecycle-unreadable' };
        }
        for (const dispose of fiber._disposables) {
            if (typeof dispose !== 'function')
                continue;
            const label = dispose[effectSymbol]?.label;
            if (label === ownerLabel)
                owners.push(dispose);
            else if (label === scopeLabel)
                scopes.push(dispose);
        }
    }
    const uniqueOwners = [...new Set(owners)];
    const uniqueScopes = [...new Set(scopes)];
    if (uniqueOwners.length !== 1 || uniqueScopes.length !== 1)
        return { ok: false, reason: 'lifecycle-not-unique' };
    const dispose = uniqueOwners[0];
    return { ok: true, dispose: async () => { await dispose(); } };
}
/** Drop one loaded session's runtime. Persistence, tickets and team goals are not deleted. */
export async function releaseIdleRuntime(ctx, symbols, id) {
    const raw = (value) => {
        if (value !== null && typeof value === 'object' && symbols.original in value)
            return value[symbols.original] ?? value;
        return value;
    };
    const loop = raw(ctx.get('agentLoop'));
    const agents = ctx.get('agents');
    const sessions = ctx.get('sessions');
    const controller = raw(ctx.get('sessionController'));
    const fibers = [controller?.ctx?.fiber, raw(controller?.agents)?.ctx?.fiber, raw(controller?.commands)?.ctx?.fiber, loop?.ctx?.fiber, loop?.runtime?.ctx?.fiber].filter((fiber) => fiber != null);
    if (fibers.length === 0)
        return { ok: false, reason: 'lifecycle-unreadable' };
    const agent = agents?.get?.(id);
    if (agent == null)
        return { ok: false, reason: 'not-loaded' };
    if (agent.status !== 'idle')
        return { ok: false, reason: 'busy' };
    const found = findLifecycleDispose(fibers, id, symbols.effect);
    if (!found.ok)
        return found;
    if (agents?.get?.(id) !== agent || agent.status !== 'idle')
        return { ok: false, reason: 'changed' };
    await found.dispose();
    if (agents?.get?.(id) != null || sessions?.get?.(id) != null)
        return { ok: false, reason: 'still-resident' };
    return { ok: true };
}
/**
 * The host keeps the last sessions it read, up to seven whole logs, until it has read as many others: one that was put to sleep
 * stays in memory with them. Lets go of each that is not loaded, except what is just being read.
 * @returns whose they were.
 */
export function dropSessionsRead(ctx, loaded) {
    const persistence = ctx.get('sessionPersistence');
    const query = ctx.get('sessionQuery');
    const dropped = [];
    for (const kept of [persistence?.coldLogMemo, query?._observations?.cache])
        if (kept instanceof Map) {
            for (const [id, read] of kept)
                if (!((read?.refs ?? 0) > 0) && !loaded(id) && kept.delete(id))
                    dropped.push(id);
        }
    return dropped;
}
/**
 * #1488: unload one idle member. The wake slot is held for the whole release, so a wake that
 * arrives meanwhile waits instead of being taken by the disposing agent (a delivery is handed no
 * node then: see `deliverToMember`).
 *
 * The resume is owed to a waiter and to nobody else. `coordinator.holdDuring` runs `resume` only
 * when something actually waited on the slot; with nobody waiting the member stays released. An
 * unconditional resume here reloaded the whole history right after every unload, gave the memory
 * back and appended a session event that restarted the idle clock, so the unload achieved nothing.
 */
export async function releaseMemberRuntime(deps, id) {
    let outcome = { ok: false, reason: 'changed' };
    try {
        await deps.coordinator.holdDuring(id, async () => {
            const before = deps.nodeOf(id);
            if (before === undefined || !deps.isIdle(before))
                return false;
            if (deps.eventsOf(before) < 1) {
                outcome = { ok: false, reason: 'events-unknown' };
                return false;
            }
            const queues = deps.seatQueues(id);
            if (queues === undefined || queues.queued > 0 || queues.steered > 0) {
                outcome = { ok: false, reason: 'queue-non-empty' };
                return false;
            }
            // From here until the teardown returns, the host still answers with the disposing agent and
            // drops its inbox: nothing may be handed to it, whichever path asks.
            deps.unloading.add(id);
            let released;
            try {
                released = await deps.releaseIdleRuntime(id);
            }
            finally {
                deps.unloading.delete(id);
            }
            if (!released.ok) {
                outcome = released;
                return false;
            }
            // Released (the host's registry no longer holds the agent or its session): forget the node.
            deps.forget(id);
            outcome = { ok: true };
            return true;
        }, async (released) => {
            // Reached only when a wake waited on this hold. resolve-or-resume answers with the
            // live agent when nothing was released and resumes the session when the runtime was just
            // unloaded, so a waiter gets a live agent either way.
            // The waiter receives exactly what the resume returned: a live agent, never a placeholder.
            return deps.resume(id);
        });
    }
    catch (error) {
        const cause = String(error?.message ?? error);
        deps.log?.('idle unload of ' + id + ' did not complete: ' + cause);
        // The cause rides along: a caller that only logs the reason still sees why.
        return { ok: false, reason: 'hold-failed', cause };
    }
    return outcome;
}
/**
 * #1488: deliver a turn to a local member. While its runtime is being unloaded the host still
 * answers with the disposing agent and drops its inbox, so no node is handed out then (`nodeOf` is
 * `undefined`) and the delivery takes the cold path: it is refused and the wake is nudged. A refused
 * turn is the team's to send again (only an explicit `false` lets it), so it runs exactly once, on
 * the woken runtime. Nothing is queued here for later: a turn put on the resumed runtime and also
 * refused would run twice.
 */
export function deliverToMember(deps, id, text) {
    const node = deps.nodeOf(id);
    if (node === undefined) {
        deps.wakeForHandover(id);
        return false;
    }
    return deps.deliver(node, text);
}
/** What `work` comes to, or undefined when that takes longer than `ms`. The work itself goes on. */
export function within(work, ms) {
    return Promise.race([work, new Promise(resolve => { setTimeout(() => { resolve(undefined); }, ms).unref(); })]);
}
/** Loading a session takes longer than whoever waits for it does: the host goes on with it. */
export class StillLoading extends Error {
    constructor(waitedMs) { super(`the session was not loaded within ${String(waitedMs / 1000)} s; the host goes on with it`); }
}
/**
 * #1488: the resume owed to a wake that waited through an idle unload. It is bounded:
 * a resume slower than `timeoutMs` rejects, and that waiter's own retry takes the next turn. It is
 * never run to keep a member warm.
 */
export async function resumeReleasedMember(face, id, timeoutMs) {
    if (face === undefined)
        throw new Error('sessionController unavailable');
    const result = await within(face.resolveAgent(id), timeoutMs);
    if (result === undefined)
        throw new StillLoading(timeoutMs);
    if (result.agent === undefined)
        throw new Error(result.error?.message ?? 'resume after idle unload did not return an agent');
    return result.agent;
}
/**
 * Release every session that is due, one after another and each once; one that takes too long is left to itself. All are
 * read again before each release: one takes a while, and what came meanwhile counts. Any probe uncertainty is a skip, not a release.
 * A session is out of reach for as long as its unload lasts: while two do not finish, whatever holds them up, no other is begun.
 */
export async function runIdleUnloadSweep(deps) {
    const unloaded = [];
    /** The sessions this sweep tried, with the reason of one that was refused. */
    const tried = new Map();
    while (deps.enabled()) {
        let members;
        try {
            members = deps.members();
        }
        catch (error) {
            // What was read before says nothing any more.
            deps.awake?.(new Map());
            deps.log?.('idle unload could not read the sessions: ' + String(error));
            break;
        }
        const nowMs = (deps.nowMs ?? Date.now)();
        const why = new Map();
        const held = members.filter(member => member.unloading).length < 2 ? [] : ['unloads-stuck'];
        for (const member of members) {
            if (!member.loaded)
                continue;
            const blockers = unloadBlockers(member, nowMs, deps.thresholdMs), refused = tried.get(member.sessionId);
            why.set(member.sessionId, blockers.length > 0 ? blockers : refused !== undefined ? ['release-' + refused] : held);
        }
        deps.awake?.(why);
        const next = [...why].find(([id, blockers]) => blockers.length === 0 && !tried.has(id))?.[0];
        if (next === undefined)
            break;
        let result;
        try {
            const work = deps.release(next), ended = await within(work, deps.releaseTimeoutMs);
            if (ended === undefined)
                work.then(late => { if (late.ok)
                    deps.log?.('idle unload released ' + next + ' after all'); }, () => { });
            result = ended ?? { ok: false, reason: 'unfinished' };
        }
        catch {
            result = { ok: false, reason: 'failed' };
        }
        tried.set(next, result.ok ? undefined : result.reason ?? 'refused');
        if (result.ok)
            unloaded.push(next);
        deps.log?.(`idle unload ${result.ok ? 'released ' + next : 'refused ' + next + ': ' + tried.get(next)}`);
    }
    return { unloaded };
}
export function readShellJobsQuiet(jobsService, sessionId) {
    if (jobsService == null)
        return true;
    const list = jobsService.list;
    if (typeof list !== 'function')
        return true;
    try {
        return !(list.call(jobsService, sessionId) ?? []).some(job => job.owner === sessionId && (job.status === 'running' || job.status === 'stopping'));
    }
    catch {
        return undefined;
    }
}
export function readGoalPhase(goalsService, agent) {
    if (goalsService == null)
        return 'none';
    const get = goalsService.get;
    if (typeof get !== 'function')
        return 'none';
    if (agent == null)
        return 'unknown';
    try {
        const view = get.call(goalsService, agent);
        if (view == null)
            return 'none';
        const phase = view.phase;
        if (phase === 'active' || phase === 'paused' || phase === 'blocked' || phase === 'complete')
            return phase;
        return 'unknown';
    }
    catch {
        return 'unknown';
    }
}
/**
 * Whether the host goes on with the session's goal by itself, which an unload would end: that a goal is armed is kept in
 * memory only. The goal and its phase are in the session's log, so one that waits for somebody holds nothing.
 */
export function readGoalRunning(goalsService, agent) {
    const phase = readGoalPhase(goalsService, agent);
    if (phase === 'unknown')
        return undefined;
    return phase === 'active' && goalsService.get(agent).activation !== 'disarmed';
}
export function readBusy(agent) {
    if (agent == null || typeof agent !== 'object')
        return undefined;
    try {
        const status = agent.status;
        if (status === 'running')
            return true;
        if (typeof status === 'string' && status !== '')
            return false;
        return undefined;
    }
    catch {
        return undefined;
    }
}
/** What the sweep reads of every joined session. A thrown reader fails the sweep closed (no release). */
export function collectIdleUnloadMembers(deps) {
    const work = new Map(deps.workloads().map(row => [row.sessionId, row]));
    return deps.sessions().map(sessionId => {
        const agent = deps.sessionOf(sessionId), row = work.get(sessionId);
        const loaded = agent != null;
        const lastEventMs = loaded ? lastActivityMs(deps.eventsOf(agent)) : undefined;
        return {
            sessionId,
            loaded,
            archived: deps.archived(sessionId) === true,
            busy: loaded ? readBusy(agent) : undefined,
            idleSinceMs: lastEventMs === undefined ? undefined : Math.max(lastEventMs, deps.loadedAtMs(agent) ?? lastEventMs),
            queues: loaded ? deps.seatQueues(sessionId) : undefined,
            shellJobsQuiet: loaded ? readShellJobsQuiet(deps.jobsService, sessionId) : undefined,
            executorBackgroundJobs: row?.executorBackgroundJobs ?? false,
            materializing: deps.materializing(sessionId),
            unloading: deps.unloading(sessionId),
            openTickets: row?.openTickets ?? 0,
            pendingOutbox: row?.pendingOutbox ?? 0,
            pendingDecisions: row?.pendingDecisions ?? 0,
            unsettledTasks: deps.unsettled(sessionId),
            subagentRunning: deps.subagentRunning(sessionId),
            armedRelease: deps.armedRelease(sessionId),
            hostingTerminal: deps.hostingTerminal?.(sessionId),
            openInPage: deps.openInPage(sessionId),
            goalRunning: loaded ? (deps.goalPickup?.(sessionId) === true ? true : readGoalRunning(deps.goalsService, agent)) : undefined,
            wakeRefusal: deps.wakeRefusal?.(sessionId),
        };
    });
}
