/**
 * What a person sent from a page, and what came back for it: from a session's right-bar team tab to a team on another
 * instance (design M9), and from the workbench to any session or team. The tab's goes out as the session, so every gate
 * of a2a_route applies. The receipts are the person's, not a session's: they settle the ledger as any receipt does and
 * land here for the page to show, instead of entering a session as a new message that wakes its model (owner ruling
 * 2026-11-13).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseReceipt } from "./receipt.js";
const KEEP = 50;
/** Stands for the session of what the owner said to several of a team: it is on no page of these, has a limit of its own, and nothing of what was answered is kept here. */
export const TO_SEVERAL = 'team/say';
const KEEP_TO_SEVERAL = 512;
const KEEP_MS = 7 * 24 * 3600_000, KEEP_TO_SEVERAL_MS = 72 * 3600_000;
/** What a word weighs on the page: an answer that counts, a note, a word in between that counts, one that does not count. */
const weight = (word) => word.settled ? word.disposition === 'result' ? 3 : word.disposition === 'note' ? 2 : 1 : 0;
/** The text up to `max` characters; one that is cut ends in `…`. */
export const cut = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
/** The task a receipt id answers: its own id, or the base of a `progress-<task>-<n>` / `attention-<task>-<q>` id. */
function baseTaskIds(id) {
    const out = [id];
    for (const prefix of ['progress-', 'attention-']) {
        if (!id.startsWith(prefix))
            continue;
        const rest = id.slice(prefix.length), cut = rest.lastIndexOf('-');
        if (cut > 0)
            out.push(rest.slice(0, cut));
    }
    return out;
}
export class SidebarSends {
    file;
    now;
    rows = [];
    constructor(file, now = Date.now) {
        this.file = file;
        this.now = now;
        if (file !== undefined && existsSync(file)) {
            try {
                const data = JSON.parse(readFileSync(file, 'utf8'));
                if (Array.isArray(data.sends))
                    this.rows = data.sends.filter(row => typeof row?.taskId === 'string' && typeof row.sender === 'string');
            }
            catch {
                this.rows = [];
            }
        }
    }
    /** Book one request that went out; the expired fall off, then the oldest, those that were answered first. */
    register(send) {
        if (send.taskId === '')
            return;
        this.prune();
        this.rows = [...this.rows.filter(row => row.taskId !== send.taskId), { taskId: send.taskId, session: send.session, sender: send.sender, address: send.address, ...(send.to !== undefined ? { to: send.to } : {}), brief: cut(send.text, 200), at: new Date(this.now()).toISOString(), returns: [], ...(send.owed === true ? { owed: true } : {}) }];
        const several = send.session === TO_SEVERAL, its = this.rows.filter(row => (row.session === TO_SEVERAL) === several), over = its.length - (several ? KEEP_TO_SEVERAL : KEEP);
        if (over > 0) {
            const gone = new Set([...its.filter(row => row.ended === true), ...its.filter(row => row.ended !== true)].slice(0, over));
            this.rows = this.rows.filter(row => !gone.has(row));
        }
        this.save();
    }
    /**
     * Take a receipt addressed to `team` when it answers a request sent from the tab as that team; false leaves the message
     * to its ordinary delivery. Only a receipt is taken: anything else the team sends reaches the session as before.
     * @param settled - whether it counts as from the one who has that work.
     * @param holder - who has that work now, when that is known: it may have been handed on.
     */
    take(team, message, from, settled, holder) {
        const parsed = parseReceipt(message);
        const row = this.find(team, message);
        if (parsed === null || row === undefined)
            return false;
        const envelope = parsed.envelope;
        const disposition = envelope?.disposition ?? 'result';
        const summary = cut((envelope?.progress?.summary ?? parsed.summary).trim(), 1000);
        const word = { at: new Date(this.now()).toISOString(), from: from.slice(0, 200), disposition, ...(envelope?.outcome !== undefined ? { outcome: envelope.outcome } : {}), summary, ...(envelope?.question !== undefined ? { question: cut(envelope.question.text, 500) } : {}), settled };
        if (disposition === 'result' && settled)
            row.ended = true;
        if (holder !== undefined)
            row.to = holder;
        if (row.session === TO_SEVERAL)
            this.save();
        else
            this.put(row, word);
        return true;
    }
    /** Put what the team that has this work says beside its one receipt: a result while its ticket stays open, a correction. */
    note(row, text) {
        this.put(row, { at: new Date(this.now()).toISOString(), from: row.address, disposition: 'note', summary: cut(text.trim(), 1000), settled: true });
    }
    put(row, word) {
        // It takes the place of its like and of what weighs less: an answer stands until another comes, whatever is asked or said after it.
        // Two stay all the same: a note when the answer comes, which may be the host's own word that the ticket ended, and a question when a note follows.
        const stays = (was) => weight(was) > weight(word) || (was.disposition === 'note' && weight(word) === 3) || (was.disposition === 'attention' && was.settled && word.disposition === 'note');
        row.returns = [...row.returns.filter(stays), word].sort((a, b) => weight(b) - weight(a));
        this.save();
    }
    /** Whether {@link take} would take this receipt, without recording anything. */
    claims(team, message) { return this.find(team, message) !== undefined; }
    /** The request that a receipt addressed to `team` answers. */
    find(team, message) {
        const parsed = parseReceipt(message);
        if (parsed === null || parsed.taskId === '')
            return undefined;
        const ids = baseTaskIds(parsed.taskId);
        return this.rows.find(entry => entry.sender === team && ids.includes(entry.taskId));
    }
    /** What was sent from one session's tab, or (empty) from the workbench, newest first. */
    of(session) {
        return this.rows.filter(row => row.session === session).slice().reverse();
    }
    prune() {
        this.rows = this.rows.filter(row => this.now() - Date.parse(row.at) <= (row.session === TO_SEVERAL ? KEEP_TO_SEVERAL_MS : KEEP_MS));
    }
    save() {
        if (this.file === undefined)
            return;
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            const tmp = `${this.file}.tmp`;
            writeFileSync(tmp, JSON.stringify({ sends: this.rows }), { mode: 0o600 });
            renameSync(tmp, this.file);
        }
        catch { /* a lost write costs the tab its history, never a delivery */ }
    }
}
