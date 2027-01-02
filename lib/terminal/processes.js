/** Observe only the subprocess family of one DSH PTY. Never send signals to PIDs from a process listing. */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';
const run = promisify(execFile);
export async function processSnapshot() {
    // comm is the executable, not the argument list. Use the same date representation on BSD and Linux.
    return (await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,lstart=,comm='], {
        timeout: 1500, maxBuffer: 4 * 1024 * 1024, env: { TZ: 'UTC', LC_ALL: 'C', PATH: '/usr/bin:/bin' },
    })).stdout;
}
/** Linux stat field 22 counts ticks since boot. A process name may itself contain spaces or ')'. */
export function linuxBirth(pid, parent) {
    let stat;
    try {
        stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    }
    catch (error) {
        const code = error.code;
        if (code === 'ENOENT' || code === 'ESRCH')
            return;
        throw error;
    }
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    // A fork/reparent between ps and stat needs a fresh sample, never an unrelated PID.
    if (!stat.startsWith(pid + ' (') || Number(fields[1]) !== parent || !/^\d+$/.test(fields[19] ?? ''))
        throw Error();
    return fields[19];
}
export class ProcessFamily {
    root;
    birth;
    seen;
    constructor(root, birth) {
        this.root = root;
        this.birth = birth;
    }
    observe(snapshot) {
        const rows = new Map();
        const children = new Map();
        for (const line of snapshot.split('\n')) {
            const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/.exec(line);
            if (!row)
                continue;
            const pid = Number(row[1]), parent = Number(row[2]);
            rows.set(pid, { pid, parent, birth: row[4], name: basename(row[5]).slice(0, 128), rss: Number(row[3]) * 1024 });
            const list = children.get(parent) ?? [];
            list.push(pid);
            children.set(parent, list);
        }
        if (!rows.size)
            throw Error();
        // Only read /proc for this family. Do not discard the last good sample on an incomplete observation.
        const identity = (pid) => {
            const row = rows.get(pid);
            if (row)
                return this.birth ? this.birth(pid, row.parent) : row.birth;
        };
        const next = new Map();
        if (!this.seen) {
            const birth = identity(this.root);
            if (!birth)
                throw Error();
            next.set(this.root, birth);
        }
        else {
            // Keep detached descendants. A clock jump can change every displayed start time on BSD.
            let changed = false;
            for (const [pid, birth] of this.seen) {
                const now = identity(pid);
                if (birth === now)
                    next.set(pid, birth);
                else if (now !== undefined)
                    changed = true;
            }
            if (changed && !next.size)
                return { bytes: 0, alive: [], uncertain: true };
        }
        let bytes = 0;
        const alive = [];
        for (const pid of next.keys()) {
            const row = rows.get(pid);
            bytes += row.rss;
            alive.push({ pid, name: row.name });
            for (const child of children.get(pid) ?? []) {
                if (next.has(child))
                    continue;
                const birth = identity(child);
                if (birth)
                    next.set(child, birth);
            }
        }
        this.seen = next;
        return { bytes, alive };
    }
}
