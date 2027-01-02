import { lstatSync, rmdirSync, unlinkSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { heldDirs } from "./held-dir.js";
import { holdChain, holder, manifestIn, manifestOf, placed, stillAt, TICKET_DIR_GRACE_MS, TICKET_DIR_QUIET_MS, TICKET_DIR_WALK_CAP, walk } from "./ticket-dir-retire.js";
/** Rebuilt on demand: installed packages, virtual environments and caches. */
export const PURGE_MIDDLEWARE = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.cache', '.pnpm-store', '.turbo', '.parcel-cache', '.next', '.nuxt']);
/** A directory named like a deliverable or the evidence for one: kept whole, and not searched. */
export const KEEP_DIR = /^(evidences?|reports?|receipts?|deliverables?|exports?|outputs?|results?|final)$|证据|报告|回执|交付|底稿/i;
/** The files tmp/ keeps: documents, data, images, archives and databases. */
export const KEEP_EXT = new Set(['.xlsx', '.xls', '.xlsm', '.csv', '.tsv', '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.md', '.txt', '.html', '.htm', '.json', '.jsonl', '.ndjson', '.xml', '.parquet', '.sqlite', '.sqlite3', '.db', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.zip', '.7z', '.rar', '.tar', '.gz', '.tgz']);
/** A database's side files stay with it: a write-ahead log may hold what is not yet written back. */
const DB_SIDE = /\.(db|sqlite3?)-(wal|shm|journal)$/i;
const HEX32 = /^[0-9a-f]{32}$/;
/** Not searched for middleware: git's store, and build output, which the retirement's walk leaves out too; searching a
 *  large one would reach the walk cap and keep the whole directory. */
const UNSEARCHED = new Set(['.git', 'dist', 'build', 'out', 'coverage', 'target']);
/** A pass starts no target once it has removed this many entries. */
export const PURGE_ENTRY_BUDGET = 200_000;
/** A pause after every this many entries removed... */
export const PURGE_PAUSE_EVERY = 1_000;
/** ...of this long, so the node's other work gets the disk. */
export const PURGE_PAUSE_MS = 100;
/** The host's other work runs after every this many entries removed. */
export const PURGE_YIELD_EVERY = 256;
/** A directory judged with nothing to remove is judged again after this long. */
export const PURGE_RECHECK_MS = TICKET_DIR_QUIET_MS;
const extOf = (name) => { const dot = name.lastIndexOf('.'); return dot > 0 ? name.slice(dot).toLowerCase() : ''; };
/** Whether tmp/ keeps a file (or a link) of this name. */
const keepFile = (name) => KEEP_EXT.has(extOf(name)) || DB_SIDE.test(name);
/** Whether a directory of this name is kept whole: another ticket's, or one named like evidence or reports. */
const keepDir = (name) => HEX32.test(name) || KEEP_DIR.test(name);
const holdsGit = async (dir) => lstat(join(dir, '.git')).then(() => true, () => false);
/** Whether tmp/ keeps an entry, by its own lstat: changed within 24 hours, middleware (its own target), or named to stay. */
const keptInTmp = (name, st, now) => now - st.mtimeMs < TICKET_DIR_QUIET_MS
    || (st.isDirectory() ? PURGE_MIDDLEWARE.has(name) || keepDir(name) : st.isSymbolicLink() ? keepFile(name) || keepDir(name) : keepFile(name));
/** A pass's pacing: PURGE_ENTRY_BUDGET entries, a PURGE_PAUSE_MS pause after every PURGE_PAUSE_EVERY. */
export const purgePacing = (over = {}) => ({ left: PURGE_ENTRY_BUDGET, sincePause: 0, pauseEvery: PURGE_PAUSE_EVERY, pause: () => new Promise(done => setTimeout(done, PURGE_PAUSE_MS)), ...over });
/** Whether git tracks anything under `target` in the repository whose top is `repo`; a git failure is thrown. The path is
 *  taken as it is written (`:(literal)`): a directory named with `*`, `[` or a leading `:` matches only itself. */
async function tracked(repo, target, git) {
    if (repo === '')
        return false;
    return await git(['ls-files', '-z', '--', `:(literal)${relative(repo, target).split(sep).join('/')}`], repo) !== '';
}
/** The outermost middleware directories under `dir`, each with the repository it lies in (see the module comment). */
async function middlewareIn(dir) {
    const found = [];
    const stack = [[dir, await holdsGit(dir) ? dir : '']];
    let seen = 0;
    while (stack.length > 0) {
        const [current, repo] = stack.pop();
        let entries;
        try {
            entries = await readdir(current, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            // A link is no directory here: it is never searched, and never a target.
            if (!entry.isDirectory() || UNSEARCHED.has(entry.name) || keepDir(entry.name))
                continue;
            const path = join(current, entry.name);
            if (PURGE_MIDDLEWARE.has(entry.name)) {
                found.push({ path, repo });
                continue;
            }
            seen += 1;
            if (seen > TICKET_DIR_WALK_CAP)
                return { found, cut: true };
            stack.push([path, await holdsGit(path) ? path : repo]);
        }
    }
    return { found, cut: false };
}
/** How many entries tmp/ would lose as it stands at `now` (thinHeld, counting only); `cut` when the walk passed the cap. */
async function tmpCount(tmp, now) {
    let entries = 0, seen = 0, cut = false;
    /** Whether `dir` would be left empty. */
    const visit = async (dir) => {
        let names;
        try {
            names = await readdir(dir);
        }
        catch {
            return false;
        }
        let left = 0;
        for (const name of names) {
            seen += 1;
            if (seen > TICKET_DIR_WALK_CAP) {
                cut = true;
                return false;
            }
            const path = join(dir, name);
            const st = await lstat(path).catch(() => undefined);
            if (st === undefined)
                continue;
            if (keptInTmp(name, st, now))
                left += 1;
            else if (!st.isDirectory())
                entries += 1;
            else if (await holdsGit(path))
                left += 1;
            else if (await visit(path))
                entries += 1;
            else
                left += 1;
            if (cut)
                return false;
        }
        return left === 0;
    };
    await visit(tmp);
    return { entries, cut };
}
const target = (klass, path, repo, detail) => ({ class: klass, path, repo, status: detail === '' ? 'planned' : 'kept', detail, removedEntries: 0, freedBytes: 0 });
/**
 * Judge what in one ticket's directory goes. Reads only; changes nothing.
 * @param row - a row of the view.
 * @param retire - what the retirement pass decided for it.
 * @param look - what the pass knows.
 * @param acting - whether the retirement acts this pass: then a directory it removes, deletes or moves is left to it, since
 *   a purge first would make it look changed and hold it a day.
 * @returns the row: its targets planned or kept, or why none are looked at.
 */
export async function judgeTicketDirPurge(row, retire, look, acting) {
    const none = (reason) => ({ ticketId: row.ticketId, path: row.path, reason, targets: [] });
    if (acting && retire.action !== 'keep' && retire.action !== 'note-end')
        return none('retiring');
    if (row.state !== 'ended')
        return none(row.state);
    const endedAt = row.endedAt === undefined ? Number.NaN : Date.parse(row.endedAt);
    if (!Number.isFinite(endedAt))
        return none('end-unknown');
    if (look.now - endedAt < TICKET_DIR_GRACE_MS)
        return none('grace');
    const where = await placed(row);
    if (where === undefined)
        return none('not-canonical');
    // A ticket.json naming another ticket, or one the host cannot read, in any layout: the directory may not be this ticket's.
    if ((await manifestOf(where.path, row.ticketId)).state === 'foreign')
        return none('ticket-json-foreign');
    const held = holder(row.ticketId, where.path, look, true);
    if (held !== '')
        return none(held);
    const change = await walk(where.path).catch(() => undefined);
    if (change === undefined)
        return none('not-canonical');
    if (change.cut)
        return none('walk-cut');
    if (look.now - change.newest < TICKET_DIR_QUIET_MS)
        return none('recent-write');
    const middleware = await middlewareIn(where.path);
    if (middleware.cut)
        return none('walk-cut');
    const targets = [];
    for (const { path, repo } of middleware.found) {
        let detail = '';
        try {
            if (look.now - (await lstat(path)).mtimeMs < TICKET_DIR_QUIET_MS)
                detail = 'recent-write';
            else if (await tracked(repo, path, look.git))
                detail = 'tracked';
        }
        catch {
            detail = 'git-error';
        }
        targets.push(target('middleware', path, repo, detail));
    }
    const tmp = join(where.path, 'tmp');
    if ((await lstat(tmp).catch(() => undefined))?.isDirectory() === true) {
        const repo = await holdsGit(where.path) ? where.path : '';
        let detail = '';
        try {
            if (await holdsGit(tmp))
                detail = 'tmp-is-a-repository';
            else if (await tracked(repo, tmp, look.git))
                detail = 'tracked';
            else {
                const count = await tmpCount(tmp, look.now);
                detail = count.cut ? 'walk-cut' : count.entries === 0 ? 'nothing-to-remove' : '';
            }
        }
        catch {
            detail = 'git-error';
        }
        targets.push(target('tmp', tmp, repo, detail));
    }
    return targets.length === 0 ? none('nothing-to-purge') : { ticketId: row.ticketId, path: row.path, reason: '', targets };
}
/** Counts one entry removed, with what it took on disk when nothing else links it, and pauses as the pacing says. */
async function removed(pacing, done, st) {
    done.entries += 1;
    if (st !== undefined && (st.isDirectory() || st.nlink <= 1))
        done.bytes += st.blocks > 0 ? st.blocks * 512 : st.size;
    pacing.left -= 1;
    pacing.sincePause += 1;
    if (pacing.sincePause >= pacing.pauseEvery) {
        pacing.sincePause = 0;
        await pacing.pause();
    }
    else if (pacing.sincePause % PURGE_YIELD_EVERY === 0)
        await new Promise(done => setImmediate(done));
}
/** Removes everything in the held directory `dir`, never following a link (held-dir.ts emptyHeldDir, counted and paced). */
async function emptyHeld(dir, pacing, done) {
    for (const item of dir.list()) {
        const st = lstatSync(dir.at(item.name), { throwIfNoEntry: false });
        if (st === undefined)
            continue;
        // A file or a link is removed as itself; anything else is held first, and a directory swapped for a link meanwhile is
        // then removed as the link it is.
        const sub = item.isFile() || item.isSymbolicLink() ? undefined : dir.child(item.name);
        if (sub === undefined)
            unlinkSync(dir.at(item.name));
        else {
            try {
                await emptyHeld(sub, pacing, done);
            }
            finally {
                sub.close();
            }
            rmdirSync(dir.at(item.name));
        }
        await removed(pacing, done, st);
    }
}
/** Removes from the held tmp/ `dir` what it does not keep at `now` (see the module comment); true when `dir` is left empty.
 *  Each entry is judged by its own lstat, never by the type readdir reports. */
async function thinHeld(dir, now, pacing, done) {
    let left = 0;
    for (const { name } of dir.list()) {
        const st = lstatSync(dir.at(name), { throwIfNoEntry: false });
        if (st === undefined)
            continue;
        if (keptInTmp(name, st, now)) {
            left += 1;
            continue;
        }
        if (!st.isDirectory()) {
            unlinkSync(dir.at(name));
            await removed(pacing, done, st);
            continue;
        }
        // Swapped for a link or a file since the lstat: left.
        const sub = dir.child(name);
        if (sub === undefined) {
            left += 1;
            continue;
        }
        let empty = false;
        try {
            if (!sub.list().some(entry => entry.name === '.git'))
                empty = await thinHeld(sub, now, pacing, done);
        }
        finally {
            sub.close();
        }
        if (!empty) {
            left += 1;
            continue;
        }
        rmdirSync(dir.at(name));
        await removed(pacing, done, st);
    }
    return left === 0;
}
/**
 * Remove what was judged to go, after checking each condition again. A check that fails skips the target; nothing is
 * forced. Each target is reached through directories held open from the root down, so a name swapped meanwhile for a link
 * can take a removal only somewhere else in the same workspace, never out of it.
 * @param row - the row it was judged for.
 * @param judged - the judgement.
 * @param look - a fresh look at what holds tickets now.
 * @param pacing - the pass's budget and pauses.
 * @returns the row, each planned target's status updated.
 */
export async function actOnTicketDirPurge(row, judged, look, pacing) {
    if (!judged.targets.some(t => t.status === 'planned'))
        return judged;
    const skipAll = (detail) => ({ ...judged, targets: judged.targets.map(t => t.status === 'planned' ? { ...t, status: 'skipped', detail } : t) });
    if (!heldDirs())
        return skipAll('no-held-dirs');
    if (pacing.left <= 0)
        return skipAll('budget');
    const where = await placed(row);
    if (where === undefined)
        return skipAll('not-canonical');
    const held = holder(row.ticketId, where.path, look, true);
    if (held !== '')
        return skipAll(held);
    const change = await walk(where.path).catch(() => undefined);
    if (change === undefined)
        return skipAll('not-canonical');
    if (change.cut)
        return skipAll('walk-cut');
    if (look.now - change.newest < TICKET_DIR_QUIET_MS)
        return skipAll('recent-write');
    // Middleware first: tmp/ leaves the middleware in it to its own target.
    const order = [...judged.targets].sort((a, b) => (a.class === b.class ? 0 : a.class === 'middleware' ? -1 : 1));
    const out = [];
    for (const t of order) {
        if (t.status !== 'planned')
            out.push(t);
        else if (pacing.left <= 0)
            out.push({ ...t, status: 'skipped', detail: 'budget' });
        else
            out.push(await actOnTarget(t, row.ticketId, where, look, pacing));
    }
    return { ...judged, targets: out };
}
/** One target of a directory that passed its checks (actOnTicketDirPurge). */
async function actOnTarget(t, ticketId, where, look, pacing) {
    const skip = (detail) => ({ ...t, status: 'skipped', detail });
    const rel = relative(where.path, t.path);
    const inside = rel.split(sep);
    if (rel === '' || isAbsolute(rel) || inside.some(part => part === '..' || part === '.git' || HEX32.test(part) || KEEP_DIR.test(part)))
        return skip('not a target');
    const name = inside.at(-1);
    if (t.class === 'tmp' ? rel !== 'tmp' : !PURGE_MIDDLEWARE.has(name))
        return skip('not a target');
    const parts = relative(where.root, t.path).split(sep);
    const chain = holdChain(where.root, parts);
    if (chain === undefined)
        return skip('not-canonical');
    const done = { entries: 0, bytes: 0 };
    const result = (status, detail = '') => ({ ...t, status, detail, removedEntries: done.entries, freedBytes: done.bytes });
    try {
        const dir = chain.at(-1), parent = chain.at(-2);
        // The ticket's own directory, as held on the way down: its ticket.json read again, never along a path.
        const ticketDir = chain[relative(where.root, where.path).split(sep).length];
        if (manifestIn(ticketDir, ticketId).state === 'foreign')
            return skip('ticket-json-foreign');
        if (t.class === 'tmp' && dir.list().some(entry => entry.name === '.git'))
            return skip('tmp-is-a-repository');
        try {
            if (await tracked(t.repo, t.path, look.git))
                return skip('tracked');
        }
        catch {
            return skip('git-error');
        }
        if (t.class === 'middleware' && look.now - (lstatSync(parent.at(name), { throwIfNoEntry: false })?.mtimeMs ?? look.now) < TICKET_DIR_QUIET_MS)
            return skip('recent-write');
        if (!stillAt(where.root, parts, chain))
            return skip('not-canonical');
        try {
            if (t.class === 'tmp')
                await thinHeld(dir, look.now, pacing, done);
            else {
                await emptyHeld(dir, pacing, done);
                const st = lstatSync(parent.at(name), { throwIfNoEntry: false });
                rmdirSync(parent.at(name));
                await removed(pacing, done, st);
            }
        }
        catch {
            return result('failed', 'error');
        }
        return result('done');
    }
    finally {
        for (const dir of chain)
            dir.close();
    }
}
/** Why a directory or a target is left, when that needs nobody: left to the retirement, settled for now, or nothing to do. */
const SETTLED = new Set(['retiring', 'open', 'unknown', 'grace', 'recent-write', 'nothing-to-purge', 'nothing-to-remove', 'checked']);
/** A pass's purge counts. */
export function tallyPurge(rows) {
    const kept = {};
    let directories = 0, planned = 0, done = 0, skipped = 0, failed = 0, removedEntries = 0, freedBytes = 0;
    const bump = (key) => { kept[key] = (kept[key] ?? 0) + 1; };
    for (const row of rows) {
        if (row.reason !== '') {
            if (!SETTLED.has(row.reason))
                bump(row.reason);
            continue;
        }
        directories += 1;
        for (const t of row.targets) {
            removedEntries += t.removedEntries;
            freedBytes += t.freedBytes;
            if (t.status === 'planned')
                planned += 1;
            else if (t.status === 'done')
                done += 1;
            else if (t.status === 'skipped')
                skipped += 1;
            else if (t.status === 'failed')
                failed += 1;
            else if (!SETTLED.has(t.detail))
                bump(t.detail);
        }
    }
    const sorted = Object.fromEntries(Object.entries(kept).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return { directories, planned, done, skipped, failed, kept: sorted, removedEntries, freedBytes };
}
/**
 * The purge step a retirement pass runs. A directory judged with nothing to remove (nothing found, or every target kept)
 * is not judged again for PURGE_RECHECK_MS: its row says `checked`. Each judgement walks the whole directory, and an
 * ended ticket's directory seldom changes.
 * @param mode - the setting, read at each pass.
 * @param pacing - a pass's budget and pauses (tests).
 * @returns the step.
 */
export function ticketDirPurger(mode, pacing = () => purgePacing()) {
    /** Directory path to when it was last judged with nothing to remove. */
    const settled = new Map();
    const judge = async (row, retire, look, acting) => {
        const at = settled.get(row.path);
        if (at !== undefined && look.now - at < PURGE_RECHECK_MS)
            return { ticketId: row.ticketId, path: row.path, reason: 'checked', targets: [] };
        const judged = await judgeTicketDirPurge(row, retire, look, acting);
        if (judged.reason === 'nothing-to-purge' || (judged.reason === '' && judged.targets.every(t => t.status === 'kept')))
            settled.set(row.path, look.now);
        return judged;
    };
    return { mode, judge, act: actOnTicketDirPurge, pacing, tally: tallyPurge };
}
