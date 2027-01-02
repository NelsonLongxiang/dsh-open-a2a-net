import { browserOwnerProof, keepNoLine } from "../superagent/host/owner-proof.js";
import { TALK_PAGE, TALK_PAGE_MAX, talkPage } from "../team-talk.js";
import { registerFace } from "./route-policy.js";
import { userSessionRefusalNext } from "./user-sessions.js";
/** A whole number as a query holds one; undefined when it is none. */
const count = (text) => /^\d{1,16}$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
export function registerTeamFaces(server, d) {
    const reads = ({ path, give }) => {
        d.ctx.effect(() => registerFace(server, { kind: 'exact', path, handler: d.controlRoute(async (req, res) => {
                const answer = (status, value) => {
                    const payload = JSON.stringify(value);
                    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
                    res.end(payload);
                };
                const refuse = ({ status, next, ...why }) => { answer(status, { ok: false, ...why, next: next ?? userSessionRefusalNext(why.code) }); };
                if (req.method !== 'GET') {
                    refuse({ status: 405, code: 'method', error: 'method must be GET' });
                    return;
                }
                const proof = browserOwnerProof((() => { try {
                    return d.ctx.get('connection');
                }
                catch {
                    return undefined;
                } })(), req, { deferAudit: true });
                if (!proof.ok) {
                    refuse(proof);
                    return;
                }
                const told = await give(new URL(req.url ?? '/', 'http://x').searchParams);
                if ('code' in told) {
                    refuse(told);
                    return;
                }
                if (told.line === undefined)
                    keepNoLine(req);
                else if (!proof.commit(told.line)) {
                    refuse({ status: 503, code: 'audit', error: '审计记录写不进去，未执行操作。' });
                    return;
                }
                answer(200, { ok: true, ...told.body });
            }) }), `a2a: ${path} route`);
    };
    reads({ path: '/__dsh_a2a/user/teams', give: async () => ({ body: { teams: await d.teams() }, line: { action: 'teams' } }) });
    reads({ path: '/__dsh_a2a/user/team', give: async (asked) => {
            const name = asked.get('name') ?? '', since = asked.get('after'), most = asked.get('limit'), after = since === null ? undefined : count(since), limit = most === null ? TALK_PAGE : count(most) ?? 0;
            if (name === '')
                return { status: 400, code: 'name', error: 'name must say which team', next: 'pass name as GET /__dsh_a2a/user/teams gives it' };
            if (since !== null && after === undefined)
                return { status: 400, code: 'after', error: 'after must be a whole number', next: 'pass after as the seq of the last answer, or leave it out to begin with the newest' };
            if (limit < 1 || limit > TALK_PAGE_MAX)
                return { status: 400, code: 'limit', error: `limit must be between 1 and ${String(TALK_PAGE_MAX)}`, next: `pass limit as an integer between 1 and ${String(TALK_PAGE_MAX)}, or leave it out for ${String(TALK_PAGE)}` };
            const team = (await d.teams()).find(one => one.name === name);
            if (team === undefined)
                return { status: 404, code: 'unknown-team', error: 'this host has no such team', next: 'read GET /__dsh_a2a/user/teams for the teams of this host; those of another host stand there' };
            const body = talkPage(d.talk(team), { ...(after !== undefined ? { after } : {}), limit, now: (d.now ?? Date.now)() });
            return { body, ...(body.messages.length > 0 || after === undefined ? { line: { action: 'team', target: name } } : {}) };
        } });
}
