/** Single Windows host, private to the node. The caller binds the roster, never a tool argument. */
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DiskError, address, invalid, isCommit, keys, missing, pieceName, uri } from "./address.js";
import { allowFile, allowText, differences, look, put, scan, stage } from "./files.js";
import { History, nonce } from "./history.js";
import { LayerFS } from "./layerfs.js";
// WinFsp can return ENOENT when enumerating an empty volume root. An actual
// subdirectory has ordinary empty-folder semantics. Never convert ENOENT to [].
async function folder(drive) {
    const root = join(drive.path, 'files');
    const stat = await lstat(root).catch(() => { throw new DiskError('unavailable'); });
    if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new DiskError('unavailable');
    return root;
}
async function checkedFolder(drive) {
    const path = await folder(drive);
    const outside = (await readdir(drive.path)).filter(name => name !== 'files');
    if (outside.length)
        throw new DiskError('dirty', { paths: outside.map(name => '/' + name).sort() });
    return path;
}
// A single node can have several callers bound to the same disk.
const active = new Set();
export class TeamDisk {
    #team;
    #members;
    #store;
    #history;
    #seed;
    constructor(config, store, seed) {
        this.#team = config.team;
        this.#members = new Set(config.members);
        this.#store = store;
        this.#history = new History(config.directory);
        this.#seed = seed;
    }
    // A new directory only. The CLI also checks the current user's private NTFS parent.
    static async create(config) {
        const { directory, team, executable } = config;
        if (!isAbsolute(directory) || !team)
            invalid();
        const home = join(directory, 'root');
        const input = join(directory, 'seed');
        const store = new LayerFS(executable, home);
        await mkdir(directory);
        await mkdir(home);
        await mkdir(input);
        await mkdir(join(input, 'files'));
        const seed = await store.fork(await store.initialize(input), 'seed');
        const disk = new TeamDisk(config, store, seed);
        await disk.#history.initialize();
        await writeFile(join(directory, 'team.json'), JSON.stringify({ format: 1, team, seed }), { flag: 'wx', mode: 0o600, flush: true });
        return disk;
    }
    static async connect(config) {
        const store = new LayerFS(config.executable, join(config.directory, 'root'));
        const { format, team, seed } = JSON.parse(await readFile(join(config.directory, 'team.json'), 'utf8'));
        if (format !== 1 || team !== config.team || seed?.branch !== 'seed' || !isCommit(seed.commit))
            missing();
        return new TeamDisk(config, store, seed);
    }
    #receipt(row) {
        const { member, piece, message, commit: version } = row;
        return { member, piece, message, version, at: uri(this.#team, row, version) };
    }
    async #published(self, text) {
        const ref = address(this.#team, self, text);
        if (!this.#members.has(ref.member))
            missing();
        return { ref, saved: await this.#history.at(ref, ref.version) };
    }
    async #read(pin, use) {
        const drive = await this.#store.mount(pin, true);
        try {
            return await use(await folder(drive));
        }
        finally {
            await this.#store.unmount(drive);
        }
    }
    async #look(self, request) {
        keys(request, ['at', 'find']);
        const { at, find } = request;
        if (at === undefined) {
            if (find !== undefined)
                invalid();
            const rows = await this.#history.list();
            return { kind: 'pieces', pieces: rows.filter(r => this.#members.has(r.member)).map(r => this.#receipt(r)) };
        }
        const { ref, saved } = await this.#published(self, at);
        const result = await this.#read(saved, root => look(root, ref.path, find));
        return { ...this.#receipt(saved), at: uri(this.#team, ref, saved.commit, ref.path), ...result };
    }
    async #open(member, request) {
        keys(request, ['piece', 'from', 'ifVersion']);
        const { from, ifVersion } = request;
        const ref = { member, piece: pieceName(request.piece) };
        const head = await this.#history.latest(ref);
        const seen = head?.commit ?? null;
        if (ifVersion !== undefined && ifVersion !== seen)
            throw new DiskError('conflict', { last: head?.commit });
        let source = head ?? this.#seed;
        if (from !== undefined) {
            const other = await this.#published(member, from);
            if (other.ref.path)
                invalid();
            // Opening an old version of my own piece restores into a draft. Only save advances it.
            if (head && (other.ref.member !== member || other.ref.piece !== ref.piece || ifVersion !== seen))
                invalid();
            source = other.saved;
        }
        const work = nonce();
        const drive = await this.#store.mount(await this.#store.fork(source, 'work-' + work), false);
        try {
            const path = await folder(drive);
            await this.#history.remember(work, { ...ref, drive, seen, saved: source });
            return { work, path, version: seen, openedFrom: source.commit };
        }
        catch (error) {
            await this.#store.unmount(drive);
            throw error;
        }
    }
    async #withDraft(member, work, fn) {
        const draft = await this.#history.resume(member, work);
        if (active.has(work))
            throw new DiskError('busy');
        active.add(work);
        try {
            try {
                await this.#store.check(draft.drive);
            }
            catch {
                const last = await this.#history.latest(draft);
                throw new DiskError('unavailable', { last: last?.commit });
            }
            return await fn(draft);
        }
        finally {
            active.delete(work);
        }
    }
    // Only the private staging branch is committed. Never overwrite the editor's drive.
    async #submit(ref, expected, source, message, fill, work) {
        allowText('message', message);
        if (message.includes('\0'))
            invalid();
        const head = await this.#history.expect(ref, expected);
        const attempt = nonce();
        const pin = await this.#store.fork(head ?? source, 'v-' + attempt);
        const drive = await this.#store.mount(pin, false);
        const intent = {
            member: ref.member, piece: ref.piece, order: (head?.order ?? 0) + 1, previous: expected,
            branch: pin.branch, base: pin.commit, attempt, message, workspace: drive.workspace, work,
        };
        let submitted = false;
        try {
            let commit;
            try {
                await fill(await folder(drive));
                await this.#history.expect(ref, expected);
                await this.#history.begin(intent);
                submitted = true;
                commit = await this.#store.commit(drive, attempt, message);
            }
            finally {
                await this.#store.unmount(drive);
            }
            return await this.#settle(intent, commit);
        }
        catch (err) {
            if (!submitted || (err instanceof DiskError && err.code === 'conflict'))
                throw err;
            throw new DiskError('unresolved', { last: (await this.#history.latest(ref))?.commit, attempt });
        }
    }
    // The winning slot cannot be replaced. Keep a losing, confirmed commit
    // for inspection without retrying it as an unfinished save on every start.
    async #settle(intent, commit) {
        let saved;
        try {
            saved = intent.previous === commit
                ? await this.#history.expect(intent, commit) ?? missing()
                : await this.#history.publish(intent, commit);
        }
        catch (error) {
            if (error instanceof DiskError && error.code === 'conflict') {
                await this.#history.retain(intent, commit);
                throw new DiskError('conflict', { last: error.last, attempt: intent.attempt });
            }
            throw error;
        }
        await this.#history.finish(intent);
        return saved;
    }
    async #write(member, request) {
        keys(request, ['at', 'text', 'ifVersion', 'message']);
        const ref = address(this.#team, member, request.at);
        if (ref.member !== member)
            missing();
        if (!ref.path || (request.ifVersion !== null && !isCommit(request.ifVersion))
            || (ref.version !== undefined && ref.version !== request.ifVersion))
            invalid();
        const { text } = request;
        allowFile(ref.path, text);
        const saved = await this.#submit(ref, request.ifVersion, this.#seed, request.message ?? 'write', dir => put(dir, ref.path, text));
        return { ...this.#receipt(saved), at: uri(this.#team, ref, saved.commit, ref.path) };
    }
    async #save(member, request) {
        keys(request, ['work', 'message']);
        const { work, message } = request;
        return this.#withDraft(member, work, async (draft) => {
            const saved = await this.#submit(draft, draft.seen, draft.saved, message ?? 'save', async (dir) => {
                await stage(await checkedFolder(draft.drive), dir);
                await checkedFolder(draft.drive);
                await this.#store.check(draft.drive);
            }, work);
            return this.#receipt(saved);
        });
    }
    async #close(member, request) {
        keys(request, ['work']);
        const { work } = request;
        return this.#withDraft(member, work, async (draft) => {
            const saved = await this.#read(draft.saved, scan);
            const paths = differences(saved, await scan(await checkedFolder(draft.drive)));
            if (paths.length)
                throw new DiskError('dirty', { paths, last: draft.seen ?? undefined });
            await this.#store.unmount(draft.drive);
            await this.#history.forget(work);
            return { closed: true, version: draft.seen };
        });
    }
    // Node startup only, after the previous writer stopped. Query, never submit the same save again.
    async recover() {
        const outcomes = [];
        for (const intent of await this.#history.pending()) {
            const { attempt, member, piece } = intent;
            try {
                const pin = { branch: intent.branch, commit: intent.base };
                const commit = await this.#store.result(pin, attempt);
                const staging = await this.#store.releaseStaging(intent.workspace, { branch: intent.branch, commit });
                const saved = await this.#settle(intent, commit);
                outcomes.push({ attempt, state: 'saved', staging, ...this.#receipt(saved) });
            }
            catch (err) {
                const state = err instanceof DiskError && err.code === 'conflict' ? 'conflict' : 'unresolved';
                outcomes.push({ attempt, state, member, piece, last: (await this.#history.latest(intent))?.commit });
            }
        }
        return outcomes;
    }
    // For the single-host trial, the node supplies two simulated roster entries.
    forMember(member) {
        if (!this.#members.has(member))
            missing();
        return {
            look: (request = {}) => this.#look(member, request),
            write: (request) => this.#write(member, request),
            open: (request) => this.#open(member, request),
            save: (request) => this.#save(member, request),
            close: (request) => this.#close(member, request),
        };
    }
}
