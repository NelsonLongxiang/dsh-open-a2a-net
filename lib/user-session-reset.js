/**
 * A session emptied in place, at its owner's word (#951): the same id goes on with a short account of its last turns.
 * The host's plugin for resets does that. What hangs on the session is seen to here: its schedules stay as they are, what comes
 * for it meanwhile waits, and its model, what it may do, its plan mode, its goal and the words that waited for it are put back.
 * What could not be put back is named, with what it was.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-session-reset
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { TRANSCRIPT_PAGE_CHARS_MAX, within } from "./session-transcript.js";
import { keptKey, shownText, wordsFor } from "./user-session-queue.js";
const reason = (error) => error instanceof Error ? error.message : String(error);
const RUNNING = new Set(['words', 'log', 'back']);
const wordsPart = (key, text, put) => { const { text: was, cut } = within(text, TRANSCRIPT_PAGE_CHARS_MAX); return { what: 'words', was, ...(cut ? { cut } : {}), key, put }; };
/**
 * The sessions as the plugin built them for a reset, which the host did not let go of, with the plugin's words for it: they do not
 * know what was put into their log since. The host goes on with them when this plugin is started anew, from other files too:
 * so they are remembered for the whole process.
 */
const LEFT = globalThis[Symbol.for('dsh-open-a2a-net.left-by-a-reset')] ??= new WeakMap();
export class SessionResets {
    d;
    /** The session the plugin works on at our word, for whatever is asked in the course of it. What it began there and left behind goes on with this: `over` says that it no longer counts. */
    emptying = new AsyncLocalStorage();
    /** The lists of schedules that resets pass over just now: how many do, and how each is made what it was. */
    passed = new Map();
    running = new Map();
    constructor(d) {
        this.d = d;
        for (const [id, last] of d.last)
            if (RUNNING.has(last.step))
                this.note(id, { step: 'failed', error: 'the host stopped before it was over: missing is what hung on the session then and was not seen there since' });
    }
    /** The reset of a session that is under way: what is to wake it waits for this. */
    over(id) { return this.running.get(id); }
    /** Since when a session rests that had been stopped before it was emptied: its new log does not say so. */
    restsSince(id) { return this.d.last.get(id)?.restsSince; }
    /** Whether the plugin is asking what goes on in this session, for a reset of ours: its schedules stay, so they are no obstacle. */
    asks(id) { const part = this.emptying.getStore(); return part?.id === id && part.over !== true; }
    /** Whether a reset left the session so that nothing is to be said to it. */
    shut(id) { return this.d.last.get(id)?.shut === true || this.left(id) !== undefined; }
    /** Why the session that is loaded is not the one to speak to. */
    left(id) { const agent = this.d.agent(id); return agent && LEFT.get(agent); }
    /** Have a session that is `shut` take words again. Throws while it may not. */
    async whole(id) {
        const before = this.d.last.get(id)?.shut === true ? await this.unfinished(id) : undefined, why = before?.error ?? this.left(id);
        if (why !== undefined && (before !== undefined || !await this.d.letGo(id)))
            throw new Error(`nothing is said to the session as a reset left it: ${why}`);
    }
    /** What a reset would do to a session, and whether there can be one now. Changes nothing. */
    async look(id) {
        const { d } = this, told = () => { const last = d.last.get(id); return last === undefined ? {} : { last: this.shut(id) ? { ...last, shut: true } : last }; };
        const not = async ({ code, error, why }) => {
            // What is back is not missing, whatever stands in the way now. Of one that is not loaded that takes its whole log: there it is told as it was.
            if (d.agent(id) !== undefined && (d.last.get(id)?.missing ?? []).length > 0)
                await this.looked(id).catch(() => { });
            return { can: false, code, error, ...(why !== undefined ? { why } : {}), ...told() };
        };
        const before = this.running.has(id) ? undefined : await this.unfinished(id), no = this.obstacle(id) ?? before;
        if (no !== undefined)
            return await not(no);
        const activity = await d.activity(id), plugin = d.plugin();
        if (activity.some(({ kind }) => kind !== 'schedule'))
            return await not(BUSY);
        try {
            // One after the other: for the first the host reads the whole log of a session that is not loaded, and has it for the second.
            const hangs = await this.looked(id), dry = await plugin.sessionResetDryRun(id);
            if (dry.canReset === false)
                throw new Error(String(dry.blockedReason));
            this.known(hangs);
            return {
                can: true, turns: typeof dry.totalTurns === 'number' ? dry.totalTurns : null, ...(typeof dry.messages === 'number' ? { messages: dry.messages } : {}), ...(typeof dry.k === 'number' ? { keeps: dry.k } : {}), queued: d.waiting(id),
                schedules: activity.flatMap(({ items }) => items.map(({ label }) => String(label))),
                ...(hangs.goal !== undefined ? { goal: { objective: hangs.goal.objective, phase: hangs.goal.phase } } : {}), ...(hangs.model !== undefined ? { model: hangs.model } : {}),
                ...(hangs.permission !== undefined ? { permission: hangs.permission } : {}), ...(hangs.plans ? { plan: true } : {}), ...(hangs.stopped ? { stopped: true } : {}), ...told(),
            };
        }
        catch (error) {
            return await not({ code: 'not-resettable', error: reason(error) });
        }
        finally {
            d.afterLook?.(id);
        }
    }
    /** What hangs on it. What is seen there is not missing: a reset that a stop of the host broke off cannot say how far it came, and something may have been put back since. */
    async looked(id) {
        const last = this.d.last.get(id), hangs = await this.hanging(id, true), name = ({ what, was, key }) => key ?? `${what} ${was}`;
        // What another reset did meanwhile is not told by a log that was read before it.
        if (last?.missing === undefined || RUNNING.has(last.step) || this.d.last.get(id) !== last)
            return hangs;
        const { missing } = last, there = new Set([...this.own(hangs), ...this.words(hangs), ...this.keptWords(this.d.kept.of(id))].map(name)), still = missing.filter(part => !there.has(name(part)));
        if (still.length < missing.length)
            this.note(id, { missing: still });
        return hangs;
    }
    /** Throws when the session may do what no named permission says: that could not be put back, and it would go on under other rules. */
    known({ permission }) {
        if (permission !== undefined && !this.d.may(permission))
            throw new Error(`what the session may do is none of the host's named permissions (${permission}): choose one of them for it first`);
    }
    /** An earlier reset of it that is not over, which may have its log elsewhere: that one is ended first, in the plugin's own page. With none, the session is no longer `shut` for that. */
    async unfinished(id) {
        const plugin = this.d.plugin();
        if (typeof plugin === 'string')
            return { code: 'no-reset-plugin', error: plugin };
        const last = this.d.last.get(id), { operations = [], issues = [] } = await plugin.sessionResetRecoveryStatus(id);
        if (operations.length + issues.length > 0)
            return { code: 'unfinished', error: 'an earlier reset is not over, or its record cannot be read' };
        // Unless another one began while that was asked, whose mark it is now.
        if (last?.shut === true && this.d.last.get(id) === last)
            this.note(id, { shut: undefined });
        return undefined;
    }
    /** What stands in the way of a reset, as far as it can be told without reading anything. */
    obstacle(id) {
        const { d } = this, plugin = d.plugin(), agent = d.agent(id);
        if (typeof plugin === 'string')
            return { status: 501, code: 'no-reset-plugin', error: plugin };
        if (this.running.has(id))
            return RESETTING;
        if (d.moving(id) || (agent !== undefined && agent.status !== 'idle'))
            return BUSY;
        const asleep = agent === undefined ? d.mayNotLoad(id) : undefined;
        return asleep === undefined ? undefined : { status: 409, code: 'not-live', ...asleep };
    }
    /**
     * Begin a reset; it goes on by itself, and `last` says how far it is.
     * @param words - what becomes of the words that wait: taken back before it, or put back after it.
     * @param commit - told the number of the operation before anything is done; false when it must not be.
     */
    begin(id, words, commit) {
        const { d } = this, queued = d.waiting(id), no = this.obstacle(id)
            ?? (queued > 0 && words === undefined ? { status: 409, code: 'queued', error: `${String(queued)} words wait for this session: say whether they are dropped or kept` } : undefined);
        if (no !== undefined)
            return no;
        const reset = { ...d.last.get(id), operation: randomUUID(), at: Date.now(), endedAt: undefined, step: 'words', error: undefined };
        if (!commit(reset.operation))
            return { status: 503, code: 'audit', error: 'nothing was reset: the audit line could not be written' };
        d.last.set(id, reset);
        this.running.set(id, this.run(id, words === 'drop').then(() => { this.note(id, { step: 'done' }); }, (error) => {
            this.note(id, { step: 'failed', error: reason(error) });
            d.warn(`a2a: the reset ${reset.operation} of a session failed: ${reason(error)}`);
        }).finally(() => {
            this.running.delete(id);
            void this.remind(id).catch((error) => { d.warn(`a2a: the host was not asked for the reminders that came due during a reset: ${reason(error)}`); });
        }));
        return reset;
    }
    note(id, more) {
        const { last } = this.d;
        last.set(id, { ...last.get(id), ...more, ...(more.step === 'done' || more.step === 'failed' ? { endedAt: Date.now() } : {}) });
    }
    async run(id, drop) {
        const { d } = this, plugin = d.plugin(), inbox = d.agent(id)?.inbox;
        // What is not wanted is what waits at this moment: whatever comes from here on is new.
        const unwanted = drop ? { kept: d.kept.of(id), queued: inbox && new Set([...inbox.nextStep, ...inbox.nextTurn].map(message => String(message.id))) } : undefined;
        await d.alone(id, async () => {
            try {
                const before = await this.unfinished(id);
                if (before !== undefined)
                    throw new Error(before.error);
                const found = await this.hanging(id, false);
                this.known(found);
                const hangs = unwanted === undefined ? found : await this.takeBack(id, found, unwanted), was = d.agent(id), kept = d.kept.of(id), waited = this.words(hangs);
                let earlier = d.last.get(id)?.missing ?? [], parts = [...this.own(hangs), ...waited];
                const missing = () => { this.note(id, { missing: [...earlier, ...parts.map(({ put, ...part }) => part)] }); };
                const rests = () => ({ restsSince: hangs.stopped ? Date.now() : undefined });
                // Until it is known what the session is now, nobody says anything to it: not after a stop of the host either.
                this.note(id, { step: 'log', shut: true, ...rests() });
                missing();
                const { failed, stays } = await this.unseen(id, () => this.empty(plugin, id, rests));
                this.note(id, { shut: undefined });
                if (failed === undefined) {
                    // It gets these from here, or they are named: nothing of before is said to it later by itself.
                    earlier = [];
                    parts = [...parts, ...this.keptWords(kept)];
                    missing();
                    for (const word of kept)
                        d.kept.drop(id, other => other === word);
                    const built = d.agent(id);
                    if (stays !== undefined && built !== undefined)
                        LEFT.set(built, stays);
                    await this.whole(id);
                }
                else {
                    // The log is as it was, with all that is in it. What waited is lost with the runtime, and a goal does not go on by itself; with the same runtime nothing is.
                    parts = was !== undefined && d.agent(id) === was ? [] : [...this.goesOn(hangs), ...waited];
                    missing();
                }
                const agent = parts.length === 0 ? undefined : await d.load(id).catch((error) => { throw failed === undefined ? error : new Error(`${reason(failed.error)}; and it could not be loaded again: ${reason(error)}`); });
                if (agent !== undefined)
                    for (const part of parts)
                        try {
                            // It is set to work under the rules it had, or not at all.
                            if ((part.what === 'goal' || part.what === 'words') && parts.some(({ what }) => what === 'permission' || what === 'plan'))
                                throw new Error('the session would do it under other rules than it had');
                            await part.put(agent);
                            parts = parts.filter(other => other !== part);
                            missing();
                        }
                        catch (error) {
                            part.why = reason(error);
                        }
                missing();
                if (failed !== undefined)
                    throw failed.error;
            }
            finally {
                d.afterLook?.(id);
            }
        });
    }
    /** Take back what is not wanted, but for the words of a ticket. @returns what still hangs on the session. */
    async takeBack(id, hangs, { kept, queued }) {
        const { d } = this, gone = new Set(), stays = ({ id: key }) => !gone.has(key), waited = ({ id: key }) => queued?.has(key) !== false;
        const waits = wordsFor({ agent: () => undefined, stored: () => ({ nextStep: hangs.nextStep.filter(waited), nextTurn: hangs.nextTurn.filter(waited) }), kept: () => kept }, id) ?? [];
        // The last ones, those kept here, go first: a session that is loaded for one of the others is to be told them.
        for (const words of [...waits].reverse())
            if (words.ticket === undefined) {
                await d.takeBack(id, words);
                gone.add(words.key);
            }
        return { ...hangs, nextStep: hangs.nextStep.filter(stays), nextTurn: hangs.nextTurn.filter(stays) };
    }
    /**
     * Have the plugin do its part, told of none of the session's schedules: neither by what goes on there (`asks`) nor by the host's list of them.
     * An older one takes any for an obstacle. From 0.13.10 on it would stop them all and start them anew: their next times would be counted from then.
     */
    async unseen(id, work) {
        const part = { id }, host = this.d.schedules(), list = host && (this.passed.get(host) ?? this.passOver(host));
        if (list !== undefined)
            list.by++;
        try {
            return await this.emptying.run(part, work);
        }
        finally {
            part.over = true;
            if (list !== undefined && --list.by === 0) {
                this.passed.delete(host);
                list.undo();
            }
        }
    }
    /** Has the host's list of schedules leave out those of a session for the plugin that resets it, and for nobody else. */
    passOver(host) {
        const { catalog } = host, own = Object.hasOwn(host, 'catalog');
        const passes = async (...asked) => (await catalog.apply(host, [...asked])).filter(({ target }) => !this.asks(String(target?.sessionId)));
        host.catalog = passes;
        // Unless somebody has laid another one over it since, which goes on with this one: that passes over nothing by then.
        const list = { by: 0, undo: () => { if (host.catalog !== passes)
                return; if (own)
                host.catalog = catalog;
            else
                delete host.catalog; } };
        this.passed.set(host, list);
        return list;
    }
    /**
     * Have the host give a reminder that came due during the reset. It was refused, and is tried again when the host next looks at its schedules,
     * which may take until another one is due: it looks at once when one is changed, here to the title it has. Whoever has changed it since did the same.
     */
    async remind(id) {
        const host = this.d.schedules(), due = (await host?.catalog())?.find(({ target, status, scheduledAt }) => target?.sessionId === id && status === 'active' && Date.parse(String(scheduledAt)) <= Date.now());
        if (due !== undefined)
            await host.edit({ id: due.id, action: 'update', expectedUpdatedAt: due.updatedAt ?? null, patch: { title: due.title } }, id);
    }
    /** Have the plugin empty the log. @returns `failed` when it could not and the log is as it was; `stays` when the host did not let go of the session as it was built for this. Throws when there is no saying what the session is now. */
    async empty(plugin, id, rests) {
        const asked = { sessionId: id, confirmShortId: id.slice(8, 16) };
        let done;
        try {
            done = await plugin.sessionResetExecute(asked);
        }
        catch (error) {
            // It puts the log back by itself, or leaves that to be asked for.
            const { operations = [] } = await plugin.sessionResetRecoveryStatus(id);
            for (const { operationId } of operations)
                await plugin.sessionResetResume({ ...asked, operationId });
            return { failed: { error: operations.length > 0 ? new Error(`it did not go through, and the log was put back as it was (operation ${operations[0].operationId} of the reset plugin)`) : error } };
        }
        this.d.emptied(id);
        this.note(id, { step: 'back', backup: String(done.forkId), backupCut: done.backupTrimmedToSeq !== undefined || undefined, backupDeleted: done.backupDeleted === true || undefined, ...rests() });
        return done.releaseWarning !== undefined ? { stays: String(done.releaseWarning) } : {};
    }
    async hanging(id, allowCache = false) {
        const agent = this.d.agent(id), { goal, modelSelection, inbox, permissions, plan, stopped } = await this.d.projections(id, { allowCache });
        return {
            // A switch of the plan mode that is still to come counts as made. A goal that was reached is over.
            model: modelSelection?.next ?? undefined, permission: permissions?.currentValue, plans: plan?.active !== plan?.pending, goal: goal?.goal?.phase === 'complete' ? undefined : goal?.goal, armed: agent !== undefined && this.d.goals()?.get(agent)?.activation === 'armed',
            stopped: stopped === true, nextTurn: inbox?.['next-turn'] ?? [], nextStep: inbox?.['next-step'] ?? [],
        };
    }
    /** The session's model, the rules it works under, and its goal. */
    own({ model, permission, plans, goal, armed }) {
        const { d } = this;
        return [
            ...(model === undefined ? [] : [{ what: 'model', was: [model.provider, model.model, model.reasoningEffort].filter(Boolean).join(' '), put: async (agent) => {
                        await d.hasModel(model);
                        agent.model.select(model);
                        const now = agent.model.current();
                        if (now.provider !== model.provider || now.model !== model.model)
                            throw new Error('the host kept another one');
                    } }]),
            ...(permission === undefined ? [] : [{ what: 'permission', was: permission, put: (agent) => { d.permit(agent, permission); } }]),
            ...(plans ? [{ what: 'plan', was: 'on', put: (agent) => d.plan(agent) }] : []),
            ...(goal === undefined ? [] : [{ what: 'goal', was: `${goal.objective} (${goal.phase})`, put: (agent) => {
                        const goals = d.goals();
                        if (goals === undefined)
                            throw new Error('the host has no goals now');
                        const { id, revision } = goals.create(agent, { objective: goal.objective, maxGoalRounds: goal.maxGoalRounds });
                        if (goal.phase === 'paused')
                            goals.pause(agent, { id, revision });
                        else if (goal.phase === 'blocked')
                            goals.block(agent, { id, revision }, goal.blockedReason);
                        else if (!armed)
                            goals.disarm(agent);
                        if (goals.get(agent)?.phase !== goal.phase)
                            throw new Error('the host has it in another phase');
                    } }]),
        ];
    }
    /** Its goal, where the log still has it: loading a session has none go on by itself. */
    goesOn({ goal, armed }) {
        return goal === undefined || !armed ? [] : [{ what: 'goal', was: `${goal.objective} (${goal.phase})`, put: agent => {
                    const goals = this.d.goals(), now = goals?.get(agent);
                    if (goals === undefined || now === undefined)
                        throw new Error('the host does not have it now');
                    goals.resume(agent, { id: now.id, revision: now.revision });
                } }];
    }
    /** The words that waited, in the order the session would have had them. */
    words({ nextStep, nextTurn }) {
        const waits = (agent, { id }) => [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(message => message.id === id);
        const part = (put) => (message) => wordsPart(message.id, shownText(message), agent => waits(agent, message) || put(agent, message));
        return [...nextStep.map(part((agent, message) => agent.inject(message))), ...nextTurn.map(part((agent, message) => agent.followup(message)))];
    }
    /** What was said to it while it slept: it would have had these after what its log holds. */
    keptWords(kept) {
        return kept.map(word => wordsPart(keptKey(word), typeof word === 'string' ? word : shownText({ ...word }), agent => this.d.say(agent, word)));
    }
}
const BUSY = { status: 409, code: 'busy', error: 'the session is at work: only an idle one is reset' };
const RESETTING = { status: 409, code: 'resetting', error: 'a reset of this session is under way' };
