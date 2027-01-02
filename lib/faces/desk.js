import { DESK_HEARTBEAT_MS } from "../desk.js";
import { DESK_ASK_PREFIX, DESK_NAME_RE, scopeRefusal } from "../superagent/host/owner-delegate-scope.js";
import { browserOwnerProof, keepControlRefusal } from "../superagent/host/owner-proof.js";
import { thrown } from "../unattended.js";
import { registerFace } from "./route-policy.js";
const DESK_ASK_BODY_MAX_BYTES = 256 * 1024;
function sendJson(res, status, value) {
    const payload = JSON.stringify(value);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
    res.end(payload);
}
function writeSse(res, event, data) {
    if (res.writableEnded || res.destroyed)
        return;
    try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    catch { /* client gone */ }
}
export function registerDeskFaces(server, d) {
    const connectionNow = () => { try {
        return d.ctx.get('connection');
    }
    catch {
        return undefined;
    } };
    const heartbeatMs = d.heartbeatMs ?? DESK_HEARTBEAT_MS;
    const warnAudit = (desk, colleague, outcome, detail) => {
        try {
            d.ctx.logger('a2a').warn(`a2a: desk "${desk}" (${colleague}) audit write failed (${outcome}): ${detail}`);
        }
        catch { /* ignore */ }
    };
    // POST /__dsh_a2a/desk/ask
    d.ctx.effect(() => registerFace(server, {
        kind: 'exact',
        path: '/__dsh_a2a/desk/ask',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'method must be POST' });
                return;
            }
            const proof = browserOwnerProof(connectionNow(), req, { deferAudit: true });
            if (!proof.ok) {
                sendJson(res, proof.status, proof);
                return;
            }
            if (proof.delegate === undefined || proof.scope === undefined) {
                keepControlRefusal(req, 403, 'owner-delegate-scope');
                sendJson(res, 403, scopeRefusal);
                return;
            }
            d.readJsonBody(req, res, async (body) => {
                const rawDesk = typeof body.desk === 'string' ? body.desk.trim() : '';
                if (!DESK_NAME_RE.test(rawDesk)) {
                    sendJson(res, 400, { ok: false, code: 'desk', error: 'desk 名称格式不对。' });
                    return;
                }
                const requiredScope = `${DESK_ASK_PREFIX}${rawDesk}`;
                if (!proof.scope?.includes(requiredScope)) {
                    keepControlRefusal(req, 403, 'owner-delegate-scope');
                    sendJson(res, 403, scopeRefusal);
                    return;
                }
                const prepared = await d.deskService.prepareAsk({
                    desk: rawDesk,
                    colleague: body.colleague,
                    text: body.text,
                    page: body.page,
                    request_id: body.request_id,
                });
                if (!prepared.ok) {
                    sendJson(res, prepared.status, prepared);
                    return;
                }
                let ping;
                let audited = false;
                const recordOutcome = (outcome) => {
                    if (audited)
                        return;
                    audited = true;
                    try {
                        const ok = proof.commit({
                            action: requiredScope,
                            desk: prepared.auditBase.desk,
                            colleague: prepared.auditBase.colleague,
                            chars: prepared.auditBase.chars,
                            textSha256: prepared.auditBase.textSha256,
                            pageChars: prepared.auditBase.pageChars,
                            outcome,
                        });
                        if (!ok)
                            warnAudit(prepared.auditBase.desk, prepared.auditBase.colleague, outcome, 'commit returned false');
                    }
                    catch (error) {
                        warnAudit(prepared.auditBase.desk, prepared.auditBase.colleague, outcome, thrown(error));
                    }
                };
                try {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache, no-transform',
                        'Connection': 'keep-alive',
                        'X-Accel-Buffering': 'no',
                    });
                    res.flushHeaders?.();
                    let closed = false;
                    res.on('close', () => { closed = true; });
                    ping = setInterval(() => {
                        if (closed || res.writableEnded || res.destroyed)
                            return;
                        try {
                            res.write(': ping\n\n');
                        }
                        catch {
                            closed = true;
                        }
                    }, heartbeatMs);
                    ping.unref?.();
                    await prepared.run({
                        onText: (text) => { if (!closed)
                            writeSse(res, 'text', { text }); },
                        onDone: (text) => {
                            if (!closed)
                                writeSse(res, 'done', { text });
                            if (!res.writableEnded && !res.destroyed)
                                res.end();
                        },
                        onError: (code, error) => {
                            if (!closed)
                                writeSse(res, 'error', { code, error });
                            if (!res.writableEnded && !res.destroyed)
                                res.end();
                        },
                    }, recordOutcome);
                }
                finally {
                    if (ping !== undefined)
                        clearInterval(ping);
                    prepared.release();
                    if (!audited) {
                        try {
                            recordOutcome('error');
                        }
                        catch { /* best-effort */ }
                    }
                    if (res.headersSent && !res.writableEnded && !res.destroyed)
                        res.end();
                }
            }, DESK_ASK_BODY_MAX_BYTES);
        }),
    }), 'a2a: reception desk ask face');
    // GET /__dsh_a2a/desk/talk?desk=&colleague=
    d.ctx.effect(() => registerFace(server, {
        kind: 'exact',
        path: '/__dsh_a2a/desk/talk',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'method must be GET' });
                return;
            }
            const proof = browserOwnerProof(connectionNow(), req, { deferAudit: true });
            if (!proof.ok) {
                sendJson(res, proof.status, proof);
                return;
            }
            if (proof.delegate === undefined || proof.scope === undefined) {
                keepControlRefusal(req, 403, 'owner-delegate-scope');
                sendJson(res, 403, scopeRefusal);
                return;
            }
            const params = new URL(req.url ?? '/', 'http://local').searchParams;
            const rawDesk = (params.get('desk') ?? '').trim();
            if (!DESK_NAME_RE.test(rawDesk)) {
                sendJson(res, 400, { ok: false, code: 'desk', error: 'desk 名称格式不对。' });
                return;
            }
            const requiredScope = `${DESK_ASK_PREFIX}${rawDesk}`;
            if (!proof.scope.includes(requiredScope)) {
                keepControlRefusal(req, 403, 'owner-delegate-scope');
                sendJson(res, 403, scopeRefusal);
                return;
            }
            const result = d.deskService.talk(rawDesk, params.get('colleague'));
            if (!result.ok) {
                sendJson(res, result.status, result);
                return;
            }
            try {
                const ok = proof.commit({ action: requiredScope, desk: rawDesk, colleague: result.colleague, outcome: 'talk' });
                if (!ok)
                    warnAudit(rawDesk, result.colleague, 'talk', 'commit returned false');
            }
            catch (error) {
                warnAudit(rawDesk, result.colleague, 'talk', thrown(error));
            }
            sendJson(res, 200, result);
        }),
    }), 'a2a: reception desk talk face');
}
