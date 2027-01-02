/** A DSH terminal-bash launch specification and lifecycle observations. No PTY or general shell runner here. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ProcessFamily, linuxBirth, processSnapshot } from "./processes.js";
const run = promisify(execFile);
const wrap = ['/usr/bin/bwrap', '--unshare-pid', '--die-with-parent', '--new-session', '--bind', '/', '/',
    '--dev-bind', '/dev', '/dev', '--proc', '/proc', '--'];
/** A distro may ship bwrap but deny user namespaces. Only probe a fixed no-op, never replay the user's command. */
async function canWrap() {
    if (process.platform !== 'linux' || !existsSync(wrap[0]) || !existsSync('/usr/bin/script'))
        return false;
    try {
        await run(wrap[0], [...wrap.slice(1), '/bin/true'], {
            timeout: 2000, maxBuffer: 16_384, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        });
        return true;
    }
    catch {
        return false;
    }
}
export class Guard {
    binding;
    nestedPty;
    shellPath;
    shellArgs;
    control;
    until;
    family;
    startup;
    observed;
    static async prepare(binding, directory, folder) {
        return new Guard(binding, directory, folder, await canWrap());
    }
    constructor(binding, directory, folder, nestedPty = false) {
        this.binding = binding;
        this.nestedPty = nestedPty;
        this.until = performance.now() + binding.lifetimeMs;
        if (process.platform === 'linux' || process.platform === 'darwin') {
            // Do not read or append to the host user's interactive shell history. Keep DSH's prompt markers.
            this.shellPath = '/usr/bin/env';
            const env = ['-u', 'BASH_ENV', '-u', 'ENV', 'HISTFILE=/dev/null', 'HISTSIZE=0', 'INPUTRC=/dev/null',
                'SHELL=/bin/bash', 'HOME=' + folder];
            const bash = ['/bin/bash', '--noprofile', '--norc', '-i'];
            // PID namespace only. The filesystem and network are still the user's, so the trust policy stays on.
            this.shellArgs = this.nestedPty
                ? [...env, ...wrap, '/usr/bin/script', '-qfec', bash.join(' '), '/dev/null']
                : [...env, ...bash];
            return;
        }
        if (process.platform !== 'win32' || !binding.python || !binding.gitBash)
            throw Error();
        const bash = realpathSync.native(binding.gitBash);
        if (!/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(bash) || !existsSync(join(dirname(bash), 'msys-2.0.dll')))
            throw Error();
        this.shellPath = realpathSync.native(binding.python);
        if (!/^python(?:3(?:\.\d+)?)?\.exe$/i.test(basename(this.shellPath)))
            throw Error();
        const script = fileURLToPath(new URL('../../cli/terminal-guard.py', import.meta.url));
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.control = mkdtempSync(join(directory, 'job-'));
        this.shellArgs = ['-I', '-S', '-B', script, bash, String(process.pid), this.control, String(binding.memoryMiB), String(binding.lifetimeMs)];
    }
    state() {
        const path = join(this.control, 'state');
        if (!existsSync(path))
            return;
        const value = JSON.parse(readFileSync(path, 'utf8'));
        if (value.running === true) {
            this.observed = typeof value.programs === 'boolean' ? value.programs : undefined;
            return 'running';
        }
        if (value.running === false && ['memory', 'deadline', 'host-gone', 'shell-exit', 'closed', 'cleanup-unconfirmed'].includes(value.reason)
            && Number.isSafeInteger(value.exitCode)) {
            const leftovers = Array.isArray(value.leftovers) ? value.leftovers.slice(0, 64)
                .filter((p) => Number.isSafeInteger(p?.pid) && typeof p?.name === 'string')
                .map((p) => ({ pid: p.pid, name: basename(p.name).slice(0, 128) })) : [];
            return { reason: value.reason, ...(value.reason === 'closed' ? {} : { exitCode: value.exitCode }),
                ...(leftovers.length ? { leftovers } : {}) };
        }
        throw Error();
    }
    async ready(pid) {
        if (!this.control) {
            if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 2)
                throw Error();
            this.family = new ProcessFamily(pid, process.platform === 'linux' ? linuxBirth : undefined);
            // Capture Bash and its launch helpers before the first input. A quiet PTY can still have a job.
            this.startup = new Set((await this.sample()).alive.map(p => p.pid));
            return;
        }
        const until = performance.now() + 4000;
        while (performance.now() < until) {
            const state = this.state();
            if (state === 'running')
                return;
            if (state)
                break;
            await wait(25);
        }
        throw Error();
    }
    async sample() {
        const sample = this.family.observe(await processSnapshot());
        if (sample.uncertain)
            throw Error();
        return sample;
    }
    async poll() {
        if (this.control) {
            const state = this.state();
            if (!state)
                throw Error();
            if (state !== 'running')
                return state;
        }
        else {
            const { bytes, alive } = await this.sample();
            this.observed = alive.some(p => !this.startup.has(p.pid));
            if (bytes > this.binding.memoryMiB * 1024 * 1024)
                return { reason: 'memory' };
        }
        if (performance.now() > this.until + (this.control ? 1000 : 0))
            return { reason: 'deadline', exitCode: 124 };
    }
    /** Last process sample, including background jobs. A missing child cannot prove a shell builtin has finished. */
    get programs() {
        if (this.observed === undefined)
            return 'unknown';
        return this.observed ? 'observed' : 'none-observed';
    }
    /** Request cleanup by the supervisor before asking DSH to release ConPTY. No PID-based kill. */
    async stop() {
        if (!this.control) {
            if (!this.family)
                throw Error();
            await this.sample();
            return { reason: 'closed' };
        }
        const until = performance.now() + 2600;
        writeFileSync(join(this.control, 'stop'), '', { flag: 'a' });
        do {
            const state = this.state();
            if (state && state !== 'running')
                return state;
            await wait(25);
        } while (performance.now() < until);
        return { reason: 'cleanup-unconfirmed' };
    }
    async confirm(end) {
        if (!this.family)
            return end;
        const until = performance.now() + 2500;
        for (;;) {
            const sample = await this.sample().catch(() => undefined);
            if (!sample)
                return { reason: 'cleanup-unconfirmed' };
            const { alive } = sample;
            if (!alive.length)
                return end;
            if (performance.now() > until)
                return { reason: 'cleanup-unconfirmed', leftovers: alive.slice(0, 64) };
            await wait(80);
        }
    }
    release() {
        if (!this.control)
            return;
        for (const name of ['pending', 'state', 'stop', 'ready']) {
            try {
                unlinkSync(join(this.control, name));
            }
            catch { /* already gone */ }
        }
        try {
            rmdirSync(this.control);
        }
        catch { /* never remove unknown entries */ }
    }
}
