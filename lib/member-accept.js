import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SESSION_ID_SHAPE } from "./session-log-page.js";
export const MEMBER_ACCEPT_REFUSAL = 'This member has turned off new work. Only owner user/GUI prompts are accepted. Ask the owner to enable acceptance with a2a-net user member accept on <session id>, or choose an accepting member.';
/** Host-local preference, independent of team membership and existing inbox contents. */
export class MemberAcceptBook {
    path;
    off = new Set();
    readable = true;
    constructor(path) {
        this.path = path;
        try {
            const raw = JSON.parse(readFileSync(path, 'utf8'));
            const value = raw;
            if (value?.version !== 1 || !Array.isArray(value.off) || !value.off.every(id => typeof id === 'string' && SESSION_ID_SHAPE.test(id)))
                throw Error('invalid member acceptance state');
            this.off = new Set(value.off);
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                this.readable = false;
        }
    }
    accepting(id) { return this.readable && !this.off.has(id); }
    set(id, accepting) {
        if (!this.readable || !SESSION_ID_SHAPE.test(id))
            throw Error('member acceptance state unavailable');
        const next = new Set(this.off);
        if (accepting)
            next.delete(id);
        else
            next.add(id);
        mkdirSync(dirname(this.path), { recursive: true });
        const temp = this.path + '.' + randomUUID();
        try {
            writeFileSync(temp, JSON.stringify({ version: 1, off: [...next] }), { mode: 0o600, flag: 'wx' });
            renameSync(temp, this.path);
        }
        finally {
            rmSync(temp, { force: true });
        }
        this.off = next;
    }
}
