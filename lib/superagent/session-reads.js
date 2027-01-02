/**
 * What the superagent host reads from, or does to, a local DSH session (moved out of src/index.ts for the #570 line
 * ratchet; the behaviour is unchanged): the person's latest message (D11), a member's last turn, cancelling a turn, a
 * team model selection, and staging a card's files on the file channel (decision cards C8).
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/session-reads
 */
import { isAbsolute, resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { isScheduledPrompt, NEUTRAL_SOURCES } from "../node-self.js";
import { BLOB_FILE_MAX, formatFileRef } from "../blob-store.js";
const textOf = (blocks) => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim();
/** #990: bounded text extraction for turn-end summaries (downstream always clips to 2,000 chars). */
const MEMBER_TURN_TEXT_CAP = 4_096;
function boundedTextOf(blocks, cap = MEMBER_TURN_TEXT_CAP) {
    if (blocks === undefined || blocks.length === 0)
        return '';
    let out = '';
    for (const block of blocks) {
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text === '')
            continue;
        const piece = out === '' ? block.text.trimStart() : block.text;
        if (piece === '')
            continue;
        const sep = out === '' ? '' : '\n';
        const remaining = cap - out.length - sep.length;
        if (remaining <= 0)
            break;
        out += sep + (piece.length > remaining ? piece.slice(0, remaining) : piece);
        if (out.length >= cap)
            break;
    }
    return out.trim();
}
/**
 * Design D11: the latest message in the session that is not host context, when a person typed it. `source` is set by the
 * host on arrival; a nudge the plugin itself sends through the same RPC is marked by its rpcId.
 * A scheduled prompt (see `isScheduledPrompt`) is never the person's message. One that arrives during a turn is passed
 * over to the message that turn answers, and never further back than the start of its own turn.
 * @param events - the session's events, oldest first.
 * @returns the person's message, or undefined when the latest such message was not a person's.
 */
export function personMessageFrom(events) {
    let passedScheduled = false;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const e = events.at(i);
        if (passedScheduled && (e?.type === 'turn/start' || e?.type === 'turn/end'))
            return undefined;
        if (e?.type !== 'user/message')
            continue;
        if (isScheduledPrompt(e.data?.source)) {
            passedScheduled = true;
            continue;
        }
        const kind = e.data?.source?.kind;
        // A scheduled prompt is the session's own text: it closes the door as a relayed message does (D11).
        if (kind === 'schedule')
            return undefined;
        if (typeof kind === 'string' && NEUTRAL_SOURCES.has(kind))
            continue;
        const rpcId = e.data?.source?.rpcId;
        if (kind !== 'user' || (typeof rpcId === 'string' && rpcId.startsWith('a2a-')) || typeof e.data?.id !== 'string' || typeof e.time !== 'number')
            return undefined;
        const text = textOf(e.data.content);
        return text === '' ? undefined : { id: e.data.id, atMs: e.time, text };
    }
    return undefined;
}
/**
 * A member's last turn: whether it still runs a job, and the text of its last answer.
 * @param id - the member session.
 * @param events - its events, oldest first.
 * @param jobs - DSH's jobs service, if mounted.
 * @param warn - told when the jobs registry cannot be read.
 * @returns the turn's state. A registry that cannot be read counts as background work still running (not quiet): the
 * turn end is kept, and the executor's background limit settles it later, instead of the idle being lost to a throw.
 */
export function memberTurnFrom(id, events, jobs, warn) {
    const list = jobs?.list;
    let quiet;
    try {
        quiet = !(list?.call(jobs, id) ?? []).some(job => job.owner === id && (job.status === 'running' || job.status === 'stopping'));
    }
    catch (error) {
        warn?.(`superagent: jobs of ${id} could not be read (${String(error).slice(0, 200)}); the turn end waits for the background limit`);
        quiet = false;
    }
    let last;
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events.at(i);
        if (event?.type === 'assistant/message') {
            last = event;
            break;
        }
    }
    return { quiet, text: boundedTextOf(last?.data?.message?.content) };
}
/**
 * End a session's running turn, whose work is over. Nobody stopped the session itself: what else it owes goes on being asked for.
 * @param agent - the session's agent, if loaded.
 * @returns true when a turn was running and is being cancelled.
 */
export function cancelAgentTurn(agent) {
    const a = agent;
    if (a === undefined || a.status === 'idle' || typeof a.cancel !== 'function')
        return false;
    a.cancel({ kind: 'hook', reason: 'a2a: its work on a ticket is over' }, { keepInbox: false });
    return true;
}
/**
 * The team's model choices: in-process sessionController.selectModel (the host's /api/session/* answers 401 without a
 * browser cookie). DSH answers with the selection it installed for the session's next request: that is the read-back.
 * @param loaded - whether the session is loaded on this host.
 * @param controller - DSH's sessionController service, if mounted.
 * @param sessionId - the session.
 * @param pick - the model.
 * @returns true when DSH installed exactly that model; otherwise it throws why.
 */
export async function selectSessionModel(loaded, controller, sessionId, pick) {
    if (!loaded)
        throw new Error('the session is not loaded on this host yet');
    const select = controller?.selectModel;
    if (select === undefined)
        throw new Error('DSH offers no sessionController here');
    const done = await select.call(controller, { sessionId, ...pick });
    if (done?.selected?.provider !== pick.provider || done.selected.model !== pick.model)
        throw new Error(`DSH installed ${String(done?.selected?.provider)}/${String(done?.selected?.model)} instead`);
    return true;
}
/**
 * Decision cards C8: a proposer's files go on the file channel, granted to its team's canvas, as a2a_file_send stages them.
 * @param on - the store, this host's origin (empty until it publishes a card), the proposer's workspace, the grant target and the proposer.
 * @param paths - the files, relative to the workspace or absolute.
 * @returns the staged files, or why not.
 */
export function stageCardFiles(on, paths) {
    if (on.from === '')
        return { ok: false, code: 'files', error: 'this host publishes no card URL yet: nobody could pull the files' };
    const files = [];
    for (const p of paths) {
        const abs = isAbsolute(p) ? p : typeof on.cwd === 'string' && on.cwd !== '' ? resolve(on.cwd, p) : '';
        if (abs === '')
            return { ok: false, code: 'files', error: `relative path ${p} needs a session workspace` };
        let bytes;
        try {
            const st = statSync(abs);
            if (!st.isFile())
                return { ok: false, code: 'files', error: `${p} is not a file` };
            if (st.size > BLOB_FILE_MAX)
                return { ok: false, code: 'files', error: `${p} is ${String(st.size)} bytes; a file on a card is at most ${String(BLOB_FILE_MAX)}` };
            bytes = readFileSync(abs);
        }
        catch (error) {
            return { ok: false, code: 'files', error: `cannot read ${p}: ${error instanceof Error ? error.message : String(error)}` };
        }
        const out = on.blobStore.stage(bytes, { name: abs.split(/[\\/]/).pop() ?? p, to: on.team, by: on.by });
        if (!out.ok)
            return { ok: false, code: out.code ?? 'files', error: `${p}: ${out.error}` };
        files.push({ sha256: out.sha256, size: out.size, name: out.name, ref: formatFileRef({ sha256: out.sha256, size: out.size, name: out.name, from: on.from }) });
    }
    return { ok: true, files };
}
