/** Private Windows adapter. There is deliberately no raw CLI operation on a member's disk. */
import { execFile } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DiskError, invalid, isCommit } from "./address.js";
const execute = promisify(execFile);
const project = 'team/disk';
// Separate CLI processes can race a Store check on mount with a branch fork.
// Admit one command per home on this host. The drives and edits stay concurrent.
const admissions = new Map();
function expect(ok) {
    if (!ok)
        throw new DiskError('unresolved');
}
export function volume(reply, pin, readOnly) {
    const { path, workspace } = reply;
    expect(reply.project === project && reply.branch === pin.branch && reply.commit === pin.commit);
    expect(reply.read_only === readOnly && reply.outcome === 'mounted');
    expect(typeof workspace === 'string' && /^host:[a-f0-9]{64}$/.test(workspace));
    expect(typeof path === 'string' && /^[A-Z]:\\$/.test(path));
    return { ...pin, workspace, path, readOnly };
}
export class LayerFS {
    #exe;
    #home;
    constructor(exe, home) {
        if (process.platform !== 'win32' || !isAbsolute(exe) || !isAbsolute(home))
            invalid();
        this.#exe = exe;
        this.#home = resolve(home);
    }
    async #call(...args) {
        const key = this.#home.toLowerCase();
        const before = admissions.get(key);
        let release;
        const done = new Promise(resolve => { release = resolve; });
        admissions.set(key, done);
        try {
            await before;
            return await this.#invoke(args);
        }
        finally {
            if (admissions.get(key) === done)
                admissions.delete(key);
            release();
        }
    }
    async #invoke(args) {
        const env = { LAYERFS_ROOT: this.#home, LAYERFS_CALLER: 'a2a-net' };
        for (const key of ['SystemRoot', 'SystemDrive', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
            'USERPROFILE', 'USERNAME', 'WINDIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PATH', 'LAYERFS_CONSTRUCTION_WORKERS']) {
            if (process.env[key] !== undefined)
                env[key] = process.env[key];
        }
        let raw;
        try {
            const result = await execute(this.#exe, [...args, '--detail', '--json'], {
                cwd: this.#home, windowsHide: true, env, encoding: 'utf8', timeout: 60_000,
            });
            raw = result.stdout;
        }
        catch (e) {
            // A timed-out process may have written a partial response. Never treat it
            // as a definitive refusal or send the command again.
            const failure = e;
            if (failure.killed || failure.signal || failure.code === 'ETIMEDOUT')
                throw new DiskError('unresolved');
            let refusal;
            try {
                refusal = JSON.parse(failure.stderr).error;
            }
            catch { /* no reliable answer */ }
            if (refusal === 'Busy')
                throw new DiskError('busy');
            if (refusal === 'NotFound')
                throw new DiskError('not-found');
            throw new DiskError(refusal === 'Unavailable' ? 'unavailable' : 'unresolved');
        }
        let result;
        try {
            result = JSON.parse(raw);
        }
        catch {
            throw new DiskError('unresolved');
        }
        expect(result && typeof result === 'object' && !Array.isArray(result));
        return result;
    }
    async initialize(seed) {
        await this.#call('home', 'init');
        const store = await this.#call('store', 'create', 'team');
        expect(store.ok && store.profile === 'normal' && store.engine === 'sqlite' && store.machine === 'native');
        const { commit } = await this.#call('project', 'init', project, seed);
        expect(isCommit(commit));
        return { branch: 'main', commit };
    }
    async fork(from, branch) {
        const fork = await this.#call('branch', 'fork', project, branch, from.branch, '--at', from.commit);
        expect(fork.outcome === 'forked' && fork.branch === branch && fork.commit === from.commit);
        return { branch, commit: from.commit };
    }
    async mount(pin, readOnly) {
        const reply = await this.#call('workspace', 'mount', project, pin.branch, '--host', ...(readOnly ? [] : ['--writable']));
        return volume(reply, pin, readOnly);
    }
    async check(drive) {
        const reply = await this.#call('workspace', 'status', drive.workspace);
        const current = volume(reply, drive, drive.readOnly);
        expect(current.workspace === drive.workspace && current.path === drive.path);
    }
    async commit(drive, attempt, message) {
        const saved = await this.#call('workspace', 'commit', drive.workspace, '--attempt', attempt, '--message', 'disk ' + message);
        expect(saved.attempt === attempt && saved.branch === drive.branch && isCommit(saved.commit));
        if (saved.unchanged === true) {
            expect(saved.outcome === 'unchanged' && saved.commit === drive.commit);
        }
        else {
            expect(saved.outcome === 'committed' && saved.merged === false && saved.parent === drive.commit);
            expect(await this.result(drive, attempt) === saved.commit);
        }
        return saved.commit;
    }
    async result(pin, attempt) {
        const record = await this.#call('commit', 'get', project, '--branch', pin.branch, '--attempt', attempt);
        // From a layer, parent is null. From a workspace commit, base still
        // identifies the older layer and parent is the opening commit.
        const parent = record.parent === null ? record.base : record.parent;
        expect(record.branch === pin.branch && parent === pin.commit && record.second_parent === null && isCommit(record.commit));
        return record.commit;
    }
    // After publisher death only. A lost acknowledgement may leave this one
    // private staging drive alive. Never detach a drive merely by its letter.
    async releaseStaging(workspace, pin) {
        let reply;
        try {
            reply = await this.#call('workspace', 'status', workspace);
        }
        catch (error) {
            if (error instanceof DiskError && (error.code === 'unavailable' || error.code === 'not-found'))
                return 'not-observed';
            throw error;
        }
        const drive = volume(reply, pin, false);
        expect(drive.workspace === workspace && /^v-[0-9a-f]{32}$/.test(pin.branch));
        await this.unmount(drive);
        return 'unmounted';
    }
    async unmount(drive) {
        const result = await this.#call('workspace', 'unmount', drive.workspace);
        expect(result.workspace === drive.workspace && result.unmounted === true);
    }
}
