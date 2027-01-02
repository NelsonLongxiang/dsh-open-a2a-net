/** A single host-owned reconciliation slot per live session. Never a task delivery or receipt. */
import { createHash } from 'node:crypto';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { FollowupAcceptanceUnknown, hostEventCount, hostInserted } from "./followup-admission.js";
import { trySessionEventsView } from "./session-events.js";
/** #708: answered (or receipt-undelivered) work whose receipt delivery is blocked — never a work reminder, one notice. */
export const receiptDeliveryBlocked = (row) => row.status === 'pending' && row.receiptExpected !== false && (row.direction === 'inbound' || row.peer === 'local') && (row.answeredAt !== undefined || row.receiptDelivery === 'receipt-undelivered') && !row.brief?.startsWith('[A2A receipt]');
export const reconciliationDue = (row) => row.status === 'pending' && row.receiptExpected !== false && row.answeredAt === undefined && row.receiptDelivery !== 'receipt-undelivered' && (row.direction === 'inbound' || row.peer === 'local') && !row.brief?.startsWith('[A2A receipt]');
const scopeMarker = '\n[A2A reconciliation scope] ';
const taskKey = (id) => createHash('sha256').update(id).digest('hex').slice(0, 32);
const textOf = (message) => message.content.length === 1 && message.content[0]?.type === 'text' ? message.content[0].text : undefined;
const isNotice = (text) => text.startsWith('[A2A reconciliation reminder]') || text.startsWith('[A2A reconciliation notice]') || text.startsWith('[A2A receipt delivery blocked]');
/** Which debts keep a summary of this kind live: due work for reminders/notices, blocked receipts for `blocked`. */
const liveFor = (kind, rows) => new Set(rows.filter(kind === 'blocked' ? receiptDeliveryBlocked : reconciliationDue).map(row => row.taskId));
export class ReconciliationInbox {
    d;
    sending = new Set();
    constructor(d) {
        this.d = d;
    }
    prefix(agent) { return 'a2a-reconciliation-' + taskKey(this.d.sender + ':' + String(agent.id)) + '-'; }
    pending(agent) {
        if (!agent.inbox || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep))
            throw Object.assign(Error('reconciliation requires a readable host inbox'), { code: 'REMINDER_INBOX_UNAVAILABLE' });
        return [...agent.inbox.nextTurn, ...agent.inbox.nextStep];
    }
    ours(agent, message) {
        const source = message.source;
        if (source?.kind !== 'a2a-relay' || source.senderSessionId !== this.d.sender || source.taskId !== undefined)
            return false;
        const text = textOf(message);
        return text !== undefined && isNotice(text) && (String(message.id).startsWith(this.prefix(agent)) || String(message.id).startsWith('a2a-followup-'));
    }
    /** Drop only this implementation's stale queued summaries, never legacy messages, tasks or claimed input. */
    available(agent) {
        if (this.sending.has(String(agent.id)))
            return false;
        const id = String(agent.id);
        this.sending.add(id);
        try {
            const pending = this.pending(agent);
            const rows = this.d.rows();
            for (const message of pending) {
                if (!this.ours(agent, message) || !String(message.id).startsWith(this.prefix(agent)))
                    continue;
                const text = textOf(message), at = text.lastIndexOf(scopeMarker);
                if (at < 0)
                    continue; // Unknown metadata blocks, rather than granting permission to append or erase it.
                let scope;
                try {
                    scope = JSON.parse(text.slice(at + scopeMarker.length));
                }
                catch {
                    continue;
                }
                if (scope?.v !== 1 || (scope.k !== 'reminder' && scope.k !== 'notice' && scope.k !== 'blocked') || !Array.isArray(scope.t) || scope.t.length < 1 || scope.t.length > 8 || scope.t.some(key => typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)))
                    continue;
                const live = new Set([...liveFor(scope.k, rows)].map(taskKey));
                if (scope.t.every(key => live.has(key)))
                    continue;
                // One of the summary's debts ended or was answered: invalidate the summary, not the debt.
                if (typeof agent.inbox.remove !== 'function')
                    throw Object.assign(Error('host inbox cannot invalidate a stale reconciliation summary'), { code: 'REMINDER_REMOVE_UNAVAILABLE' });
                agent.inbox.remove(message.id);
            }
            return !this.pending(agent).some(message => this.ours(agent, message));
        }
        finally {
            this.sending.delete(id);
        }
    }
    /** The stable message id a summary of this scope gets in this agent's inbox (the same one `send` uses). */
    messageIdFor(agent, scope) { return this.prefix(agent) + taskKey(scope.kind + ':' + scope.requestId); }
    /**
     * #709 review R2: where a summary stands, read from the host itself — still queued, taken into the session (its history
     * shows it claimed or as a user message), or gone without being taken (removed as stale). Throws when the inbox or
     * history cannot be read.
     */
    noticeState(agent, messageId) {
        if (this.pending(agent).some(message => String(message.id) === messageId))
            return 'queued';
        const session = agent.session;
        const events = trySessionEventsView(session);
        if (events === undefined)
            throw Object.assign(Error('reconciliation requires a readable session history'), { code: 'REMINDER_HISTORY_UNAVAILABLE' });
        // Only a read counts: the session claimed it or it became a user message. An `agent/inbox/spliced` insertion is only
        // admission to the queue (#709 review) and stays in history after a removal, so it never means taken.
        for (let i = events.length - 1; i >= 0; i -= 1) {
            const e = events.at(i);
            if (e?.type === 'user/message' && e.data?.id === messageId || e?.type === 'agent/inbox/claimed' && e.data?.message?.id === messageId) {
                return 'taken';
            }
        }
        return 'gone';
    }
    send(agent, text, scope) {
        if (!scope.taskIds.length || scope.taskIds.length > 8 || !scope.requestId)
            throw Error('invalid reconciliation scope');
        if (agent.status !== 'idle' || !isNotice(text) || !this.available(agent))
            return false;
        if (typeof agent.followup !== 'function')
            throw Error('reconciliation requires Agent.followup');
        const id = String(agent.id), taskKeys = [...new Set(scope.taskIds.map(taskKey))];
        const messageId = MessageId(this.prefix(agent) + taskKey(scope.kind + ':' + scope.requestId));
        const body = text + scopeMarker + JSON.stringify({ v: 1, k: scope.kind, t: taskKeys });
        if (Buffer.byteLength(body) > 4096)
            throw Error('reconciliation summary exceeds its byte cap');
        const message = { id: messageId, role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'a2a-relay', form: 'relay', senderSessionId: this.d.sender } };
        const session = agent.session, floor = hostEventCount(agent);
        this.sending.add(id);
        try {
            this.d.taint(agent);
            // A taint observer may settle a task or enqueue input reentrantly. Recheck at the actual insertion boundary.
            const live = liveFor(scope.kind, this.d.rows());
            if (agent.session !== session || String(agent.id) !== id || agent.status !== 'idle' || scope.taskIds.some(taskId => !live.has(taskId)) || this.pending(agent).some(item => this.ours(agent, item)))
                return false;
            try {
                agent.followup(message);
            }
            catch {
                // A throw after durable insertion must retain the occupied slot, including across plugin restart.
                if (agent.session === session && hostInserted(agent, id, String(messageId), floor))
                    return true;
                throw new FollowupAcceptanceUnknown();
            }
            return true;
        }
        finally {
            this.sending.delete(id);
        }
    }
}
