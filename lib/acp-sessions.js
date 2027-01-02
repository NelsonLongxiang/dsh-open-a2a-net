/**
 * Machine-local ACP sessions for Antigravity and Claude Code: opens, talks, queues, pauses for consent, switches models, and resumes.
 * @module @nelsonlongxiang/dsh-open-a2a-net/acp-sessions
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ACP_HARNESSES } from "./acp-harnesses.js";
import { AcpProcess, AcpRpcError, clip } from "./acp-process.js";
import { DEFAULT_CLOSED_PROBE, safeRawId } from "./closed-sessions.js";
import { PICTURE_EXPIRED_NOTE } from "./session-pictures.js";
import { SessionFile } from "./session-file.js";
import { unattended } from "./unattended.js";
export class AcpRefusal extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'AcpRefusal';
    }
}
const STOP_MS = 10_000, CLOSE_MS = 5_000, SAID_CAP = 2_000, RESUME_STALE_MS = 3_600_000, MOST_OF_AGENT = 50;
const INIT = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'a2a-net', version: '0.1.0' } };
const endingByDir = new Map();
const optOf = (opts, cat) => opts?.find(o => o.category === cat);
const msgOf = (err) => err instanceof Error ? err.message : String(err);
const isDir = (p) => { try {
    return statSync(p).isDirectory();
}
catch {
    return false;
} };
const rawIdOf = (id, harness) => id.slice(harness.length + 1);
/** A number among those that were read: an agent's with who that is, as nobody is told of another's. */
const readAs = (said, agent) => agent === undefined ? said : `${agent} ${said}`;
/** What waits, in the order in which it goes in: the owner's words before those of agents, and otherwise as they came. */
const inOrder = (waits) => [false, true].flatMap(agents => waits.filter(word => (word.agent !== undefined) === agents));
function isStored(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const r = value;
    if (typeof r.harness !== 'string' || !r.harness || typeof r.folder !== 'string' || !r.folder || typeof r.cliHome !== 'string' || !r.cliHome)
        return false;
    if (typeof r.name !== 'string' || typeof r.asksFirst !== 'boolean' || typeof r.mtimeMs !== 'number' || !Number.isFinite(r.mtimeMs))
        return false;
    if (!Array.isArray(r.waits))
        return false;
    for (const w of r.waits) {
        if (!w || typeof w !== 'object' || Array.isArray(w))
            return false;
        const wi = w;
        if (typeof wi.key !== 'string' || typeof wi.text !== 'string' || typeof wi.at !== 'number' || !Number.isFinite(wi.at))
            return false;
        if (wi.images !== undefined) {
            if (!Array.isArray(wi.images) || !wi.images.every(img => img && typeof img === 'object' && typeof img.path === 'string' && typeof img.type === 'string'))
                return false;
        }
    }
    if (r.said !== undefined) {
        if (!r.said || typeof r.said !== 'object' || Array.isArray(r.said))
            return false;
        const s = r.said;
        if (typeof s.text !== 'string' || typeof s.at !== 'number' || !Number.isFinite(s.at))
            return false;
    }
    if (r.pgid !== undefined && (typeof r.pgid !== 'number' || !Number.isFinite(r.pgid)))
        return false;
    if (r.model !== undefined && typeof r.model !== 'string')
        return false;
    if (r.request !== undefined && typeof r.request !== 'string')
        return false;
    if (r.effort !== undefined && typeof r.effort !== 'string')
        return false;
    if (r.customName !== undefined && typeof r.customName !== 'boolean')
        return false;
    if (r.adopted !== undefined && r.adopted !== true)
        return false;
    if (r.stoppedByHuman !== undefined && typeof r.stoppedByHuman !== 'boolean')
        return false;
    if (r.left !== undefined && !['error', 'exited'].includes(r.left?.why))
        return false;
    return true;
}
function parseConfigOptions(raw) {
    const out = [];
    for (const item of Array.isArray(raw) ? raw : []) {
        const o = item && typeof item === 'object' ? item : undefined;
        if (!o || typeof o.id !== 'string' || !o.id)
            continue;
        const options = [];
        const collect = (list) => {
            for (const entry of Array.isArray(list) ? list : []) {
                const e = entry && typeof entry === 'object' ? entry : undefined;
                if (!e)
                    continue;
                if (Array.isArray(e.options)) {
                    collect(e.options);
                    continue;
                }
                if (typeof e.value === 'string')
                    options.push({ value: e.value, name: typeof e.name === 'string' ? e.name : e.value, ...(typeof e.description === 'string' ? { description: e.description } : {}) });
            }
        };
        collect(o.options);
        out.push({ id: o.id, ...(typeof o.category === 'string' ? { category: o.category } : {}), ...(typeof o.currentValue === 'string' ? { currentValue: o.currentValue } : {}), options });
    }
    return out;
}
function currentChoices(opts) {
    const m = optOf(opts, 'model'), e = optOf(opts, 'thought_level');
    return { ...(m?.currentValue !== undefined ? { model: m.currentValue } : {}), ...(e?.currentValue !== undefined ? { effort: e.currentValue } : {}) };
}
function parseAsk(key, at, params) {
    const p = (params && typeof params === 'object' ? params : {});
    const tc = (p.toolCall && typeof p.toolCall === 'object' ? p.toolCall : {});
    const input = (tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {});
    const command = typeof input.command === 'string' ? input.command : typeof input.CommandLine === 'string' ? input.CommandLine : typeof input.commandLine === 'string' ? input.commandLine : typeof input.cmd === 'string' ? input.cmd : undefined;
    const changes = [];
    for (const item of Array.isArray(tc.content) ? tc.content : []) {
        const c = item && typeof item === 'object' ? item : undefined;
        if (c?.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string')
            changes.push({ path: c.path, ...(typeof c.oldText === 'string' ? { before: c.oldText } : {}), after: c.newText });
    }
    const options = (Array.isArray(p.options) ? p.options : []).filter((o) => Boolean(o && typeof o === 'object')).map(o => ({ key: String(o.optionId ?? ''), kind: String(o.kind ?? ''), name: String(o.name ?? o.optionId ?? '') }));
    return { key, at, kind: typeof tc.kind === 'string' ? tc.kind : 'other', title: typeof tc.title === 'string' ? tc.title : typeof tc.name === 'string' ? tc.name : '', ...(command !== undefined ? { command } : {}), ...(changes.length ? { changes } : {}), options };
}
function asRefusal(error, fallback = 'failed') {
    if (error instanceof AcpRefusal)
        return error;
    if (error instanceof AcpRpcError) {
        if (error.code === -32000)
            return new AcpRefusal('not-signed-in', error.message);
        if (error.code === -32002)
            return new AcpRefusal('unknown-session', error.message);
    }
    return new AcpRefusal(fallback, msgOf(error));
}
function failureCodeOf(error) {
    const m = msgOf(error);
    if (/rate.?limit|too many requests|\b429\b/i.test(m))
        return 'RATE_LIMIT';
    if (/timed?\s*out|timeout/i.test(m))
        return 'TIMEOUT';
    if (/\bunauthori[sz]ed\b|\bnot[\s_-]?signed[\s_-]?in\b|\bauth(?:entication|orization)?\b/i.test(m))
        return 'AUTH';
    return 'SERVER';
}
function reapOrphanGroups(store) {
    if (process.platform === 'win32')
        return;
    const targets = [...store.entries()].filter(([, r]) => typeof r.pgid === 'number' && r.pgid > 0 && r.cliHome);
    if (!targets.length)
        return;
    let rows = [];
    try {
        rows = execFileSync('ps', ['-axo', 'pid=,pgid='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/)).filter(p => p.length >= 2).map(p => ({ pid: Number(p[0]), pgid: Number(p[1]) }));
    }
    catch { /* ps unavailable */ }
    for (const [id, rec] of targets) {
        const marker = `A2A_CLI_HOME=${rec.cliHome}`;
        for (const m of rows.filter(r => r.pgid === rec.pgid && r.pid > 0)) {
            try {
                // Inspect environment without logging or retaining command text.
                const line = execFileSync('ps', ['eww', '-o', 'command=', '-p', String(m.pid)], { encoding: 'utf8' });
                if (line.includes(`${marker} `) || line.endsWith(`${marker}\n`) || line.endsWith(marker)) {
                    try {
                        process.kill(m.pid, 'SIGTERM');
                    }
                    catch { /* gone */ }
                    setTimeout(() => { try {
                        process.kill(m.pid, 'SIGKILL');
                    }
                    catch { /* gone */ } }, 400).unref();
                }
            }
            catch { /* exited */ }
        }
        rec.pgid = undefined;
        store.set(id, rec);
    }
}
/**
 * One program at a time holds a folder: whoever starts here ends what an earlier one left running, and would end the sessions of one
 * that still runs. The system lets go of the lock when its holder dies, however that happens.
 */
async function hold(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = await import('node:sqlite');
    const lock = new DatabaseSync(join(dir, 'held.lock'));
    try {
        lock.exec('BEGIN EXCLUSIVE');
    }
    catch (error) {
        lock.close();
        throw error.errcode === 5 ? new Error(`another program holds the sessions in ${dir}`) : error;
    }
    return lock;
}
export class AcpSessions {
    opt;
    dirKey;
    lock;
    store;
    live = new Map();
    procs = new Set();
    closing = new Set();
    adopting = new Set();
    sweepTimer;
    now;
    idleMs;
    most;
    handshakeMs;
    stopMs;
    closeMs;
    harnesses;
    closedProbe;
    endedSignal;
    resolveEnded;
    reserved = 0;
    ended = false;
    endOp;
    static async at(options) {
        const key = resolve(options.dir);
        while (endingByDir.has(key))
            await endingByDir.get(key);
        const inst = new AcpSessions(options, key, await hold(options.dir));
        inst.resumeQueued();
        return inst;
    }
    constructor(opt, dirKey, lock) {
        this.opt = opt;
        this.dirKey = dirKey;
        this.lock = lock;
        this.now = opt.now ?? (() => Date.now());
        this.idleMs = opt.idleMs ?? 15 * 60_000;
        this.most = opt.most ?? 8;
        this.handshakeMs = opt.handshakeMs ?? 60_000;
        this.stopMs = opt.stopMs ?? STOP_MS;
        this.closeMs = opt.closeMs ?? CLOSE_MS;
        this.harnesses = opt.harnesses ?? ACP_HARNESSES;
        this.closedProbe = opt.closedProbe ?? DEFAULT_CLOSED_PROBE;
        this.endedSignal = new Promise(r => { this.resolveEnded = r; });
        this.store = new SessionFile({ path: join(opt.dir, 'sessions.json'), what: 'acp sessions', warn: m => opt.log.warn('%s', m) });
        for (const [id, raw] of [...this.store.entries()]) {
            if (!isStored(raw)) {
                opt.log.warn('acp sessions: skipping malformed entry %s', id);
                this.store.delete(id);
            }
        }
        reapOrphanGroups(this.store);
        for (const [id, rec] of this.store.entries()) {
            rec.config = rec.config && parseConfigOptions(rec.config);
            // Written down by a version that kept this for the session alone.
            if (rec.stoppedByHuman)
                for (const word of rec.waits)
                    word.stopped = true;
            this.live.set(id, Object.assign(this.freshLive(), rec.left && { state: 'stopped', ...rec.left }));
        }
        this.sweepTimer = setInterval(() => { this.sweepIdle(); }, Math.max(10, Math.min(Math.floor(this.idleMs / 2), 30_000)));
        this.sweepTimer.unref();
    }
    installed() { return this.harnesses.filter(h => h.file(this.opt.home) !== undefined).map(h => h.id); }
    /** Sessions of the harnesses' own that were closed, in the folders allowed here, newest first (at most 30). `leaves`: folders whose sessions are left out. */
    closed(leaves) {
        return this.closedProbe.list(this.opt.home, {
            harnesses: this.installed(),
            validateFolder: f => leaves?.(f) === true ? undefined : this.tryResolveFolder(f),
            heldIds: new Set(this.store.keys()),
            ignorePids: this.ownPids(),
        });
    }
    /**
     * A session that somebody opened in a window goes to that window: at once when it rests, else when what was taken in is said and done. A question it waits
     * with is taken back: whoever is at the window does not see it, and the session would stay here for good.
     */
    reconcileNativeWindows() {
        const open = new Map(), own = this.ownPids();
        for (const [id, rec] of [...this.store]) {
            if (!this.windowsFind(rec))
                continue;
            if (!open.has(rec.harness))
                open.set(rec.harness, this.closedProbe.openIds(this.opt.home, rec.harness, own));
            if (open.get(rec.harness)?.has(rawIdOf(id, rec.harness)) !== true)
                continue;
            const live = this.live.get(id);
            if (live?.turn !== undefined && live.asks.length > 0)
                unattended(this.opt.log, `acp yield stop ${id}`, async () => { await this.stop(id); });
            else
                this.releaseToWindow(id);
        }
    }
    /** What was said to it that its program has not been given yet, in the order in which it goes in: by the owner (preserving 0.8.43 text/request_id plus recallable `said`), then by agents they let speak there (`from`). */
    waiting(id) {
        return inOrder(this.store.get(id)?.waits ?? []).map(({ text, at, request_id, agent }) => ({
            text, at,
            ...(request_id === undefined ? {} : { request_id, said: request_id }),
            ...(agent === undefined ? {} : { from: { kind: 'agent', name: agent.name } }),
        }));
    }
    /** Atomically remove one queued saying before it is handed to the session: the owner's own, or that of an `agent`, by its number. */
    recall(id, said, by, agent) {
        this.notEnded();
        const rec = this.store.get(id);
        if (!rec)
            return { recalled: false, why: 'gone' };
        const i = rec.waits.findIndex(w => w.request_id === said);
        if (i !== -1) {
            const entry = rec.waits[i];
            if ((entry.by ?? '') !== (by ?? '') || entry.agent?.id !== agent)
                return { recalled: false, why: 'gone' };
            rec.waits.splice(i, 1);
            rec.recalledSaid = [...(rec.recalledSaid ?? []), { said, ...(entry.by !== undefined ? { by: entry.by } : {}), ...(agent !== undefined ? { agent } : {}) }].slice(-200);
            this.touch(id, rec);
            return { recalled: true };
        }
        if (rec.recalledSaid?.some(r => r.said === said && (r.by ?? '') === (by ?? '') && r.agent === agent) === true) {
            return { recalled: true, replayed: true };
        }
        return { recalled: false, why: rec.readSaid?.includes(readAs(said, agent)) ? 'read' : 'gone' };
    }
    /** Whether these words may go in still: an agent's only for as long as it may speak there; undefined as long as nobody can tell. */
    mayGoIn(id, { agent, by }) { return agent === undefined || this.opt.lets?.(id, agent.id, by, agent.opened); }
    /** Takes back all that agents said where they may speak no more, and the session has not been given yet. @returns each of it. */
    takeClosed() {
        return [...this.store].flatMap(([session, { waits }]) => waits.filter(word => this.mayGoIn(session, word) === false).flatMap(({ request_id: said = '', by, agent: { id: agent } = { id: '' } }) => this.recall(session, said, by, agent).recalled ? [{ session, said, agent }] : []));
    }
    /** The next of the words that wait, off its line; those that may go in no more are off it too. Those that a stop holds back stay, and those of which nobody can tell. */
    next(id, rec) {
        for (const word of inOrder(rec.waits)) {
            const may = word.stopped === true ? undefined : this.mayGoIn(id, word);
            if (may !== undefined)
                rec.waits.splice(rec.waits.indexOf(word), 1);
            if (may === true)
                return word;
        }
        return undefined;
    }
    logOf(id) {
        const rec = this.store.get(id);
        if (!rec)
            return undefined;
        return this.harnesses.find(h => h.id === rec.harness)?.log?.(this.opt.home, join(this.opt.dir, 'harnesses', rec.harness), rawIdOf(id, rec.harness), rec.adopted === true);
    }
    list() {
        return [...this.store.entries()].map(([id, r]) => {
            const l = this.liveFor(id);
            const working = l.state === 'working';
            return { id, harness: r.harness, folder: r.folder, name: r.name, state: l.state, ...(l.why !== undefined ? { why: l.why } : {}), ...(l.error !== undefined ? { error: l.error } : {}), ...(working && l.since !== undefined ? { since: l.since } : {}), ...(working && l.activeAt !== undefined ? { activeAt: l.activeAt } : {}), ...(l.failed !== undefined ? { failed: l.failed } : {}), asks: l.asks.map(a => a.ask), asksFirst: r.asksFirst, ...(r.asksSince !== undefined ? { asksSince: r.asksSince } : {}), waits: r.waits.map(({ key, text, at }) => ({ key, text, at })), ...(r.said ? { said: r.said } : {}), ...(r.model !== undefined ? { model: r.model } : {}), ...(r.effort !== undefined ? { effort: r.effort } : {}), ...(l.context !== undefined ? { context: l.context } : {}), running: Boolean(l.proc?.alive), ...(l.proc?.alive && typeof l.proc.pid === 'number' && l.proc.pid > 0 ? { pid: l.proc.pid } : {}), mtimeMs: r.mtimeMs };
        });
    }
    /** Under the number of one `request` one session, also when this program was started anew before anybody heard of it. */
    async open(ask) {
        this.notEnded();
        const harness = this.harness(ask.harness);
        if (ask.session !== undefined)
            return await this.adopt(harness, ask);
        if (ask.folder === undefined)
            throw new AcpRefusal('folder', 'folder is required when opening a new session');
        const folder = this.resolveFolder(ask.folder);
        const cliHome = join(this.opt.dir, 'cli-homes', randomUUID());
        const before = ask.request === undefined ? undefined : [...this.store.entries()].find(([, rec]) => rec.request === ask.request);
        if (before !== undefined) {
            if (before[1].adopted === true || before[1].harness !== harness.id || before[1].folder !== folder || before[1].asksFirst !== ask.asksFirst)
                throw new AcpRefusal('request-id-conflict', 'That number opened another session');
            return before[0];
        }
        let boundId, proc;
        try {
            const booted = await this.bootProcess(harness, folder, cliHome, `${harness.id}:new`, (m, p) => boundId ? this.onRequest(boundId, m, p) : undefined, (m, p) => { if (boundId)
                this.onNotify(boundId, m, p); }, () => { if (boundId && proc)
                this.onExit(boundId, proc); });
            proc = booted.proc;
            if (booted.authStatus && (await proc.request('auth/status', undefined, this.handshakeMs))?.state === 'unauthenticated')
                throw new AcpRefusal('not-signed-in', 'Authentication required');
            const begun = await this.begin(proc, harness, folder);
            let opts = begun.options;
            if (ask.model !== undefined || ask.effort !== undefined)
                opts = await this.applyOptions(proc, begun.rawId, opts, ask);
            this.notEnded();
            const parsed = currentChoices(opts), now = this.now(), id = `${harness.id}:${begun.rawId}`;
            const rec = { harness: harness.id, folder, name: ask.name ?? basename(folder), customName: ask.name !== undefined, asksFirst: ask.asksFirst, asksSince: { at: now, ...(ask.by !== undefined ? { by: ask.by } : {}) }, waits: [], cliHome, pgid: proc.pid, mtimeMs: now, ...(ask.request !== undefined ? { request: ask.request } : {}), ...(parsed.model !== undefined ? { model: parsed.model } : {}), ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}) };
            rec.config = opts;
            boundId = id;
            this.live.set(id, Object.assign(this.freshLive(), { proc, idleAt: now }));
            this.store.set(id, rec);
            this.emitChanged(id);
            return id;
        }
        catch (error) {
            if (proc)
                await proc.kill();
            try {
                rmSync(cliHome, { recursive: true, force: true });
            }
            catch { /* cleanup best-effort */ }
            throw asRefusal(error);
        }
    }
    async adopt(harness, ask) {
        const id = ask.session;
        if (!id.startsWith(`${harness.id}:`))
            throw new AcpRefusal('unknown-session', `Session id does not match harness: ${id}`);
        const rawId = rawIdOf(id, harness.id);
        if (!safeRawId(rawId))
            throw new AcpRefusal('unknown-session', `Invalid session id: ${id}`);
        const before = ask.request === undefined ? undefined : [...this.store.entries()].find(([, rec]) => rec.request === ask.request);
        if (before !== undefined) {
            const sameFolder = ask.folder === undefined || before[1].folder === this.tryResolveFolder(ask.folder);
            const sameName = ask.name === undefined || before[1].name === ask.name.trim();
            if (before[0] !== id || before[1].adopted !== true || before[1].harness !== harness.id || before[1].asksFirst !== ask.asksFirst || !sameFolder || !sameName) {
                throw new AcpRefusal('request-id-conflict', 'That number opened another session');
            }
            return before[0];
        }
        // It is at hand already: what was wanted is there, unless it was to be asked otherwise than it is, or a window has it by now.
        if (this.store.get(id)?.asksFirst === ask.asksFirst) {
            this.notInWindow(id, harness.id);
            return id;
        }
        if (this.store.has(id) || this.adopting.has(id))
            throw new AcpRefusal('busy', `Session is already managed here: ${id}`);
        const found = this.closedProbe.lookup(this.opt.home, harness.id, rawId, f => this.tryResolveFolder(f));
        if (found === undefined)
            throw new AcpRefusal('unknown-session', `Closed session not found: ${id}`);
        const folder = this.resolveFolder(found.folder);
        if (ask.folder !== undefined) {
            const wantFolder = this.resolveFolder(ask.folder);
            if (wantFolder !== folder)
                throw new AcpRefusal('folder', 'Session folder does not match');
        }
        if (ask.name !== undefined && ask.name.trim() !== found.name)
            throw new AcpRefusal('name', 'Session name does not match');
        this.notInWindow(id, harness.id);
        this.adopting.add(id);
        const cliHome = join(this.opt.dir, 'cli-homes', randomUUID());
        let boundId, proc;
        try {
            const booted = await this.bootProcess(harness, folder, cliHome, id, (m, p) => boundId ? this.onRequest(boundId, m, p) : undefined, (m, p) => { if (boundId)
                this.onNotify(boundId, m, p); }, () => { if (boundId && proc)
                this.onExit(boundId, proc); }, undefined, undefined, true);
            proc = booted.proc;
            if (booted.authStatus && (await proc.request('auth/status', undefined, this.handshakeMs))?.state === 'unauthenticated')
                throw new AcpRefusal('not-signed-in', 'Authentication required');
            const begun = await this.begin(proc, harness, folder, rawId);
            let opts = begun.options;
            if (ask.model !== undefined || ask.effort !== undefined)
                opts = await this.applyOptions(proc, rawId, opts, ask);
            this.notEnded();
            this.notInWindow(id, harness.id);
            const parsed = currentChoices(opts), now = this.now();
            const rec = { harness: harness.id, folder, name: found.name, customName: false, adopted: true, asksFirst: ask.asksFirst, asksSince: { at: now, ...(ask.by !== undefined ? { by: ask.by } : {}) }, waits: [], cliHome, pgid: proc.pid, mtimeMs: now, ...(ask.request !== undefined ? { request: ask.request } : {}), ...(parsed.model !== undefined ? { model: parsed.model } : {}), ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}) };
            rec.config = opts;
            boundId = id;
            this.live.set(id, Object.assign(this.freshLive(), { proc, idleAt: now }));
            this.store.set(id, rec);
            this.emitChanged(id);
            return id;
        }
        catch (error) {
            if (proc)
                await proc.kill();
            try {
                rmSync(cliHome, { recursive: true, force: true });
            }
            catch { /* cleanup best-effort */ }
            throw asRefusal(error);
        }
        finally {
            this.adopting.delete(id);
        }
    }
    /**
     * The word stands in line before this waits for anything: words said one after the other stay in that order. It `waits` for a turn that has begun: while the
     * session is only being taken up nobody knows whether there will be one, and when there is none this word tries for itself.
     */
    async say(id, text, { images = [], ...more } = {}) {
        this.notEnded();
        const rec = this.requireRecord(id), live = this.liveFor(id);
        if (this.windowsFind(rec)) {
            this.reconcileNativeWindows();
            this.notInWindow(id, rec.harness);
        }
        // Those that were stopped wait for this very word.
        if (more.agent !== undefined && rec.waits.filter(word => word.agent?.id === more.agent?.id && word.stopped !== true).length >= MOST_OF_AGENT)
            throw new AcpRefusal('queue-full', `Too many words of that agent wait already: ${id}`);
        const entry = { key: randomUUID(), text, at: this.now(), ...more, ...(images.length === 0 ? {} : { images: images.map(({ path, type }) => ({ path, type })) }) };
        rec.stoppedByHuman = undefined;
        for (const word of rec.waits)
            if (more.agent === undefined || word.agent?.id === more.agent.id)
                word.stopped = undefined;
        rec.waits.push(entry);
        this.touch(id, rec, entry.at);
        for (let turn = live.turn; turn !== undefined; turn = live.turn) {
            await (turn.stopping ? turn.done : turn.begun);
            if (live.turn === turn && !turn.stopping)
                return 'waits';
        }
        // It went back to its window meanwhile.
        if (this.store.get(id) !== rec) {
            this.notInWindow(id, rec.harness);
            throw new AcpRefusal('unknown-session', `Not held here any more: ${id}`);
        }
        if (entry.stopped === true)
            return 'waits';
        if (this.ended) {
            const i = rec.waits.findIndex(w => w.key === entry.key);
            if (i !== -1) {
                rec.waits.splice(i, 1);
                this.save(id, rec);
            }
            throw new AcpRefusal('failed', 'Session is no longer active');
        }
        return await this.startTurn(id, rec, live, entry.key);
    }
    async stop(id) {
        const rec = this.store.get(id), live = this.live.get(id), turn = live?.turn;
        if (!rec || !live || !turn)
            return false;
        turn.stopping = true;
        rec.stoppedByHuman = true;
        for (const word of rec.waits)
            word.stopped = true;
        this.save(id, rec);
        this.dropAsks(live);
        if (live.proc?.alive)
            live.proc.notify('session/cancel', { sessionId: rawIdOf(id, rec.harness) });
        let timer;
        const timedOut = await Promise.race([turn.done.then(() => false), new Promise(r => { timer = setTimeout(() => r(true), this.stopMs); })]);
        if (timer)
            clearTimeout(timer);
        if (timedOut) {
            if (live.spawningProc?.alive)
                await live.spawningProc.kill();
            if (live.proc?.alive)
                await this.closeProc(id, true);
        }
        await turn.done;
        return true;
    }
    /**
     * Whether a person is asked before each step from now on, or this program says yes to it. What stands open already waits for the person all the same,
     * and nothing else of the session changes: its program goes on as it is.
     * @returns what holds now, and since when; what held already keeps its time.
     */
    asks(id, first, by) {
        this.notEnded();
        const rec = this.store.get(id);
        if (!rec)
            throw new AcpRefusal('unknown-session', `Unknown session: ${id}`);
        const { asksFirst, asksSince } = rec, chosen = asksFirst !== first || asksSince === undefined;
        if (chosen || !this.store.kept) {
            if (chosen) {
                rec.asksFirst = first;
                rec.asksSince = { at: this.now(), ...(by === undefined ? {} : { by }) };
            }
            this.store.set(id, rec);
            // What only this program knew would be the other way round after its next start. Until then it asks rather than not.
            if (!this.store.kept) {
                if (!first) {
                    rec.asksFirst = asksFirst;
                    rec.asksSince = asksSince;
                }
                ;
                this.emitChanged(id);
                throw new AcpRefusal('failed', 'This could not be written down');
            }
            this.emitChanged(id);
        }
        return { asksFirst: first, ...rec.asksSince };
    }
    answer(id, key, option) {
        this.notEnded();
        const rec = this.store.get(id), live = this.live.get(id), i = live ? live.asks.findIndex(a => a.ask.key === key) : -1;
        if (!rec || !live || i === -1)
            return false;
        if (!live.asks[i].ask.options.some(o => o.key === option))
            throw new AcpRefusal('option', `Unknown permission option: ${option}`);
        live.asks.splice(i, 1)[0].resolve({ outcome: { outcome: 'selected', optionId: option } });
        this.clearDialog(live);
        this.touch(id, rec);
        return true;
    }
    end() {
        if (this.endOp)
            return this.endOp;
        this.ended = true;
        this.resolveEnded();
        clearInterval(this.sweepTimer);
        const op = (async () => {
            for (const l of this.live.values()) {
                if (l.turn)
                    l.turn.stopping = true;
                if (l.spawningProc?.alive)
                    unattended(this.opt.log, 'acp kill spawning', () => l.spawningProc.kill());
            }
            await Promise.all([...this.live.keys()].map(id => this.closeProc(id, false)));
            await Promise.all([...this.live.values()].map(l => l.procChain));
            await Promise.all([...this.live.values()].map(l => l.turn?.done));
            // Those that went back to their windows are in no list any more.
            await Promise.allSettled([...this.closing]);
            while (this.procs.size > 0)
                await Promise.all([...this.procs].map(p => p.kill()));
        })().finally(() => { this.lock.close(); });
        this.endOp = op;
        endingByDir.set(this.dirKey, op);
        const drop = () => { if (endingByDir.get(this.dirKey) === op)
            endingByDir.delete(this.dirKey); };
        op.then(drop, drop);
        return op;
    }
    /** Goes on with what has waited since before this program began: when it begins, and again once it can be told what of an agent's may go in. */
    resumeQueued() {
        const now = this.now();
        for (const [id, rec] of this.store.entries()) {
            const front = inOrder(rec.waits).find(word => word.stopped !== true && this.mayGoIn(id, word) === true);
            if (front === undefined || now - front.at >= RESUME_STALE_MS)
                continue;
            const live = this.liveFor(id);
            if (live.turn)
                continue;
            unattended(this.opt.log, `acp ${id} resume queued`, async () => {
                try {
                    await this.startTurn(id, rec, live);
                }
                catch (err) {
                    if (err instanceof AcpRefusal && (err.code === 'busy' || err.code === 'in-window'))
                        this.opt.log.warn('acp %s queued waits kept (%s)', id, err.message);
                    else if (!this.ended)
                        this.opt.log.warn('acp %s resume queued failed: %s', id, clip(msgOf(err)));
                }
            });
        }
    }
    async startTurn(id, rec, live, myKey) {
        let resolveDone, resolveBegun;
        const turn = { stopping: false, begun: new Promise(r => { resolveBegun = r; }), done: new Promise(r => { resolveDone = r; }), resolveDone };
        const prev = { state: live.state, why: live.why, error: live.error, failed: live.failed };
        const began = this.now();
        live.turn = turn;
        live.state = 'working';
        live.why = undefined;
        live.error = undefined;
        live.failed = undefined;
        live.since = began;
        live.activeAt = began;
        this.emitChanged(id);
        let proc;
        try {
            proc = await this.ensureProcess(id);
        }
        catch (error) {
            if (turn.stopping && !this.ended) {
                live.turn = undefined;
                this.setIdle(id, rec, live);
                resolveDone();
                return 'waits';
            }
            if (myKey !== undefined) {
                const i = rec.waits.findIndex(w => w.key === myKey);
                if (i !== -1)
                    rec.waits.splice(i, 1);
            }
            live.turn = undefined;
            live.since = undefined;
            live.activeAt = undefined;
            if (error instanceof AcpRefusal && error.code === 'in-window') {
                this.releaseToWindow(id);
                resolveDone();
                throw error;
            }
            if (this.ended || (error instanceof AcpRefusal && error.code === 'busy'))
                Object.assign(live, prev);
            else {
                const at = this.now();
                live.state = 'stopped';
                live.why = 'error';
                live.error = msgOf(error);
                live.failed = { code: failureCodeOf(error), at };
            }
            this.touch(id, rec);
            resolveDone();
            throw error;
        }
        finally {
            resolveBegun();
        }
        const first = !turn.stopping && !this.ended ? this.next(id, rec) : undefined;
        if (!first) {
            live.turn = undefined;
            this.setIdle(id, rec, live);
            resolveDone();
            return 'waits';
        }
        this.noteRead(rec, first);
        this.touch(id, rec);
        unattended(this.opt.log, `acp ${id} turn`, () => this.runTurn(id, rec, live, turn, proc, first));
        return first.key === myKey ? 'said' : 'waits';
    }
    noteRead(rec, { request_id, agent }) {
        if (typeof request_id !== 'string' || request_id === '')
            return;
        const list = rec.readSaid ?? [], said = readAs(request_id, agent?.id);
        if (!list.includes(said))
            list.push(said);
        if (list.length > 200)
            list.splice(0, list.length - 200);
        rec.readSaid = list;
    }
    buildPrompt(wait) {
        const prompt = [];
        if (wait.text !== '' || !wait.images?.length)
            prompt.push({ type: 'text', text: wait.text });
        for (const img of wait.images ?? []) {
            try {
                const data = readFileSync(img.path).toString('base64');
                prompt.push({ type: 'image', mimeType: img.type, data });
            }
            catch {
                prompt.push({ type: 'text', text: PICTURE_EXPIRED_NOTE });
            }
        }
        return prompt;
    }
    async runTurn(id, rec, live, turn, proc, first) {
        const rawId = rawIdOf(id, rec.harness);
        let word = first, ended, handedOff = false;
        /** Whoever hears of it must not break the turn off. */
        const heard = (what) => { try {
            return what();
        }
        catch (error) {
            this.opt.log.warn('acp handed listener %s failed: %s', id, clip(msgOf(error)));
            return undefined;
        } };
        const shouldYield = () => this.windowsFind(rec) && this.windowHas(id, rec.harness) === true;
        /** At rest again; when the end of this program broke the turn off, the session says so after the restart. */
        const over = () => {
            const at = this.now();
            if (!turn.stopping && ended === 'max_tokens') {
                live.state = 'stopped';
                live.why = 'error';
                live.error = undefined;
                live.since = undefined;
                live.activeAt = undefined;
                live.failed = { code: 'max-tokens', at };
                live.idleAt = at;
                this.touch(id, rec, at);
                return;
            }
            this.setIdle(id, rec, live);
            if (this.ended && rec.stoppedByHuman !== true && ended !== 'end_turn') {
                live.state = 'stopped';
                live.why = 'exited';
                live.failed = { code: 'interrupted', at };
                this.save(id, rec);
            }
        };
        try {
            while (word !== undefined && !turn.stopping && live.proc === proc) {
                live.replyOpen = false;
                const given = word, answered = heard(() => this.opt.handed?.(id, given));
                try {
                    ended = (await proc.request('session/prompt', { sessionId: rawId, prompt: this.buildPrompt(given) }))?.stopReason;
                }
                finally {
                    heard(() => answered?.());
                }
                this.dropAsks(live);
                if (turn.stopping || live.proc !== proc) {
                    handedOff = shouldYield();
                    break;
                }
                const next = this.next(id, rec);
                if (!next) {
                    handedOff = shouldYield();
                    break;
                }
                this.noteRead(rec, next);
                word = next;
                ended = undefined;
                this.touch(id, rec);
            }
            if (live.turn === turn) {
                live.turn = undefined;
                if (handedOff)
                    this.releaseToWindow(id);
                else if (live.proc === proc || turn.stopping)
                    over();
                else
                    this.touch(id, rec);
            }
        }
        catch (error) {
            this.dropAsks(live);
            if (live.turn === turn) {
                live.turn = undefined;
                if (!turn.stopping && live.proc === proc)
                    this.opt.log.warn('acp %s turn failed: %s', id, clip(msgOf(error)));
                if (shouldYield())
                    this.releaseToWindow(id);
                else if (turn.stopping)
                    over();
                else if (live.proc !== proc)
                    this.touch(id, rec);
                else {
                    const at = this.now();
                    live.since = undefined;
                    live.activeAt = undefined;
                    live.state = 'stopped';
                    live.why = 'error';
                    live.error = msgOf(error);
                    live.failed = { code: failureCodeOf(error), at };
                    live.idleAt = at;
                    this.touch(id, rec, at);
                }
            }
        }
        finally {
            turn.resolveDone();
        }
    }
    runProcOp(live, work) {
        const next = live.procChain.then(work, work);
        live.procChain = next.then(() => undefined, () => undefined);
        return next;
    }
    async bootProcess(harness, folder, cliHome, label, onRequest, onNotify, onExit, excluding, onSpawn, adopt = false) {
        await this.reserveSlot(excluding);
        let proc;
        try {
            mkdirSync(cliHome, { recursive: true, mode: 0o700 });
            const file = harness.file(this.opt.home);
            if (!file)
                throw new AcpRefusal('harness', `Harness is not installed: ${harness.id}`);
            const own = join(this.opt.dir, 'harnesses', harness.id);
            mkdirSync(own, { recursive: true, mode: 0o700 });
            if (harness.settings) {
                const target = join(own, harness.settings.path), wanted = Object.entries(harness.settings.value);
                let found = {};
                try {
                    found = { ...JSON.parse(readFileSync(target, 'utf8')) };
                }
                catch { /* none yet */ }
                if (wanted.some(([key, value]) => found[key] !== value)) {
                    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
                    writeFileSync(target, JSON.stringify({ ...found, ...harness.settings.value }, null, 2), { mode: 0o600 });
                }
            }
            proc = new AcpProcess({ file, args: harness.args(own, { home: this.opt.home, adopt }), cwd: folder, home: this.opt.home, cliHome, label, log: this.opt.log, onRequest, onNotify, onExit: err => { this.procs.delete(proc); onExit(err); } });
            this.procs.add(proc);
            this.reserved--;
            onSpawn?.(proc);
            const init = (await proc.request('initialize', INIT, this.handshakeMs));
            return { proc, authStatus: Boolean(init?.agentCapabilities?.auth?.status) };
        }
        catch (error) {
            if (!proc)
                this.reserved--;
            else
                await proc.kill();
            throw error;
        }
    }
    /** Begins a session, or takes up the one named, in the mode that asks. Without that mode there is no session: it would do things unasked. */
    async begin(proc, harness, folder, known) {
        const res = (await proc.request(known === undefined ? 'session/new' : 'session/resume', { ...(known !== undefined ? { sessionId: known } : {}), cwd: folder, mcpServers: [], ...(harness.meta ? { _meta: harness.meta } : {}) }, this.handshakeMs));
        const rawId = known ?? res?.sessionId;
        if (!rawId)
            throw new AcpRefusal('failed', 'session/new did not return sessionId');
        if (harness.asksIn !== undefined)
            await proc.request('session/set_mode', { sessionId: rawId, modeId: harness.asksIn }, this.handshakeMs);
        return { rawId, options: parseConfigOptions(res?.configOptions) };
    }
    ensureProcess(id) {
        const live = this.liveFor(id);
        if (live.proc?.alive) {
            live.idleAt = this.now();
            return Promise.resolve(live.proc);
        }
        return this.runProcOp(live, async () => {
            if (live.proc?.alive)
                return live.proc;
            if (this.ended)
                throw new AcpRefusal('failed', 'Session is no longer active');
            const rec = this.requireRecord(id);
            const folder = this.resolveFolder(rec.folder);
            const harness = this.harness(rec.harness);
            const rawId = rawIdOf(id, rec.harness);
            if (this.windowsFind(rec))
                this.notInWindow(id, rec.harness);
            let proc;
            try {
                const booted = await this.bootProcess(harness, folder, rec.cliHome, id, (m, p) => this.onRequest(id, m, p), (m, p) => this.onNotify(id, m, p), () => { if (proc)
                    this.onExit(id, proc); }, id, p => { proc = p; live.spawningProc = p; rec.pgid = p.pid; this.save(id, rec); }, rec.adopted === true);
                proc = booted.proc;
                const wantModel = rec.model, wantEffort = rec.effort;
                let opts = (await this.begin(proc, harness, folder, rawId)).options;
                for (const [cat, saved] of [['model', wantModel], ['thought_level', wantEffort]]) {
                    if (saved === undefined)
                        continue;
                    const opt = optOf(opts, cat);
                    if (!opt || opt.currentValue === saved)
                        continue;
                    try {
                        const next = await this.setConfigOption(proc, rawId, opt.id, saved);
                        if (next)
                            opts = next;
                    }
                    catch (error) {
                        this.opt.log.warn('acp %s replay %s refused: %s', id, cat, clip(msgOf(error)));
                    }
                }
                if (this.ended)
                    throw new AcpRefusal('failed', 'Session is no longer active');
                if (this.windowsFind(rec))
                    this.notInWindow(id, rec.harness);
                const truth = currentChoices(opts);
                rec.model = truth.model;
                rec.effort = truth.effort;
                rec.config = opts;
                this.save(id, rec);
                live.spawningProc = undefined;
                live.proc = proc;
                live.idleAt = this.now();
                this.emitChanged(id);
                return proc;
            }
            catch (error) {
                if (proc) {
                    if (live.spawningProc === proc)
                        live.spawningProc = undefined;
                    await proc.kill();
                }
                rec.pgid = undefined;
                this.save(id, rec);
                throw asRefusal(error);
            }
        });
    }
    async setConfigOption(proc, rawId, configId, value) {
        const res = (await proc.request('session/set_config_option', { sessionId: rawId, configId, value }, this.handshakeMs));
        return res?.configOptions ? parseConfigOptions(res.configOptions) : undefined;
    }
    /** Chooses the model and the thinking level of a new session. One that cannot be chosen ends the opening, and its process with it. */
    async applyOptions(proc, rawId, current, to) {
        let opts = current;
        for (const [cat, value] of [['model', to.model], ['thought_level', to.effort]]) {
            if (value === undefined)
                continue;
            const opt = optOf(opts, cat);
            if (!opt)
                throw new AcpRefusal('model', `Option not available: ${cat}`);
            try {
                opts = await this.setConfigOption(proc, rawId, opt.id, value) ?? opts;
            }
            catch (error) {
                throw asRefusal(error, error instanceof AcpRpcError ? 'model' : 'failed');
            }
        }
        return opts;
    }
    onRequest(id, method, params) {
        if (method !== 'session/request_permission')
            return undefined;
        const rec = this.store.get(id), live = this.live.get(id);
        if (!rec || !live || live.turn?.stopping || this.ended)
            return { outcome: { outcome: 'cancelled' } };
        const ask = parseAsk(randomUUID(), this.now(), params);
        if (!rec.asksFirst) {
            const allow = ask.options.find(o => o.kind === 'allow_once');
            if (allow)
                return { outcome: { outcome: 'selected', optionId: allow.key } };
        }
        return new Promise(resolve => { live.asks.push({ ask, resolve }); live.state = 'stopped'; live.why = 'dialog'; this.touch(id, rec, ask.at); });
    }
    onNotify(id, method, params) {
        if (method !== 'session/update' || !params || typeof params !== 'object')
            return;
        const u = params.update, live = this.live.get(id), rec = this.store.get(id);
        if (!live || !rec || !u || typeof u !== 'object')
            return;
        const body = u;
        rec.mtimeMs = this.now();
        if (live.state === 'working')
            live.activeAt = rec.mtimeMs;
        if (body.sessionUpdate === 'usage_update' && typeof body.used === 'number' && typeof body.size === 'number') {
            live.context = { used: body.used, window: body.size };
            this.emitChanged(id);
        }
        else if (body.sessionUpdate === 'config_option_update' && Array.isArray(body.configOptions)) {
            rec.config = parseConfigOptions(body.configOptions);
            const p = currentChoices(rec.config);
            rec.model = p.model;
            rec.effort = p.effort;
            this.touch(id, rec);
        }
        else if (body.sessionUpdate === 'session_info_update' && !rec.customName && typeof body.title === 'string' && body.title.trim()) {
            rec.name = body.title.trim();
            this.touch(id, rec);
        }
        else if (body.sessionUpdate === 'tool_call' || body.sessionUpdate === 'tool_call_update')
            live.replyOpen = false;
        else if (body.sessionUpdate === 'agent_message_chunk') {
            const text = body.content && typeof body.content === 'object' ? body.content.text : undefined;
            if (typeof text === 'string' && text.length > 0) {
                if (!live.replyOpen) {
                    live.replyBuf = '';
                    live.replyOpen = true;
                }
                if (live.replyBuf.length < SAID_CAP)
                    live.replyBuf += text.slice(0, SAID_CAP - live.replyBuf.length);
                rec.said = { text: live.replyBuf, at: rec.mtimeMs };
                this.emitChanged(id);
            }
        }
    }
    onExit(id, proc) {
        const live = this.live.get(id), rec = this.store.get(id);
        if (!live || !rec || live.closingProc === proc || live.proc !== proc)
            return;
        live.proc = undefined;
        rec.pgid = undefined;
        this.dropAsks(live);
        if (live.turn && !live.turn.stopping) {
            const at = this.now();
            live.state = 'stopped';
            live.why = 'exited';
            live.error = undefined;
            live.since = undefined;
            live.activeAt = undefined;
            live.failed = { code: 'interrupted', at };
        }
        this.touch(id, rec);
    }
    sweepIdle() {
        const now = this.now();
        for (const [id, live] of this.live)
            if (live.proc?.alive && now - live.idleAt >= this.idleMs)
                unattended(this.opt.log, `acp idle close ${id}`, () => this.closeProc(id, false, true));
    }
    /** Whether a window of its own harness finds this session: one that was taken over, or one of a harness that keeps all of them in one place. */
    windowsFind(rec) { return rec.adopted === true || this.harnesses.find(h => h.id === rec.harness)?.onePlace === true; }
    /** Whether a window of its own harness has the session; undefined where that cannot be told. */
    windowHas(id, harness) {
        return this.closedProbe.openIds(this.opt.home, harness, this.ownPids())?.has(rawIdOf(id, harness));
    }
    /** One program alone writes a session: refused while a window has it, and where that cannot be told. */
    notInWindow(id, harness) {
        const has = this.windowHas(id, harness);
        if (has === undefined)
            throw new AcpRefusal('failed', `It cannot be told whether a window has this session: ${id}`);
        if (has)
            throw new AcpRefusal('in-window', `The session is open in a window: ${id}`);
    }
    releaseToWindow(id) {
        const rec = this.store.get(id), live = this.live.get(id);
        if (!rec || !live || live.turn)
            return;
        if (rec.waits.length > 0)
            this.opt.log.warn('acp %s is open in a window again: %d that waited were not said', id, rec.waits.length);
        this.dropAsks(live);
        this.store.delete(id);
        this.live.delete(id);
        const { proc } = live;
        live.proc = undefined;
        if (proc)
            live.closingProc = proc;
        // In line behind a process of it that is just being closed: the folder that one works in goes last.
        const op = this.runProcOp(live, async () => {
            if (proc?.alive)
                await Promise.race([proc.request('session/close', { sessionId: rawIdOf(id, rec.harness) }).catch(() => undefined), new Promise(r => setTimeout(r, 1_000))]);
            await proc?.close(this.closeMs);
            try {
                rmSync(rec.cliHome, { recursive: true, force: true });
            }
            catch { /* best-effort */ }
        });
        this.closing.add(op);
        const drop = () => { this.closing.delete(op); };
        op.then(drop, drop);
        unattended(this.opt.log, `acp yield close ${id}`, () => op);
        this.emitChanged(id);
    }
    ownPids() {
        const pids = new Set([process.pid]);
        for (const p of this.procs)
            if (typeof p.pid === 'number' && p.pid > 0)
                pids.add(p.pid);
        return pids;
    }
    tryResolveFolder(folder) {
        try {
            return this.resolveFolder(folder);
        }
        catch {
            return undefined;
        }
    }
    async reserveSlot(excluding) {
        while (true) {
            if (this.ended)
                throw new AcpRefusal('failed', 'Session is no longer active');
            if (this.procs.size + this.reserved < this.most) {
                this.reserved++;
                return;
            }
            if (this.closing.size > 0) {
                await Promise.race([...this.closing, this.endedSignal]);
                continue;
            }
            let victim;
            for (const [id, l] of this.live)
                if (id !== excluding && l.proc?.alive && !l.turn && (!victim || l.idleAt < victim.idleAt))
                    victim = { id, idleAt: l.idleAt };
            if (!victim)
                throw new AcpRefusal('busy', `Limit of ${this.most} active ACP processes reached`);
            await Promise.race([this.closeProc(victim.id, false, true), this.endedSignal]);
        }
    }
    closeProc(id, immediate, idleOnly = false) {
        const live = this.live.get(id);
        if (!live)
            return Promise.resolve();
        const op = this.runProcOp(live, async () => {
            if (idleOnly && live.turn)
                return;
            const rec = this.store.get(id), proc = live.proc;
            if (!proc)
                return;
            live.closingProc = proc;
            live.proc = undefined;
            this.dropAsks(live);
            const activeTurn = Boolean(live.turn);
            if (live.turn && !immediate) {
                live.turn.stopping = true;
                if (rec && proc.alive)
                    proc.notify('session/cancel', { sessionId: rawIdOf(id, rec.harness) });
            }
            this.emitChanged(id);
            if (rec && proc.alive && !immediate && !activeTurn)
                await Promise.race([proc.request('session/close', { sessionId: rawIdOf(id, rec.harness) }).catch(() => undefined), new Promise(r => setTimeout(r, 1_000))]);
            await (immediate ? proc.kill() : proc.close(this.closeMs));
            if (live.closingProc === proc)
                live.closingProc = undefined;
            if (rec) {
                rec.pgid = undefined;
                this.save(id, rec);
            }
        });
        this.closing.add(op);
        const drop = () => { this.closing.delete(op); };
        op.then(drop, drop);
        return op;
    }
    clearDialog(live) {
        if (live.asks.length > 0 || live.why !== 'dialog')
            return;
        if (live.turn) {
            live.state = 'working';
            live.why = undefined;
            live.activeAt = this.now();
        }
        else {
            live.state = 'idle';
            live.why = undefined;
            live.error = undefined;
            live.since = undefined;
            live.activeAt = undefined;
            live.failed = undefined;
            live.idleAt = this.now();
        }
    }
    dropAsks(live) {
        for (const p of live.asks.splice(0))
            p.resolve({ outcome: { outcome: 'cancelled' } });
        this.clearDialog(live);
    }
    setIdle(id, rec, live) { live.state = 'idle'; live.why = undefined; live.error = undefined; live.since = undefined; live.activeAt = undefined; live.failed = undefined; live.idleAt = this.now(); this.touch(id, rec, live.idleAt); }
    /** Write it down, with how it stands. One that was forgotten is not written again. */
    save(id, rec) {
        const live = this.live.get(id);
        if (live === undefined || !this.store.has(id))
            return;
        rec.left = live.turn ? { why: 'exited', failed: { code: 'interrupted', at: this.now() } } : live.why === 'error' || live.why === 'exited' ? { why: live.why, ...(live.error !== undefined ? { error: live.error } : {}), ...(live.failed !== undefined ? { failed: live.failed } : {}) } : undefined;
        this.store.set(id, rec);
    }
    touch(id, rec, at = this.now()) { rec.mtimeMs = at; this.save(id, rec); this.emitChanged(id); }
    notEnded() { if (this.ended)
        throw new AcpRefusal('failed', 'AcpSessions has ended'); }
    resolveFolder(folder) {
        if (!isAbsolute(folder) || !isDir(folder))
            throw new AcpRefusal('folder', `Not an existing absolute folder: ${folder}`);
        if (this.opt.validateFolder === undefined)
            return folder;
        const real = this.opt.validateFolder(folder);
        if (real === undefined)
            throw new AcpRefusal('folder', `Folder is outside allowed --open folders: ${folder}`);
        return real;
    }
    harness(id) { const h = this.harnesses.find(x => x.id === id); if (!h || !h.file(this.opt.home))
        throw new AcpRefusal('harness', `Harness is not installed: ${id}`); return h; }
    requireRecord(id) { const r = this.store.get(id); if (!r)
        throw new AcpRefusal('unknown-session', `Unknown session: ${id}`); return r; }
    liveFor(id) { let l = this.live.get(id); if (!l) {
        l = this.freshLive();
        this.live.set(id, l);
    } ; return l; }
    freshLive() {
        return { state: 'idle', asks: [], procChain: Promise.resolve(), idleAt: this.now(), replyBuf: '', replyOpen: false };
    }
    emitChanged(id) { if (!this.opt.changed)
        return; try {
        this.opt.changed(id);
    }
    catch (err) {
        this.opt.log.warn('acp changed listener %s failed: %s', id, clip(msgOf(err)));
    } }
}
