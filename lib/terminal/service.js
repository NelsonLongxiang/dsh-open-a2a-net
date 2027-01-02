/** One queue per shared terminal. No inbox, chat history, follow-up or model API on this boundary. */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { TerminalLedger } from "./ledger.js";
import { addressOf, refused, terminalRefusalNext, teamOf } from "./protocol.js";
import { keysTurn, startRefusal, terminalRefusal } from "./rules.js";
import { DEFAULT_HAND_IDLE_MS, initialFolder } from "./settings.js";
/** Only structured cleanup evidence crosses the bridge. Never expose a backend error or input. */
export class TerminalOpenFailure extends Error {
    cleanup;
    constructor(cleanup) {
        super('shared terminal cleanup unconfirmed');
        this.cleanup = cleanup;
    }
}
const no = () => refused('not-found');
const notice = '这里没有隔离';
const maxActive = 8;
const maxPending = 16;
const context = (address, t) => ({
    address, notice, opener: t.state.opener, hand: t.state.hand, next: t.state.next,
    epoch: t.epoch, nextSeq: t.last + 1, takenAt: t.takenAt, initial: t.initialOutcome, wait: t.wait,
});
/** A closed terminal only retains its tail. Respect the same bottom-relative cursor as DSH. */
function finalPage(screen, offset = 0, count = 40) {
    if (!screen)
        return;
    const lines = screen.text ? screen.text.split('\n') : [];
    const end = Math.max(0, lines.length - offset);
    const text = lines.slice(Math.max(0, end - count), end).join('\n');
    return {
        text, totalLines: screen.totalLines, lineBegin: offset,
        lineEnd: offset + (text ? text.split('\n').length : 0),
        truncated: screen.truncated || screen.totalLines > lines.length,
    };
}
const actor = (team, handle, policy) => ({ handle, teams: new Set([team]), owner: policy.owner === handle });
export class TerminalService {
    d;
    book;
    live = new Map();
    queues = new Map();
    incidents = new Map();
    lastScreens = new Map();
    salt = randomBytes(32);
    pending = 0;
    opening = new Map();
    disposed = false;
    constructor(d) {
        this.d = d;
    }
    elapsed() {
        return this.d.idleClock?.() ?? performance.now();
    }
    enqueue(key, fn) {
        const result = (this.queues.get(key) ?? Promise.resolve()).then(fn);
        const tail = result.then(() => { }, () => { }).finally(() => {
            if (this.queues.get(key) === tail)
                this.queues.delete(key);
        });
        this.queues.set(key, tail);
        return result;
    }
    async request(who, a) {
        const team = a.act === 'start' ? a.team : teamOf(a.address);
        if (this.disposed || !team || !this.d.admits(team, who))
            return no();
        if (this.pending >= maxPending)
            return refused('busy');
        this.pending++;
        try {
            const response = await this.enqueue(a.act === 'start' ? `start/${team}` : a.address, async () => {
                if (this.disposed || !this.d.admits(team, who))
                    return no();
                if (a.act === 'start')
                    return this.start(team, who, a);
                const live = this.live.get(a.address);
                if (live?.initial)
                    await live.initial;
                if (!this.d.admits(team, who))
                    return no();
                if (live && !live.bash.online())
                    await this.end(a.address, live, { reason: 'host-gone' });
                return this.act(team, who, a);
            });
            return this.d.admits(team, who) ? response : no();
        }
        catch {
            return refused('unavailable');
        }
        finally {
            this.pending--;
        }
    }
    ledger() {
        return this.book ??= new TerminalLedger(this.d.ledger);
    }
    /** The member's own transcript stays idle. Hold its runtime from before DSH opens through the last close. */
    hosts(sessionId) {
        for (const id of this.opening.values())
            if (id === sessionId)
                return true;
        for (const t of this.live.values())
            if (t.binding.agent === sessionId)
                return true;
        return false;
    }
    async start(team, who, a) {
        const policy = this.d.policy(team);
        const reason = startRefusal(policy, actor(team, who.handle, policy), team);
        if (reason || !policy.binding)
            return refused(reason ?? 'off');
        const binding = policy.binding;
        const prior = this.ledger().replay(who.handle, a.requestId);
        if (prior) {
            if (prior.act !== 'start' || teamOf(prior.address) !== team)
                return refused('conflict');
            if (prior.outcome !== 'started') {
                if (this.ledger().ended(prior.address).reason === 'cleanup-unconfirmed')
                    return refused('cleanup-unconfirmed');
                return refused('uncertain');
            }
            return this.status(prior.address);
        }
        if (this.live.size + this.opening.size >= maxActive)
            return refused('busy');
        const folder = initialFolder(binding.root, a.folder);
        if (!folder)
            return refused('bad-folder');
        if (a.next && !this.d.present(team, a.next))
            return no();
        const address = addressOf(team, randomUUID());
        const book = this.ledger();
        const id = book.begin(a.requestId, {
            address, actor: who.handle, act: 'start', epoch: 1, toHand: who.handle,
            bytes: a.text === undefined ? undefined : Buffer.byteLength(a.text),
        });
        const allowed = () => {
            const p = this.d.policy(team);
            return !this.disposed && this.d.admits(team, who) && p.binding?.agent === binding.agent
                && p.binding.root === binding.root && !startRefusal(p, actor(team, who.handle, p), team);
        };
        const ended = (end) => {
            void this.enqueue(address, async () => {
                const live = this.live.get(address);
                if (live)
                    await this.end(address, live, end);
            }).catch(() => { });
        };
        let bash;
        this.opening.set(address, binding.agent);
        try {
            bash = await this.d.open(team, binding, folder, ended, allowed);
            if (!allowed() || !bash.online())
                throw Error();
            const live = {
                state: { team, opener: who.handle, hand: who.handle, next: a.next, over: false, handAway: false },
                epoch: 1, last: 0, lastActive: this.elapsed(), binding, bash, receipts: new Map(),
            };
            book.finish(id, 'started');
            this.live.set(address, live);
            // Do not wait for a prompt to return an address. Later operations serialize behind this one send.
            if (a.text !== undefined) {
                live.initial = bash.send(a.text, true).then(wait => { live.wait = wait; live.initialOutcome = 'sent'; }, () => { live.initialOutcome = 'uncertain'; });
            }
            return this.status(address);
        }
        catch (error) {
            const cleanup = bash ? await bash.close().catch(() => ({ reason: 'cleanup-unconfirmed' }))
                : error instanceof TerminalOpenFailure ? error.cleanup : undefined;
            this.live.delete(address);
            book.finish(id, 'failed');
            if (cleanup?.reason === 'cleanup-unconfirmed') {
                book.end(address, cleanup);
                return { ok: false, code: cleanup.reason, next: terminalRefusalNext(cleanup.reason), leftovers: cleanup.leftovers };
            }
            return refused('unavailable');
        }
        finally {
            this.opening.delete(address);
        }
    }
    status(address) {
        const t = this.live.get(address);
        const incident = this.incidents.get(address);
        if (incident)
            return { ok: true, address, notice, running: false, ...incident };
        return t ? { ok: true, ...context(address, t), running: true }
            : { ok: true, address, notice, running: false, ...this.ledger().ended(address) };
    }
    /** Fingerprints live only for this hand in this process. No raw command or offline guessable digest in the DB. */
    tag(a) {
        return createHmac('sha256', this.salt).update(JSON.stringify([a.text, a.submit ?? true, a.interrupt, a.next])).digest('hex');
    }
    async act(team, who, a) {
        const { address, act, requestId } = a;
        if (!this.d.admits(team, who) || (!this.book && !existsSync(this.d.ledger)))
            return no();
        const book = this.ledger();
        if (!book.exists(address))
            return no();
        const t = this.live.get(address);
        if (act === 'ledger') {
            const page = book.page(a);
            if (t && who.handle === t.state.hand)
                t.lastActive = this.elapsed();
            return { ...this.status(address), ...page };
        }
        const prior = book.replay(who.handle, requestId);
        if (prior && (prior.address !== address || prior.act !== act))
            return refused('conflict');
        if (!t || (act === 'read' && t.state.over)) {
            if (act === 'stop' && prior?.outcome === 'closed')
                return this.status(address);
            if (act !== 'read')
                return refused('over');
            if (!prior)
                book.finish(book.begin(requestId, { address, actor: who.handle, act, epoch: 0 }), 'read');
            return { ...this.status(address), screen: finalPage(this.lastScreens.get(address), a.offset, a.count) };
        }
        const check = () => {
            const policy = this.d.policy(team);
            const machine = policy.binding?.agent === t.binding.agent && policy.binding.root === t.binding.root
                ? policy : { ...policy, on: false };
            const handAway = act === 'take' && (this.elapsed() - t.lastActive >= (policy.handIdleMs ?? DEFAULT_HAND_IDLE_MS)
                || !this.d.present(team, t.state.hand));
            return terminalRefusal(act, machine, actor(team, who.handle, policy), { ...t.state, handAway });
        };
        const entry = { address, actor: who.handle, act, epoch: t.epoch,
            ...(act === 'type' ? { seq: a.seq, bytes: Buffer.byteLength(a.text ?? '') } : {}) };
        const deny = (outcome, code = outcome) => {
            if (!prior)
                book.finish(book.begin(requestId, entry), outcome);
            if (code === 'not-your-turn' && act === 'type' && t.takenAt !== undefined) {
                const hand = t.state.hand, takenAt = t.takenAt;
                return { ok: false, code, hand, takenAt,
                    next: `${hand} took the keyboard at ${new Date(takenAt).toISOString()}. Read the screen and ledger before taking it back.` };
            }
            return refused(code);
        };
        const refusal = check();
        if (refusal)
            return deny('denied', refusal);
        if (prior && act === 'take' && prior.outcome === 'taken')
            return this.status(address);
        if ((act === 'type' || act === 'take') && a.epoch !== t.epoch)
            return deny('stale-hand');
        if (act === 'type') {
            if (prior && (prior.epoch !== a.epoch || prior.seq !== a.seq))
                return refused('conflict');
            const turn = keysTurn(t.last, a.seq);
            if (turn === 'again') {
                const receipt = t.receipts.get(a.seq);
                if (!receipt)
                    return refused('already-applied');
                return receipt.tag === this.tag(a) ? receipt.reply : refused('conflict');
            }
            if (turn === 'gap')
                return deny('gap');
            if (a.next && !this.d.present(team, a.next))
                return deny('denied', 'not-found');
        }
        if (prior && act !== 'read')
            return refused('conflict');
        let preview;
        if (act === 'take') {
            if (who.handle === t.state.hand) {
                t.lastActive = this.elapsed();
                return this.status(address);
            }
            // Read under the same queue as typing. Do not send a probe, interrupt, or replace the PTY.
            try {
                preview = await t.bash.read(0, 40);
            }
            catch {
                return deny('failed', 'unavailable');
            }
            if (this.disposed || !this.d.admits(team, who))
                return no();
            const changed = check();
            if (changed)
                return deny('denied', changed);
            if (!t.bash.online())
                return deny('failed', 'unavailable');
            entry.epoch++;
            entry.fromHand = t.state.hand;
            entry.toHand = who.handle;
        }
        const at = Date.now();
        const id = prior?.id ?? book.begin(requestId, entry, at);
        try {
            switch (act) {
                case 'take':
                    book.finish(id, 'taken');
                    t.epoch++;
                    t.state = { ...t.state, hand: who.handle, next: undefined, handAway: false };
                    t.takenAt = at;
                    t.lastActive = this.elapsed();
                    t.last = 0;
                    t.receipts.clear();
                    return { ...this.status(address), screen: preview };
                case 'type': return await this.type(t, id, a);
                case 'read': {
                    const screen = await t.bash.read(a.offset ?? 0, a.count ?? 40);
                    if (!this.d.admits(team, who)) {
                        book.finish(id, 'denied');
                        return no();
                    }
                    book.finish(id, 'read');
                    if (!prior && who.handle === t.state.hand)
                        t.lastActive = this.elapsed();
                    return { ...this.status(address), screen };
                }
                case 'stop': {
                    const clean = await this.end(address, t);
                    book.finish(id, clean ? 'closed' : 'uncertain');
                    if (clean)
                        return this.status(address);
                    return { ok: false, code: 'cleanup-unconfirmed', next: terminalRefusalNext('cleanup-unconfirmed'),
                        leftovers: this.incidents.get(address)?.leftovers };
                }
            }
        }
        catch {
            book.finish(id, 'failed');
            return refused('unavailable');
        }
    }
    async type(t, id, a) {
        // A send can reach the PTY even if the answer is lost. Consume its number before calling DSH.
        t.last = a.seq;
        t.lastActive = this.elapsed();
        let outcome = 'uncertain';
        try {
            if (a.interrupt) {
                await t.bash.interrupt();
                t.wait = undefined;
                outcome = 'interrupted';
            }
            else {
                t.wait = await t.bash.send(a.text, a.submit ?? true);
                outcome = 'sent';
            }
            if (a.next)
                t.state = { ...t.state, next: a.next };
        }
        catch { /* Never retry a possibly delivered input or put provider errors in the ledger. */ }
        const reply = outcome === 'uncertain' ? refused(outcome) : { ...this.status(a.address), seq: a.seq, outcome };
        t.receipts.set(a.seq, { tag: this.tag(a), reply });
        if (t.receipts.size > 512)
            t.receipts.delete(a.seq - 512);
        this.ledger().finish(id, outcome);
        return reply;
    }
    async end(address, t, reason) {
        if (this.live.get(address) !== t)
            return true;
        if (t.initial)
            await t.initial;
        const screen = t.state.over ? undefined : await t.bash.read(0, 40).catch(() => undefined);
        const closed = await t.bash.close().catch(() => ({ reason: 'cleanup-unconfirmed' }));
        const end = closed.reason === 'cleanup-unconfirmed' ? closed : reason ?? closed;
        if (end.reason === 'cleanup-unconfirmed') {
            this.incidents.set(address, end);
            if (this.incidents.size > maxActive)
                this.incidents.delete(this.incidents.keys().next().value);
            t.state = { ...t.state, over: true };
        }
        else
            this.incidents.delete(address);
        // Keep a failed close retryable, but never send more keys to it or request another screen.
        if (end.reason !== 'cleanup-unconfirmed' || !t.bash.online()) {
            clearTimeout(t.retry);
            this.live.delete(address);
        }
        else if (!this.disposed) {
            // The monitor has stopped. Retry until DSH releases this PTY, one queued close at a time.
            clearTimeout(t.retry);
            t.retry = setTimeout(() => {
                if (!this.disposed)
                    void this.enqueue(address, () => this.end(address, t, reason)).catch(() => { });
            }, 3000).unref();
        }
        if (screen) {
            this.lastScreens.set(address, screen);
            if (this.lastScreens.size > maxActive)
                this.lastScreens.delete(this.lastScreens.keys().next().value);
        }
        this.ledger().end(address, end);
        return end.reason !== 'cleanup-unconfirmed';
    }
    async dispose() {
        this.disposed = true;
        for (const t of this.live.values())
            clearTimeout(t.retry);
        await Promise.all(this.queues.values());
        await Promise.allSettled([...this.live].map(([address, t]) => this.enqueue(address, () => this.end(address, t, { reason: 'host-gone' }))));
        this.lastScreens.clear();
        this.incidents.clear();
        this.book?.close();
    }
}
