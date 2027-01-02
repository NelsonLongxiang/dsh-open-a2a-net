/**
 * What this host asks a machine that opens no port. The report program there (`a2a-net user report --interval`) waits here for the next
 * question and brings what came of it: a page of a session, read from the log on its own disk, how it went to type the owner's words
 * into a session's window (`--say`), a held-session action (`--open`), or a file of a session (`--files`). All pass through this host's memory and are kept nowhere.
 * @module @nelsonlongxiang/dsh-open-a2a-net/machine-asks
 */
import { randomUUID } from 'node:crypto';
import { readDid } from "./harness-sessions.js";
/** How long a machine waits here before it asks anew. */
export const MACHINE_WAIT_MS = 25_000;
/** How long whoever asks waits for a machine. */
export const MACHINE_ANSWER_MS = 10_000;
/** How long whoever asks for something to be done waits: a harness may have to start first. */
export const MACHINE_DOES_MS = 30_000;
/** Questions slower than this (or unanswered / late) write one diagnostic line to `a2a/plugin.log` (id, kind, timestamps only). */
export const MACHINE_SLOW_MS = 5_000;
/** A page is at most a megabyte of characters. */
export const ANSWER_BODY_MAX_BYTES = 4 * 1024 * 1024;
/** A machine that waited here this long ago is taken to come back at once: between two waits it reads a page. */
const AWAY_MS = 30_000;
/** How long timed-out ask ids are remembered to report how late a subsequent answer arrived. */
const LATE_KEEP_MS = 10 * 60_000;
const LATE_MOST = 200;
/** Questions that may stand in one line. */
const LINE_MOST = 16;
const UNREADABLE_DID = { ok: false, code: 'failed' };
/** What a machine says it comes for. */
export const askedFor = (value) => value === 'say' || value === 'does' || value === 'file' ? value : 'page';
const iso = (ms) => new Date(ms).toISOString();
const kindOf = (what, question) => what === 'does' && question.does !== undefined ? `does:${question.does.do}` : what;
export class MachineAsks {
    now;
    warn;
    lines = new Map();
    open = new Map();
    picked = new Map();
    late = new Map();
    constructor(now = () => Date.now(), warn) {
        this.now = now;
        this.warn = warn;
    }
    /** The next question for a reporter (`reporterOf`); undefined when none came in `ms`, or when whoever waits has gone. */
    async next(reporter, gone, what = 'page', ms = MACHINE_WAIT_MS, alive) {
        const isAlive = () => !gone.aborted && (alive === undefined || alive());
        const at = this.now();
        for (const [k, l] of this.lines)
            if (l.asks.length === 0 && l.waits.length === 0 && at - l.at >= AWAY_MS)
                this.lines.delete(k);
        const line = this.lines.get(`${reporter} ${what}`) ?? { asks: [], waits: [], at };
        this.lines.set(`${reporter} ${what}`, line);
        if (!isAlive())
            return undefined;
        line.at = at;
        line.lastPollAt = at;
        const ready = line.asks.shift();
        if (ready !== undefined) {
            this.picked.set(ready.id, at);
            return ready;
        }
        return await new Promise(resolve => {
            const waiter = {
                alive: isAlive,
                give: (ask) => {
                    clearTimeout(timer);
                    gone.removeEventListener('abort', leave);
                    const idx = line.waits.indexOf(waiter);
                    if (idx >= 0)
                        line.waits.splice(idx, 1);
                    const nowAt = this.now();
                    if (ask !== undefined || isAlive())
                        line.at = nowAt;
                    if (ask !== undefined)
                        this.picked.set(ask.id, nowAt);
                    resolve(ask);
                },
            };
            const leave = () => waiter.give(undefined), timer = setTimeout(leave, ms);
            line.waits.push(waiter);
            if (!isAlive())
                leave();
            else
                gone.addEventListener('abort', leave);
        });
    }
    /** Whether a reporter can be asked for this now. */
    hears(reporter, what = 'page') {
        const line = this.lines.get(`${reporter} ${what}`);
        return line !== undefined && (line.waits.some(waiter => waiter.alive()) || this.now() - line.at < AWAY_MS);
    }
    /** Put a question to a reporter: what it brings back, as it brings it. Undefined when that did not come in time. */
    async ask(reporter, session, asked, what = 'page', ms = MACHINE_ANSWER_MS) {
        return await this.enqueue(reporter, { ...asked, id: randomUUID(), session }, what, ms);
    }
    /** Ask a reporter to do something with a session it holds open. Undefined when no answer came in time. */
    async does(reporter, what, request, browser, ms = MACHINE_DOES_MS) {
        const question = { id: randomUUID(), does: what, ...(request !== undefined ? { request } : {}), ...(browser !== undefined ? { browser } : {}) };
        const came = await this.enqueue(reporter, question, 'does', ms);
        return came === undefined ? undefined : readDid(what, came.did) ?? UNREADABLE_DID;
    }
    /** The answer a machine brings. False when nobody waits for it any more. */
    answer(id, answer) {
        const done = this.open.get(id);
        if (done !== undefined) {
            done(answer);
            return true;
        }
        const missed = this.late.get(id);
        if (missed !== undefined) {
            this.late.delete(id);
            const at = this.now(), lateMs = Math.max(0, at - missed.timedOutAt), totalMs = Math.max(0, at - missed.askedAt);
            this.warn?.(`a2a machine-ask: id=${id} kind=${missed.kind} asked=${iso(missed.askedAt)} answered=${iso(at)} late_ms=${lateMs} total_ms=${totalMs}`);
        }
        return false;
    }
    /** This host goes away: nobody is kept waiting. */
    end() {
        for (const line of this.lines.values())
            for (const waiter of [...line.waits])
                waiter.give(undefined);
        for (const done of [...this.open.values()])
            done(undefined);
    }
    rememberLate(id, entry) {
        const cutoff = entry.timedOutAt - LATE_KEEP_MS;
        for (const [k, v] of this.late)
            if (v.timedOutAt < cutoff)
                this.late.delete(k);
        this.late.set(id, entry);
        while (this.late.size > LATE_MOST) {
            const oldest = this.late.keys().next().value;
            if (oldest === undefined)
                break;
            this.late.delete(oldest);
        }
    }
    async enqueue(reporter, question, what, ms) {
        const askedAt = this.now(), kind = kindOf(what, question);
        const line = this.lines.get(`${reporter} ${what}`);
        if (line === undefined || !this.hears(reporter, what) || line.asks.length >= LINE_MOST) {
            const last = line?.lastPollAt !== undefined ? iso(line.lastPollAt) : 'never';
            const reason = line === undefined || !this.hears(reporter, what) ? 'not-heard' : 'line-full';
            this.warn?.(`a2a machine-ask: id=${question.id} kind=${kind} asked=${iso(askedAt)} picked=none last_poll=${last} answered=silent why=${reason} total_ms=0`);
            return undefined;
        }
        return await new Promise(resolve => {
            const done = (answer) => {
                clearTimeout(timer);
                this.open.delete(question.id);
                const at = line.asks.indexOf(question);
                if (at >= 0)
                    line.asks.splice(at, 1);
                const finishedAt = this.now(), totalMs = Math.max(0, finishedAt - askedAt);
                const pickedAt = this.picked.get(question.id);
                this.picked.delete(question.id);
                if (answer === undefined) {
                    this.rememberLate(question.id, { kind, askedAt, timedOutAt: finishedAt });
                    const pick = pickedAt !== undefined ? `picked=${iso(pickedAt)}` : `picked=none last_poll=${line.lastPollAt !== undefined ? iso(line.lastPollAt) : 'never'}`;
                    this.warn?.(`a2a machine-ask: id=${question.id} kind=${kind} asked=${iso(askedAt)} ${pick} answered=silent total_ms=${totalMs}`);
                }
                else if (totalMs > MACHINE_SLOW_MS) {
                    const pick = pickedAt !== undefined ? `picked=${iso(pickedAt)}` : `picked=none`;
                    this.warn?.(`a2a machine-ask: id=${question.id} kind=${kind} asked=${iso(askedAt)} ${pick} answered=${iso(finishedAt)} total_ms=${totalMs}`);
                }
                resolve(answer);
            };
            const timer = setTimeout(done, ms, undefined);
            this.open.set(question.id, done);
            let handed = false;
            while (line.waits.length > 0) {
                const waiter = line.waits[line.waits.length - 1];
                if (!waiter.alive()) {
                    waiter.give(undefined);
                    continue;
                }
                waiter.give(question);
                handed = true;
                break;
            }
            if (!handed)
                line.asks.push(question);
        });
    }
}
