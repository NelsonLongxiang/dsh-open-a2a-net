import { browserOwnerProof } from "../superagent/host/owner-proof.js";
import { lookFor, SayingNow, sayToSeveral, standsAt } from "../team-say.js";
import { newOwnerAuditRequestId, OWNER_REQUEST_ID, ownerOnlySpeaker } from "../user-sessions.js";
import { registerFace } from "./route-policy.js";
import { userSessionRefusalNext } from "./user-sessions.js";
const NO_AUDIT = { status: 503, code: 'audit', error: '审计记录写不进去，未执行操作。' };
const UNKNOWN = { status: 404, code: 'unknown-said', error: 'nothing is known of that here (any more)', next: 'pass id as POST /__dsh_a2a/user/team/say gave it; it is known for 72 hours' };
const BODY_MOST = 300_000, AGAIN_MS = 10_000;
export function registerTeamSayFaces(server, d) {
    const running = new SayingNow(), nowhere = new Map();
    const answer = (res, status, value) => {
        const payload = JSON.stringify(value);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
        res.end(payload);
    };
    const refuse = (res, { status, next, ...why }) => { answer(res, status, { ok: false, ...why, next: next ?? userSessionRefusalNext(why.code) }); };
    const proofOf = (req) => browserOwnerProof((() => { try {
        return d.ctx.get('connection');
    }
    catch {
        return undefined;
    } })(), req, { deferAudit: true });
    const prove = (req, res) => {
        const proof = proofOf(req);
        if (proof.ok)
            return proof;
        refuse(res, proof);
        return undefined;
    };
    const route = ({ path, method }, use) => {
        d.ctx.effect(() => registerFace(server, { kind: 'exact', path, handler: d.controlRoute((req, res) => {
                if (req.method !== method) {
                    refuse(res, { status: 405, code: 'method', error: `method must be ${method}` });
                    return;
                }
                const proof = prove(req, res);
                if (proof === undefined)
                    return;
                const run = async (fields) => {
                    const out = await use(proof, fields, () => proofOf(req).ok).catch(() => ({ status: 500, code: 'failed', error: 'the request failed on this host' }));
                    if ('status' in out)
                        refuse(res, out);
                    else
                        answer(res, 200, { ok: true, ...out });
                };
                if (method === 'GET')
                    return run(Object.fromEntries(new URL(req.url ?? '/', 'http://x').searchParams));
                d.readJsonBody(req, res, body => { void run({ ...body }); }, BODY_MOST);
            }) }), `a2a: ${path} route`);
    };
    /** Only the owner says something to a team from here, and takes it back. */
    const ownerOf = (proof, speaker) => {
        const owned = ownerOnlySpeaker(speaker, { delegate: proof.delegate ?? { id: null, name: 'browser-owner' }, scope: proof.scope, callerTaint: '' });
        return owned.ok ? { by: owned.speaker.name ?? 'owner' } : owned;
    };
    const saidOf = (proof, id) => { const said = typeof id === 'string' ? d.book.get(id) : undefined; return said?.delegate === (proof.delegate?.id ?? null) ? said : undefined; };
    route({ path: '/__dsh_a2a/user/team/say', method: 'POST' }, async (proof, { team: name, to, text, request_id: requestId, speaker, mode = 'steer', browser }, still) => {
        const own = ownerOf(proof, speaker);
        const wrong = 'status' in own ? own
            : typeof text !== 'string' || text.trim() === '' ? { status: 400, code: 'text', error: 'text must hold what is to be said' }
                : mode !== 'steer' && mode !== 'queue' ? { status: 400, code: 'mode', error: 'mode must be steer or queue' }
                    : typeof requestId !== 'string' || !OWNER_REQUEST_ID.test(requestId) ? { status: 400, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' } : undefined;
        if (wrong !== undefined || 'status' in own)
            return wrong;
        const team = typeof name === 'string' ? (await d.teams()).find(one => one.name === name) : undefined;
        if (team === undefined)
            return { status: 404, code: 'unknown-team', error: 'this host has no such team', next: 'read GET /__dsh_a2a/user/teams for the teams of this host; those of another host stand there' };
        if (!proof.commit({ action: 'team-say', target: team.name, members: Array.isArray(to) ? to.length : 0, request_id: requestId, phase: 'accepted' }))
            return NO_AUDIT;
        const words = text, out = await sayToSeveral({
            book: d.book, deposited: d.deposited, homeOf: d.homeOf, speaks: d.speaks,
            mail: (handle, task) => d.mail(handle, task, words),
            session: async (id, task) => {
                const { status, response, auditRefused, unsure } = await d.say(proof, { id, mode, text: words, speaker, ...(browser === undefined ? {} : { browser }) }, { clientRequestId: task, auditRequestId: newOwnerAuditRequestId() }, still);
                const { code, error, ...more } = response, hint = (key) => typeof more[key] === 'string' ? { [key]: more[key] } : {};
                if (auditRefused === true)
                    return { state: 'failed', code: NO_AUDIT.code, error: NO_AUDIT.error };
                return status < 400 ? { state: 'sent' } : { state: unsure === true ? 'unsure' : 'failed', code: String(code ?? 'failed'), error: String(error ?? ''), ...hint('confirm'), ...hint('why'), ...hint('next') };
            },
        }, running, { by: own.by, team, to, text: words, mode, requestId: requestId, delegate: proof.delegate?.id ?? null });
        if ('status' in out)
            return out;
        const told = (one) => ({ to: one.to, name: one.name });
        return {
            id: out.id,
            sent: out.members.filter(one => one.state !== 'failed').map(one => ({ ...told(one), task: one.task, ...(one.state === 'unsure' ? { state: 'unsure' } : {}) })),
            failed: out.members.filter(one => one.state === 'failed').map(one => ({ ...told(one), code: one.code, error: one.error, ...(one.home !== undefined ? { home: one.home } : {}), ...(one.confirm !== undefined ? { confirm: one.confirm } : {}), ...(one.why !== undefined ? { why: one.why } : {}), ...(one.next !== undefined ? { next: one.next } : {}) })),
        };
    });
    /** How far it has come with one of them by now: `unsure` when nobody can tell. */
    const look = async ({ to, task, session, went }, at) => {
        if (went?.done_at !== undefined || went?.over !== undefined)
            return went;
        if (session !== undefined) {
            // Words that stood nowhere a moment ago are not looked for through all those pages again at once, unless they were still on their way.
            if (Date.now() - (nowhere.get(task) ?? 0) < AGAIN_MS)
                return { unsure: true };
            const now = await lookFor(before => d.page(session, before), task, at, Date.now()).catch(() => undefined);
            if (now?.unsure === true && !running.has(task.slice(0, task.lastIndexOf('.')))) {
                if (nowhere.size >= 1_000)
                    nowhere.clear();
                nowhere.set(task, Date.now());
            }
            return now ?? { unsure: true };
        }
        const row = d.mailOf(to).find(one => one.task_id === task && one.receipt_for === undefined);
        // It had to make room for others, and nobody wrote down whether it had been read.
        if (row === undefined)
            return { unsure: true };
        return { ...(row.read_at !== undefined ? { taken_at: row.read_at } : {}), ...(row.answer !== undefined ? { done_at: row.answer.at, receipt: row.answer } : {}) };
    };
    route({ path: '/__dsh_a2a/user/team/said', method: 'GET' }, async (proof, { id }) => {
        const said = saidOf(proof, id);
        if (said === undefined)
            return UNKNOWN;
        if (!proof.commit({ action: 'team-said', target: said.id }))
            return NO_AUDIT;
        const members = await Promise.all(said.members.map(async (one) => {
            const told = { to: one.to, name: one.name, task: one.task };
            return { ...told, ...(one.state === 'failed' ? { state: 'failed', why: one.code } : standsAt(d.book.went(said.id, one.to, await look(one, said.at)))) };
        }));
        return { id: said.id, team: said.team, at: said.at, members };
    });
    route({ path: '/__dsh_a2a/user/team/recall', method: 'POST' }, async (proof, { id, to, speaker, browser }) => {
        const own = ownerOf(proof, speaker);
        if ('status' in own)
            return own;
        const said = saidOf(proof, id);
        if (said === undefined)
            return UNKNOWN;
        const named = to === undefined ? said.members.map(one => one.to) : Array.isArray(to) ? to : [];
        if (named.length === 0 || !named.every(one => said.members.some(member => member.to === one)))
            return { status: 400, code: 'to', error: 'to must name some of those it was said to', next: 'pass to as handles that GET /__dsh_a2a/user/team/said gives, or leave it out for all of them' };
        if (!proof.commit({ action: 'team-recall', target: said.id, members: named.length, phase: 'accepted' }))
            return NO_AUDIT;
        const members = await Promise.all(said.members.filter(one => named.includes(one.to)).map(async (one) => {
            const told = { to: one.to, name: one.name }, no = (why) => ({ ...told, recalled: false, why: why === 'gone' && one.state === 'unsure' ? 'unsure' : why }), back = () => { d.book.went(said.id, one.to, { over: { at: Date.now(), why: 'cancelled' } }); return { ...told, recalled: true }; };
            if (one.state === 'failed')
                return { ...told, recalled: false, why: 'gone' };
            if (one.went?.over?.why === 'cancelled')
                return { ...told, recalled: true };
            if (one.session === undefined) {
                const came = d.unmail(one.to, one.task);
                return came === 'recalled' ? back() : no(came);
            }
            const { response } = await d.recall(proof, { id: one.session, said: one.task, speaker, ...(browser === undefined ? {} : { browser }) }, { clientRequestId: `${one.task}.r`, auditRequestId: newOwnerAuditRequestId() }).catch(() => ({ response: {} }));
            const { recalled, why } = response;
            return recalled === true ? back() : no(recalled === false && (why === 'read' || why === 'done' || why === 'gone') ? why : 'unsure');
        }));
        return { id: said.id, members };
    });
}
