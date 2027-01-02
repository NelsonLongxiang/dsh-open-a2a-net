/**
 * superagent: changes to a team's rules (docs/design/superagent-router-owner-asks.md, D8–D10b).
 *
 * A session proposes the whole new text of a rule set it owns; the owner's next typed message lets it apply. This file keeps
 * the proposals, each rule set's revision and its last change. It decides nothing about who may propose: the tools do.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/rule-changes
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export const memberScope = (member) => `member:${member}`;
const REQUESTS_KEPT = 200;
export class RuleChanges {
    path;
    state;
    constructor(path) {
        this.path = path;
        const empty = { revisions: {}, pending: {}, last: {}, requests: {} };
        try {
            this.state = existsSync(path) ? { ...empty, ...JSON.parse(readFileSync(path, 'utf8')) } : empty;
        }
        catch {
            this.state = empty;
        }
    }
    save() {
        mkdirSync(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp-${randomUUID()}`;
        try {
            writeFileSync(temporary, JSON.stringify(this.state), { mode: 0o600, flag: 'wx' });
            renameSync(temporary, this.path);
        }
        finally {
            rmSync(temporary, { force: true });
        }
    }
    revision(scope) { return this.state.revisions[scope] ?? 0; }
    pending(scope) { return this.state.pending[scope]; }
    propose(scope, by, value, reason, now = Date.now()) {
        const proposal = { id: randomUUID(), scope, by, at: new Date(now).toISOString(), atMs: now, reason, base: this.revision(scope), value };
        this.state.pending[scope] = proposal;
        this.save();
        return proposal;
    }
    /** The rule set changed: its revision moves, and a pending proposal stays so it can say it went stale. */
    changed(scope, change) {
        this.state.revisions[scope] = this.revision(scope) + 1;
        this.state.last[scope] = change;
        this.save();
    }
    /** An applied proposal is gone. */
    applied(scope, change) {
        Reflect.deleteProperty(this.state.pending, scope);
        this.changed(scope, change);
    }
    requestOf(messageId) { return this.state.requests[messageId]; }
    /** Whether a Trigger is a person's message filed from the router's own session. */
    filedFromChat(triggerId) { return Object.values(this.state.requests).includes(triggerId); }
    recordRequest(messageId, triggerId) {
        this.state.requests[messageId] = triggerId;
        const keys = Object.keys(this.state.requests);
        for (const key of keys.slice(0, Math.max(0, keys.length - REQUESTS_KEPT)))
            Reflect.deleteProperty(this.state.requests, key);
        this.save();
    }
    /** For the team page. */
    view() {
        return { revisions: { ...this.state.revisions }, pending: { ...this.state.pending }, last: { ...this.state.last } };
    }
}
