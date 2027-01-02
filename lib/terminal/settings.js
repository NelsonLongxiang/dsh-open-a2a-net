/** Machine-local opt-in, re-read before each action. Neither CLI nor MCP can change host policy. */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { CLI_HANDLE_RE } from "../cli-deposit.js";
export const DEFAULT_HAND_IDLE_MS = 10 * 60_000;
const closed = { on: false, sandboxed: false, trusted: new Set() };
const bounded = (n, min, max) => typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
export function localPolicy(path, team, invalid) {
    try {
        if (statSync(path).size > 64 * 1024)
            throw Error();
        const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
        if (typeof raw.teams !== 'object' || Array.isArray(raw.teams)
            || (raw.on !== undefined && typeof raw.on !== 'boolean'))
            throw Error();
        if (!Object.hasOwn(raw.teams, team))
            return closed;
        const entry = raw.teams[team];
        const { agent, root, trusted, owner } = entry;
        const { backend, python, gitBash, memoryMiB = 512, lifetimeMs = 3_600_000, handIdleMs = DEFAULT_HAND_IDLE_MS } = raw;
        if ((entry.on !== undefined && typeof entry.on !== 'boolean') || typeof agent !== 'string' || !agent || typeof root !== 'string' || !isAbsolute(root)
            || !Array.isArray(trusted) || !trusted.every(v => typeof v === 'string' && CLI_HANDLE_RE.test(v))
            || (owner !== undefined && (typeof owner !== 'string' || !CLI_HANDLE_RE.test(owner)))
            || ![backend, python, gitBash].every(v => v === undefined || (typeof v === 'string' && isAbsolute(v)))
            || !bounded(memoryMiB, 64, 65_536) || !bounded(lifetimeMs, 1_000, 86_400_000)
            || !bounded(handIdleMs, 1, 86_400_000))
            throw Error();
        return {
            on: raw.on === true && (entry.on === undefined || entry.on === true), sandboxed: false, trusted: new Set(trusted), owner,
            handIdleMs, binding: { agent, root, backend, python, gitBash, memoryMiB, lifetimeMs },
        };
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            invalid?.();
        return closed;
    }
}
/** Resolve links on both sides. This restricts the starting directory, not the shell's subsequent activity. */
export function initialFolder(root, folder) {
    try {
        const base = realpathSync.native(root);
        const cwd = realpathSync.native(resolve(base, folder));
        const rel = relative(base, cwd);
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) && statSync(cwd).isDirectory())
            return cwd;
    }
    catch { /* missing, inaccessible, or an invalid path */ }
}
