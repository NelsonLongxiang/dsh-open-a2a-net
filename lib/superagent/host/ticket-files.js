/** #983: one durable local ticket delivery, shared by ordinary reports and later assignments. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BLOB_FILE_MAX, BLOB_NAME_MAX, LOCAL_TICKET_BLOB_PREFIX, formatFileRef } from "../../blob-store.js";
import { readTicketFileSources, TicketFileSourceError } from "./ticket-file-source.js";
export const NO_TICKET_FILE_REFERENCE = Object.freeze({ state: 'not-authorized', referenceGenerated: false });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const ticketFileReportHash = (state, summary) => digest([state, summary]);
const key = (value) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value);
const sha = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
const validContext = (value) => {
    const c = object(value);
    return !!c && ['ticketId', 'assignmentId', 'sender', 'senderBinding', 'recipient', 'recipientBinding', 'peerGrantId'].every(k => key(c[k])) && typeof c.team === 'string' && c.team.length <= 500 && typeof c.workspace === 'string' && c.workspace.length <= 4096 && (c.repo === undefined || typeof c.repo === 'string');
};
const validDelivery = (value) => {
    const r = object(value);
    return !!r && sha(r.id) && validContext(r.context) && sha(r.contentHash) && sha(r.reportHash) && typeof r.accepted === 'boolean' && Array.isArray(r.files) && r.files.length > 0 && r.files.length <= 16 && r.files.every((f) => { const p = object(f); return !!p && sha(p.sha256) && typeof p.size === 'number' && Number.isSafeInteger(p.size) && p.size >= 0 && p.size <= BLOB_FILE_MAX && typeof p.name === 'string' && p.name.length <= BLOB_NAME_MAX && typeof p.ref === 'string' && p.ref.length <= 4096; });
};
/** No scan or automatic resend on restore. A corrupt journal grants nothing and stays in place. */
export class TicketFiles {
    path;
    channel;
    life;
    value = { version: 2, deliveries: [], links: [] };
    ready = true;
    constructor(path, channel, life) {
        this.path = path;
        this.channel = channel;
        this.life = life;
        try {
            if (!existsSync(path))
                return;
            const r = object(JSON.parse(readFileSync(path, 'utf8')));
            if (!r || r.version !== 2 || !Array.isArray(r.deliveries) || r.deliveries.length > 512 || !r.deliveries.every(validDelivery) || new Set(r.deliveries.map((d) => d.id)).size !== r.deliveries.length || !Array.isArray(r.links) || r.links.length > 512 || !r.links.every((v) => { const l = object(v); return !!l && key(l.ticketId) && key(l.recipient) && sha(l.deliveryId); }))
                throw Error('invalid ticket file journal');
            this.value = r;
        }
        catch {
            this.ready = false;
        }
    }
    commit(next) {
        if (!this.ready)
            throw Error('ticket file journal unavailable');
        mkdirSync(dirname(this.path), { recursive: true });
        const temporary = this.path + '.' + randomUUID();
        try {
            writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
            renameSync(temporary, this.path);
        }
        finally {
            rmSync(temporary, { force: true });
        }
        this.value = next;
    }
    accepted(r) { const stored = this.value.deliveries.find(d => d.id === r.id); return !!stored && (stored.accepted || this.life.receipt(stored)); }
    visible(r) { return this.ready && this.life.recipient(r.context) && (this.accepted(r) || this.life.current(r.context)); }
    grant(r, file) { return this.channel?.store.grantsBy(r.context.sender).find(g => g.to === LOCAL_TICKET_BLOB_PREFIX + r.id && g.sha256 === file.sha256); }
    view(r) {
        const allowed = this.visible(r);
        const files = r.files.map(f => { const g = this.grant(r, f); return { ...f, state: (allowed && g ? (g.fetches ?? 0) > 0 ? 'fetched' : 'granted' : 'not-authorized'), storedGrant: !!g, ...(g ? { expiresAt: g.expiresAt } : {}) }; });
        return { referenceGenerated: true, id: r.id, state: files.every(f => f.state === 'fetched') ? 'fetched' : files.some(f => f.state !== 'not-authorized') ? 'granted' : 'not-authorized', complete: files.every(f => f.state !== 'not-authorized'), reportAccepted: this.accepted(r), ticketId: r.context.ticketId, assignmentId: r.context.assignmentId, recipient: r.context.recipient, files };
    }
    summary(r, summary) { return summary + '\n[A2A ticket delivery] ' + r.id + '\n' + r.files.map(f => f.ref).join('\n'); }
    prepare(context, paths, state, summary, deliveryKey) {
        const refuse = (code, r) => ({ ok: false, code, error: code, delivery: r ? this.view(r) : NO_TICKET_FILE_REFERENCE });
        if (!this.ready || !this.channel)
            return refuse('ticket-file-unavailable');
        if (!validContext(context) || !this.life.current(context))
            return refuse('file-delivery-not-granted');
        if (deliveryKey !== undefined && !key(deliveryKey))
            return refuse('delivery-key');
        const from = this.channel.origin();
        if (!/^https?:\/\/\S+$/.test(from))
            return refuse('file-origin-unavailable');
        let sources;
        try {
            sources = readTicketFileSources(context.workspace, context.ticketId, paths, context.repo);
        }
        catch (error) {
            return refuse(error instanceof TicketFileSourceError ? error.code : 'source-unavailable');
        }
        const contentHash = digest(sources.map(f => [f.sha256, f.size, f.name, f.project]));
        const id = digest([context, deliveryKey ?? contentHash, from]);
        const previous = this.value.deliveries.find(r => r.id === id);
        if (previous) {
            if (previous.contentHash !== contentHash)
                return refuse('delivery-key-conflict');
            if (!this.view(previous).complete)
                return refuse('delivery-expired-or-revoked', previous);
            const accepted = this.accepted(previous);
            const reportHash = accepted ? previous.reportHash : ticketFileReportHash(state, this.summary(previous, summary));
            const next = accepted && !previous.accepted || reportHash !== previous.reportHash ? { ...previous, accepted, reportHash } : previous;
            if (next !== previous) {
                try {
                    this.commit({ ...this.value, deliveries: this.value.deliveries.map(r => r === previous ? next : r) });
                }
                catch {
                    return refuse('ticket-file-journal-write', previous);
                }
            }
            return { ok: true, delivery: next, rollbackFresh: () => { } };
        }
        if (this.value.deliveries.length >= 512)
            return refuse('ticket-file-journal-full');
        const files = sources.map(f => ({ sha256: f.sha256, size: f.size, name: f.name, ref: formatFileRef({ ...f, from }) }));
        const initial = { id, context, files, contentHash, reportHash: '', accepted: false };
        const record = { ...initial, reportHash: ticketFileReportHash(state, this.summary(initial, summary)) };
        try {
            this.commit({ ...this.value, deliveries: [...this.value.deliveries, record] });
        }
        catch {
            return refuse('ticket-file-journal-write');
        }
        const leases = [];
        const rollbackFresh = () => { for (const lease of [...leases].reverse())
            if (lease.fresh) {
                try {
                    lease.rollback();
                }
                catch { /* the live grant remains observable in view; never claim rollback succeeded */ }
            } };
        try {
            for (const source of sources) {
                if (!this.life.current(context)) {
                    rollbackFresh();
                    return refuse('file-delivery-binding-changed', record);
                }
                const lease = this.channel.store.lease(source.bytes, { name: source.name, to: LOCAL_TICKET_BLOB_PREFIX + id, by: context.sender, taskId: context.ticketId });
                if (!lease.ok) {
                    rollbackFresh();
                    return refuse(lease.code, record);
                }
                leases.push(lease);
                if (lease.sha256 !== source.sha256 || lease.size !== source.size) {
                    rollbackFresh();
                    return refuse('ticket-file-identity-mismatch', record);
                }
            }
            if (!this.life.current(context)) {
                rollbackFresh();
                return refuse('file-delivery-binding-changed', record);
            }
            return { ok: true, delivery: record, rollbackFresh };
        }
        catch {
            rollbackFresh();
            return refuse('ticket-file-stage-failed', record);
        }
    }
    acceptedReport(r) {
        const prior = this.value.deliveries.find(d => d.id === r.id);
        if (!prior || prior.accepted)
            return !!prior;
        try {
            this.commit({ ...this.value, deliveries: this.value.deliveries.map(d => d === prior ? { ...d, accepted: true, reportHash: r.reportHash } : d) });
            return true;
        }
        catch {
            return false;
        }
    }
    /** Local file_fetch only. The public HTTP face deliberately cannot admit this audience. */
    admits(recipient, grant) {
        if (!this.ready || !grant.to.startsWith(LOCAL_TICKET_BLOB_PREFIX))
            return false;
        const r = this.value.deliveries.find(d => LOCAL_TICKET_BLOB_PREFIX + d.id === grant.to && d.context.recipient === recipient && d.context.sender === grant.by);
        return !!r && this.visible(r) && r.files.some(f => f.sha256 === grant.sha256 && f.size === grant.size);
    }
    get(id) { return this.ready ? this.value.deliveries.find(r => r.id === id) : undefined; }
    forTicket(ticketId) { return this.ready ? this.value.deliveries.filter(r => r.context.ticketId === ticketId).map(r => this.view(r)) : []; }
    /** Root dispatch selects the already granted identity; it never grants a new audience. */
    link(ticketId, recipient, id) {
        const r = this.get(id);
        if (!r || !key(ticketId) || r.context.recipient !== recipient || !this.accepted(r) || !this.view(r).complete)
            return false;
        if (this.value.links.some(l => l.ticketId === ticketId && l.deliveryId === id && l.recipient === recipient))
            return true;
        if (this.value.links.length >= 512)
            return false;
        try {
            this.commit({ ...this.value, links: [...this.value.links, { ticketId, deliveryId: id, recipient }] });
            return true;
        }
        catch {
            return false;
        }
    }
    assignmentLines(ticketId, recipient) {
        return this.value.links.filter(l => l.ticketId === ticketId && l.recipient === recipient).flatMap(l => { const r = this.get(l.deliveryId); return r && this.view(r).complete && this.accepted(r) ? ['[A2A ticket delivery] ' + r.id, ...r.files.map(f => f.ref)] : []; });
    }
}
