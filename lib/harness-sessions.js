/**
 * Unified request/response shapes and ordered, deduplicated executor for A2A-NET managed ACP sessions (local or remote).
 * @module @nelsonlongxiang/dsh-open-a2a-net/harness-sessions
 */
import { posix, win32 } from 'node:path';
import { AcpRefusal } from "./acp-sessions.js";
import { letIn, REPORTED_ID_SHAPE } from "./machine-reports.js";
import { agentIn, OWNER_REQUEST_ID, readSpeaker } from "./superagent/host/owner-delegate-scope.js";
import { cleanSessionName } from "./session-name.js";
import { readModelNow, readModels } from "./user-session-model.js";
const FROM = { model: 'next', effort: 'turn' };
const HARNESS_SHAPE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FOLDER_MAX = 1024;
const SHORT_MAX = 200;
const ASK_TEXT_MAX = 4_000;
export const ASK_LIST_MAX = 8;
export const ASK_CHANGES_CHARS_MAX = 8_000;
const ASK_CHANGES_MAX = 10;
const ASK_OPTIONS_MAX = 10;
const SEEN_MAX = 200;
/** An answer in the owner's own words, and the questions one ask can hold. */
const WORDS_MAX = 16_000, QUESTIONS_MAX = 16;
const isRecord = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isShort = (v) => typeof v === 'string' && v.length >= 1 && v.length <= SHORT_MAX;
const isWords = (v) => typeof v === 'string' && v.length >= 1 && v.length <= WORDS_MAX;
const isFolder = (v) => typeof v === 'string' && v.length > 0 && v.length <= FOLDER_MAX && !v.includes('\0') && (posix.isAbsolute(v) || win32.isAbsolute(v));
const isName = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= SHORT_MAX && !/[\r\n]/.test(v);
/** Undefined when it is none. */
const sinceIn = (v) => isRecord(v) && isFiniteNum(v.at) ? { at: v.at, ...(isName(v.by) ? { by: v.by } : {}) } : undefined;
const cutStr = (s, max) => s.length > max ? { text: s.slice(0, max), cut: true } : { text: s, cut: false };
/** Does what is asked, in the order it is asked. The same `request` once more gets the first one's answer, also while that is under way. */
export class SessionsDoer {
    sessions;
    log;
    asked;
    stops;
    renames;
    recalls;
    models;
    lets;
    seen = new Map();
    /**
     * @param asked - hands over an answer to what a session in a window asks its user.
     * @param stops - ends the turn of a session that A2A-NET did not open.
     * @param models - says what a session can run on, or gives it the model that is `asked` for.
     * @param lets - opens a session to an agent, or without `opens` closes it to that one.
     */
    constructor(sessions, log, asked, stops, renames, recalls, models, lets) {
        this.sessions = sessions;
        this.log = log;
        this.asked = asked;
        this.stops = stops;
        this.renames = renames;
        this.recalls = recalls;
        this.models = models;
        this.lets = lets;
    }
    do(what, request) {
        if (what.do === 'recall' || what.do === 'models' || (what.do === 'lets' && !what.on))
            return this.exec(what, request);
        const fingerprint = request !== undefined ? JSON.stringify(what) : '';
        if (request !== undefined) {
            const hit = this.seen.get(request);
            if (hit !== undefined) {
                if (hit.fingerprint !== fingerprint) {
                    return Promise.resolve({ ok: false, code: 'request-id-conflict' });
                }
                return hit.promise;
            }
        }
        const pending = this.exec(what, request);
        if (request !== undefined) {
            this.seen.set(request, { fingerprint, promise: pending });
            if (this.seen.size > SEEN_MAX) {
                const oldest = this.seen.keys().next().value;
                if (oldest !== undefined)
                    this.seen.delete(oldest);
            }
            // Failed outcomes are not permanently cached so the caller can retry once the underlying condition clears. What was begun without its end being seen
            // is no such failure: a stop that is asked for twice might end the turn after.
            const dropIfFailed = (did) => {
                if (did?.ok !== true && did?.code.endsWith('-unconfirmed') !== true && this.seen.get(request)?.promise === pending)
                    this.seen.delete(request);
            };
            pending.then(dropIfFailed, () => dropIfFailed(undefined));
        }
        return pending;
    }
    exec(what, request) {
        const fail = (err) => {
            if (err instanceof AcpRefusal) {
                this.log.warn('harness session %s refused (%s): %s', what.do, err.code, err.message);
                return { ok: false, code: err.code };
            }
            this.log.warn('harness session %s failed: %s', what.do, err instanceof Error ? err.message : String(err));
            return { ok: false, code: 'failed' };
        };
        const { sessions } = this;
        try {
            if (what.do === 'answer' && what.answers !== undefined)
                return this.asked?.(what.session, what.key, what.answers).catch(fail) ?? Promise.resolve({ ok: false, code: 'gone' });
            if (what.do === 'rename')
                return this.renames?.(what.session, what.name, what.speaker, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' });
            if (what.do === 'recall')
                return this.recalls?.(what.session, what.said, what.speaker, what.by, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'no-recall', why: 'older' });
            if (what.do === 'models')
                return this.models?.(what.session).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' });
            if (what.do === 'model')
                return this.models?.(what.session, { model: what.model, ...(what.effort !== undefined ? { effort: what.effort } : {}) }, what.speaker, request).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' });
            if (what.do === 'lets')
                return this.lets?.(what.session, what.agent, what.on ? { by: what.by, browser: what.browser } : undefined).catch(fail) ?? Promise.resolve({ ok: false, code: 'older' });
            if (what.do === 'stop' && this.stops !== undefined && sessions?.list().some(({ id }) => id === what.session) !== true)
                return this.stops(what.session, request).catch(fail);
            if (sessions === undefined)
                return Promise.resolve({ ok: false, code: 'unknown-session' });
            switch (what.do) {
                case 'open':
                    return sessions.open({
                        harness: what.harness, asksFirst: what.asksFirst,
                        ...(what.by !== undefined ? { by: what.by } : {}),
                        ...(what.session !== undefined ? { session: what.session } : {}),
                        ...(what.folder !== undefined ? { folder: what.folder } : {}),
                        ...(what.name !== undefined ? { name: what.name } : {}),
                        ...(what.model !== undefined ? { model: what.model } : {}),
                        ...(what.effort !== undefined ? { effort: what.effort } : {}),
                        ...(request !== undefined ? { request } : {}),
                    }).then(id => {
                        const folder = what.session !== undefined ? sessions.list().find(s => s.id === id)?.folder : undefined;
                        return { ok: true, id, ...(folder !== undefined ? { folder } : {}) };
                    }, fail);
                case 'asks':
                    return Promise.resolve({ ok: true, ...sessions.asks(what.session, what.asksFirst, what.speaker.name) });
                case 'stop':
                    return sessions.stop(what.session).then(stopped => ({ ok: true, stopped }), fail);
                case 'answer':
                    return Promise.resolve(sessions.answer(what.session, what.key, what.option) ? { ok: true, taken: true } : { ok: false, code: 'gone' });
            }
        }
        catch (err) {
            return Promise.resolve(fail(err));
        }
    }
}
/** Built anew from the known fields; undefined when it is not one. */
export function readDoes(value) {
    if (!isRecord(value) || typeof value.do !== 'string')
        return undefined;
    switch (value.do) {
        case 'open': {
            if (typeof value.harness !== 'string' || !HARNESS_SHAPE.test(value.harness))
                return undefined;
            if (typeof value.asksFirst !== 'boolean')
                return undefined;
            const hasSession = value.session !== undefined;
            if (hasSession && (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session) || !value.session.startsWith(`${value.harness}:`)))
                return undefined;
            if (!hasSession && !isFolder(value.folder))
                return undefined;
            if (hasSession && value.folder !== undefined && !isFolder(value.folder))
                return undefined;
            if (value.name !== undefined && !isName(value.name))
                return undefined;
            if (value.model !== undefined && !isShort(value.model))
                return undefined;
            if (value.effort !== undefined && !isShort(value.effort))
                return undefined;
            return {
                do: 'open', harness: value.harness, asksFirst: value.asksFirst,
                ...(isName(value.by) ? { by: value.by } : {}),
                ...(hasSession ? { session: value.session } : {}),
                ...(value.folder !== undefined ? { folder: value.folder } : {}),
                ...(value.name !== undefined ? { name: value.name } : {}),
                ...(value.model !== undefined ? { model: value.model } : {}),
                ...(value.effort !== undefined ? { effort: value.effort } : {}),
            };
        }
        case 'stop':
        case 'models':
            if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session))
                return undefined;
            return { do: value.do, session: value.session };
        case 'model': {
            const speaker = readSpeaker(value.speaker), { session, model, effort } = value;
            if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || !isName(model) || (effort !== undefined && !isName(effort)) || speaker?.kind !== 'owner' || speaker.via !== undefined)
                return undefined;
            return { do: 'model', session, model, ...(effort !== undefined ? { effort } : {}), speaker };
        }
        case 'asks': {
            const { session, asksFirst } = value, speaker = readSpeaker(value.speaker);
            if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || typeof asksFirst !== 'boolean' || speaker?.kind !== 'owner' || speaker.via !== undefined)
                return undefined;
            return { do: 'asks', session, asksFirst, speaker };
        }
        case 'rename': {
            if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session))
                return undefined;
            const name = cleanSessionName(value.name), speaker = readSpeaker(value.speaker);
            if (name === undefined || speaker?.kind !== 'owner' || speaker.via !== undefined)
                return undefined;
            return { do: 'rename', session: value.session, name, speaker };
        }
        case 'recall': {
            if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session))
                return undefined;
            const said = typeof value.said === 'string' && OWNER_REQUEST_ID.test(value.said) ? value.said : undefined;
            const speaker = readSpeaker(value.speaker), one = speaker?.kind === 'owner' ? speaker.via === undefined : speaker?.kind === 'agent' && speaker.id !== undefined;
            if (said === undefined || !speaker || !one)
                return undefined;
            const by = typeof value.by === 'string' && value.by.length <= 128 ? value.by : undefined;
            return { do: 'recall', session: value.session, said, speaker, ...(by !== undefined ? { by } : {}) };
        }
        case 'lets': {
            const { session, on, by } = value, asked = isRecord(value.agent) ? value.agent : {}, agent = agentIn(on === true ? asked : { id: asked.id, name: '-' }), speaker = readSpeaker(value.speaker);
            if (typeof session !== 'string' || !REPORTED_ID_SHAPE.test(session) || agent === null)
                return undefined;
            if (on === false)
                return { do: 'lets', session, agent: { id: agent.id }, on };
            return on === true && isShort(by) && speaker?.kind === 'owner' && speaker.via === undefined ? { do: 'lets', session, agent, on, by, speaker } : undefined;
        }
        case 'answer': {
            if (typeof value.session !== 'string' || !REPORTED_ID_SHAPE.test(value.session) || !isShort(value.key))
                return undefined;
            const { session, key } = value;
            if (value.option !== undefined)
                return isShort(value.option) ? { do: 'answer', session, key, option: value.option } : undefined;
            const rows = Array.isArray(value.answers) ? value.answers : [], answers = rows.flatMap(row => isRecord(row) && isShort(row.id) && Array.isArray(row.selected) && row.selected.every(isWords) &&
                (row.custom === undefined || isWords(row.custom)) ? [{ id: row.id, selected: [...row.selected], ...(row.custom !== undefined ? { custom: row.custom } : {}) }] : []);
            return rows.length === 0 || rows.length > QUESTIONS_MAX || answers.length !== rows.length ? undefined : { do: 'answer', session, key, answers };
        }
        default:
            return undefined;
    }
}
export function readDid(what, value) {
    if (!isRecord(value) || typeof value.ok !== 'boolean')
        return undefined;
    if (!value.ok) {
        if (typeof value.code !== 'string' || !value.code || value.code.length > 64)
            return undefined;
        const confirm = typeof value.confirm === 'string' && /^[A-Z]{4}$/.test(value.confirm) ? value.confirm : undefined, why = isShort(value.why) ? value.why : undefined;
        return { ok: false, code: value.code, ...(confirm !== undefined ? { confirm } : {}), ...(why !== undefined ? { why } : {}), ...(what.do === 'model' && Array.isArray(value.models) ? { models: readModels(value.models) } : {}) };
    }
    switch (what.do) {
        case 'open': {
            if (typeof value.id !== 'string' || !REPORTED_ID_SHAPE.test(value.id))
                return undefined;
            const folder = isFolder(value.folder) ? value.folder : undefined;
            return { ok: true, id: value.id, ...(folder !== undefined ? { folder } : {}) };
        }
        case 'asks': {
            const since = sinceIn(value);
            return since === undefined || value.asksFirst !== what.asksFirst ? undefined : { ok: true, asksFirst: what.asksFirst, ...since };
        }
        case 'stop':
            if (typeof value.stopped !== 'boolean')
                return undefined;
            if (!value.stopped)
                return { ok: true, stopped: false, ...(value.why === 'helpers' ? { why: value.why } : {}) };
            return { ok: true, stopped: true, ...(value.command === 'ended' || value.command === 'goes-on' ? { command: value.command } : {}), ...(value.resumed === true ? { resumed: true } : {}) };
        case 'answer':
            return typeof value.taken === 'boolean' ? { ok: true, taken: value.taken, ...(!value.taken && (value.until === 'step' || value.until === 'turn') ? { until: value.until } : {}) } : undefined;
        case 'rename': {
            const name = cleanSessionName(value.name);
            if (name === undefined || (value.shows !== 'now' && value.shows !== 'reopen'))
                return undefined;
            return { ok: true, name, shows: value.shows };
        }
        case 'recall': {
            if (typeof value.recalled !== 'boolean')
                return undefined;
            if (value.recalled)
                return { ok: true, recalled: true, ...(value.replayed === true ? { replayed: true } : {}) };
            return value.why === 'read' || value.why === 'gone' ? { ok: true, recalled: false, why: value.why } : undefined;
        }
        case 'models': {
            const current = readModelNow(value.current);
            return Array.isArray(value.models) ? { ok: true, ...(current !== undefined ? { current } : {}), models: readModels(value.models) } : undefined;
        }
        case 'model': {
            const was = readModelNow(value.was), current = readModelNow(value.current);
            return current === undefined ? undefined : { ok: true, ...(was !== undefined ? { was } : {}), current, ...(isRecord(value.from) ? { from: FROM } : {}) };
        }
        case 'lets': {
            const words = (list) => (Array.isArray(list) ? list : []).filter((one) => typeof one === 'string' && OWNER_REQUEST_ID.test(one));
            return Array.isArray(value.opened) ? { ok: true, opened: value.opened.flatMap(one => letIn(one) ?? []), back: words(value.back), going: words(value.going) } : undefined;
        }
    }
}
function buildRowAsk(ask) {
    const key = ask.key, at = ask.at, kind = ask.kind, title = ask.title;
    if (typeof key !== 'string' || !key || !isFiniteNum(at) || typeof kind !== 'string' || typeof title !== 'string')
        return undefined;
    const head = cutStr(title, SHORT_MAX);
    let cut = ask.cut === true || head.cut;
    let command;
    if (ask.command !== undefined) {
        if (typeof ask.command !== 'string')
            return undefined;
        const c = cutStr(ask.command, ASK_TEXT_MAX);
        command = c.text;
        if (c.cut)
            cut = true;
    }
    let changes;
    if (ask.changes !== undefined) {
        if (!Array.isArray(ask.changes))
            return undefined;
        if (ask.changes.length > ASK_CHANGES_MAX)
            cut = true;
        changes = [];
        let budget = Math.max(0, ASK_CHANGES_CHARS_MAX - (command?.length ?? 0));
        for (const raw of ask.changes.slice(0, ASK_CHANGES_MAX)) {
            if (!isRecord(raw) || typeof raw.path !== 'string' || typeof raw.after !== 'string')
                return undefined;
            if (raw.before !== undefined && typeof raw.before !== 'string')
                return undefined;
            let cCut = raw.cut === true;
            let before;
            if (raw.before !== undefined) {
                const bLim = Math.min(ASK_TEXT_MAX, budget);
                const b = cutStr(raw.before, bLim);
                before = b.text;
                budget -= b.text.length;
                if (b.cut) {
                    cCut = true;
                    cut = true;
                }
            }
            const aLim = Math.min(ASK_TEXT_MAX, budget);
            const a = cutStr(raw.after, aLim);
            budget -= a.text.length;
            if (a.cut) {
                cCut = true;
                cut = true;
            }
            changes.push({ path: raw.path, ...(before !== undefined ? { before } : {}), after: a.text, ...(cCut ? { cut: true } : {}) });
        }
    }
    if (!Array.isArray(ask.options))
        return undefined;
    if (ask.options.length > ASK_OPTIONS_MAX)
        cut = true;
    const options = [];
    for (const raw of ask.options.slice(0, ASK_OPTIONS_MAX)) {
        if (!isRecord(raw) || !isShort(raw.key) || typeof raw.kind !== 'string' || typeof raw.name !== 'string')
            return undefined;
        options.push({ key: raw.key, kind: cutStr(raw.kind, SHORT_MAX).text, name: cutStr(raw.name, SHORT_MAX).text });
    }
    return {
        key, at, kind, title: head.text,
        ...(command !== undefined ? { command } : {}),
        ...(changes !== undefined && changes.length > 0 ? { changes } : {}),
        ...(cut ? { cut: true } : {}),
        options,
    };
}
export function heldRow(session) {
    const asks = session.asks.length > 0 ? session.asks.slice(0, ASK_LIST_MAX).map(a => buildRowAsk(a)).filter(Boolean) : undefined;
    return {
        folder: session.folder,
        asksFirst: session.asksFirst,
        ...(session.asksSince !== undefined ? { asksSince: session.asksSince } : {}),
        ...(session.waits.length > 0 ? { queued: session.waits.length } : {}),
        ...(asks && asks.length > 0 ? { asks } : {}),
    };
}
export function readHeldRow(value) {
    if (!isRecord(value))
        return undefined;
    if (!isFolder(value.folder) || typeof value.asksFirst !== 'boolean')
        return undefined;
    const asksSince = sinceIn(value.asksSince);
    let queued;
    if (value.queued !== undefined) {
        if (typeof value.queued !== 'number' || !Number.isInteger(value.queued) || value.queued < 0)
            return undefined;
        if (value.queued > 0)
            queued = value.queued;
    }
    let asks;
    if (value.asks !== undefined) {
        if (!Array.isArray(value.asks))
            return undefined;
        asks = [];
        for (const raw of value.asks.slice(0, ASK_LIST_MAX)) {
            if (!isRecord(raw))
                return undefined;
            const built = buildRowAsk(raw);
            if (!built)
                return undefined;
            asks.push(built);
        }
        if (asks.length === 0)
            asks = undefined;
    }
    return {
        folder: value.folder,
        asksFirst: value.asksFirst,
        ...(asksSince !== undefined ? { asksSince } : {}),
        ...(queued !== undefined ? { queued } : {}),
        ...(asks !== undefined ? { asks } : {}),
    };
}
