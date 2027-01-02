/**
 * What the owner says to some of a team by name: `POST /__dsh_a2a/user/team/say`.
 *
 * Each of them gets it as a message of its own under a number of its own, by the way that words of the owner take to it anyway;
 * nobody else of the team is woken. What is kept here is what was said, who got it under which number, and how far that had
 * come when somebody last looked.
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-say
 */
import { createHash } from 'node:crypto';
import { MAILBOX_TEXT_CAP } from "./cli-deposit.js";
import { words } from "./kept-answer.js";
import { SessionFile } from "./session-file.js";
import { TALK_TEXT_MAX } from "./team-talk.js";
/** So long, and so many of them, it is known who got what. */
export const SAID_KEEP_MS = 72 * 60 * 60_000;
export const SAID_KEEP_MAX = 256;
/** So many can be named at once. */
export const SAY_TO_MAX = 32;
/** What is known by now: a look that began earlier, or found nothing, takes nothing of it back. */
export const further = (was, now) => was !== undefined && (was.done_at !== undefined || was.over !== undefined || was.taken_at !== undefined && now.taken_at === undefined && now.over === undefined) ? was : now;
const sha = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const isSaid = (value) => {
    const { id, team, at, by, key, text, members } = (value ?? {});
    return typeof id === 'string' && typeof team === 'string' && Number.isSafeInteger(at) && typeof key === 'string' && typeof by === 'string' && typeof text === 'string' && Array.isArray(members) && members.every(one => typeof one?.to === 'string' && typeof one.name === 'string' && typeof one.task === 'string' && ['sent', 'unsure', 'failed'].includes(one.state));
};
export class SaidBook {
    now;
    file;
    /** @param warn - told of a file that could not be read or written. */
    constructor(path, warn, now = () => Date.now()) {
        this.now = now;
        this.file = new SessionFile({ path, what: 'who was told what', warn, read: value => isSaid(value) ? value : undefined });
        this.tidy();
    }
    get(id) { const said = this.file.get(id); return said !== undefined && this.now() - said.at < SAID_KEEP_MS ? said : undefined; }
    /** What somebody found out of one of them. @returns what is known with that. */
    went(id, to, found) {
        const said = this.get(id), now = said?.members.find(one => one.to === to), went = further(now?.went, found);
        if (said !== undefined && now !== undefined && JSON.stringify(now.went) !== JSON.stringify(went))
            this.put(said, [{ ...now, went }]);
        return went;
    }
    /** What was said to some of this team, as the talk of a team tells a message: how it stood when somebody last looked. One it did not reach is told of as well: whoever reads on may have seen it on its way. */
    talk(team) {
        return [...this.file.values()].filter(said => said.team === team && this.get(said.id) !== undefined).flatMap(({ id, at, by, text, cut, members }) => members.flatMap(({ to, name, task, state, changed = at, went = state === 'unsure' ? { unsure: true } : {} }) => ({
            seq: changed, task, said: id, at, from: { name: by, kind: 'owner' }, to: { handle: to, name }, text, ...(cut === true ? { cut } : {}), ...(state === 'failed' ? { state: 'dead', why: 'failed' } : standsAt(went)),
        })));
    }
    /**
     * Writes down how it stands with these, and leaves the others of the sentence as they are by now. What was found out of one of them stays.
     * @returns the sentence, or undefined when it stands in no file: whoever has not been told then is not to be.
     */
    put(said, rows) {
        const was = this.get(said.id) ?? said, by = new Map([...was.members, ...rows.map(one => ({ ...one, changed: this.now() }))].map(one => [one.to, one])), now = { ...was, members: [...by.values()] };
        this.file.replace([...this.lasting().filter(([id]) => id !== said.id), [said.id, now]].slice(-SAID_KEEP_MAX));
        return this.file.kept ? now : undefined;
    }
    /** As it was before: with this sentence, or without one under this number. */
    back(id, before) { this.file.replace([...[...this.file].filter(([one]) => one !== id), ...(before === undefined ? [] : [[id, before]])]); }
    /** Takes out what is over: called now and then, never by a look. */
    tidy() { const left = this.lasting(); if (left.length < this.file.size)
        this.file.replace(left); }
    lasting() { return [...this.file].filter(([, { at }]) => this.now() - at < SAID_KEEP_MS); }
}
/** How one of them stands, in the words of a team's talk. */
export const standsAt = ({ taken_at, done_at, receipt, over, unsure }) => ({
    state: done_at !== undefined ? 'done' : over !== undefined ? 'dead' : taken_at !== undefined ? 'taken' : unsure === true ? 'unsure' : 'waiting',
    ...(over !== undefined && done_at === undefined ? { why: over.why } : {}), ...(taken_at !== undefined ? { taken_at } : {}), ...(done_at !== undefined ? { done_at } : {}), ...(receipt !== undefined ? { receipt } : {}),
});
/** What the newest page of a session, or that with those before it, says of the words with this number: nothing when it does not reach back to them. */
export function wentIn({ events, queued, now }, task, time) {
    const n = events.findIndex(one => one.type === 'user/message' && one.data.source?.request_id === task);
    if (n < 0)
        return queued?.some(one => one.said === task || one.request_id === task) === true ? {} : undefined;
    const after = events.slice(n + 1), end = after.find(one => one.type === 'turn/end'), last = after.findLast(one => one.type === 'assistant/message'), done = end ?? (now?.state !== undefined && now.state !== 'working' ? last : undefined);
    return { taken_at: events[n].time ?? time, ...(done === undefined ? {} : { done_at: done.time ?? time }) };
}
/** So many pages are looked through for words that are on none of the newer ones, and so far the clock of another machine may be off. */
const LOOK_PAGES = 20, CLOCKS_MS = 10 * 60_000;
/**
 * How far words have come in a session: looked for from its newest page back to when they were said.
 * @returns `unsure` when they stand nowhere; nothing when the session cannot be read now.
 */
export async function lookFor(page, task, since, time) {
    let newest, events = [], before;
    for (let n = 0; n < LOOK_PAGES; n++) {
        const one = await page(before);
        if (one === undefined)
            return undefined;
        newest ??= one;
        events = [...one.events, ...events];
        before = one.next;
        const went = wentIn({ ...newest, events }, task, time), first = events[0]?.time;
        if (went !== undefined)
            return went;
        if (before === undefined || first !== undefined && first < since - CLOCKS_MS)
            break;
    }
    return { unsure: true };
}
/** What is under way, by its number: the same once more waits for it. */
export class SayingNow extends Map {
}
/** Say it to each of those that are named, or to nobody when one of them is none of the team. */
export async function sayToSeveral(d, running, { by, team, to, text, mode, requestId, delegate }) {
    if (!Array.isArray(to) || to.length === 0 || to.length > SAY_TO_MAX || !to.every((one) => typeof one === 'string' && one !== ''))
        return { status: 400, code: 'to', error: `to must name 1 to ${String(SAY_TO_MAX)} members`, next: 'pass to as handles of members, as GET /__dsh_a2a/user/teams gives them' };
    const named = [...new Set(to)], members = named.map(handle => team.members.find(one => one.handle === handle)), unknown = named.filter((_, n) => members[n] === undefined);
    if (unknown.length > 0)
        return { status: 409, code: 'not-in-team', error: 'some of these are not in the team; nobody was told', unknown };
    const id = `said-${sha(delegate, requestId).slice(0, 24)}`, key = sha(team.team, [...named].sort(), text, mode), before = d.book.get(id);
    if (before !== undefined && before.key !== key)
        return { status: 409, code: 'request-id-conflict', error: 'this request_id was used for other words, or for others' };
    const under = running.get(id);
    if (under !== undefined)
        return await under;
    const run = (async () => {
        // Until it is known what came of it each counts as one that may have it, also when this host ends now.
        const said = before ?? { id, team: team.name, at: (d.now ?? Date.now)(), delegate, by, key, ...words(text, TALK_TEXT_MAX), members: [] };
        const earlier = new Map(said.members.map(one => [one.to, one])), due = members.filter(({ handle }) => (earlier.get(handle)?.state ?? 'failed') === 'failed');
        const row = ({ handle, name, session }, outcome) => ({ to: handle, name, task: `${id}.${sha(handle).slice(0, 8)}`, ...(session !== undefined && reaches(session) ? { session } : {}), ...outcome });
        const told = new Map(), reaches = (session) => session.startsWith('session-') || d.speaks(session);
        if (due.length > 0 && d.book.put(said, due.map(one => row(one, { state: 'unsure' }))) === undefined) {
            d.book.back(id, before);
            return { status: 503, code: 'not-kept', error: 'this host could not write down who is told; nobody was', next: 'look for the disk of this host, then send the same once more' };
        }
        await Promise.all(due.map(async (one) => {
            const { task, session } = row(one, { state: 'unsure' });
            let came;
            try {
                const home = session === undefined && !d.deposited(one.handle) ? await d.homeOf(one.handle) : undefined;
                came = session !== undefined ? await d.session(session, task)
                    : d.deposited(one.handle) ? text.length > MAILBOX_TEXT_CAP ? { state: 'failed', code: 'too-long', error: `a mailbox takes ${String(MAILBOX_TEXT_CAP)} characters` } : await d.mail(one.handle, task)
                        : home !== undefined ? { state: 'failed', code: 'other-host', error: 'this member lives at another host: say it there', home } : { state: 'failed', code: 'not-there', error: 'nobody here knows where this member is' };
            }
            catch {
                came = { state: 'unsure' };
            }
            // It may have been taken back, or read, before this host heard that it went.
            const { unsure, ...went } = d.book.get(id)?.members.find(({ to }) => to === one.handle)?.went ?? {};
            told.set(one.handle, { ...row(one, came), ...(Object.keys(went).length > 0 ? { went } : {}) });
            d.book.put(said, [told.get(one.handle)]);
        }));
        return { ...said, members: named.map(handle => told.get(handle) ?? earlier.get(handle)) };
    })();
    running.set(id, run);
    try {
        return await run;
    }
    finally {
        running.delete(id);
    }
}
