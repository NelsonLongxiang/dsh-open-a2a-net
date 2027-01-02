import { askOwnHost } from "../own-request.js";
import { browserOwnerProof } from "../superagent/host/owner-proof.js";
import { OWNER_DELEGATE_HEADER } from "../superagent/host/owner-delegate.js";
import { SAFE_VERSION } from "../superagent/host/node-ops.js";
import { registerFace } from "./route-policy.js";
/**
 * #282 S1: one next step for each refusal of this face, keyed by the refusal's `code` (and, for the four `input` refusals,
 * by which field was wrong, so each says what to send instead). It names no token, path or host.
 * @param code - the refusal's code (`input` refusals pass `input-<field>`).
 * @returns the step to take.
 */
export function nodeOpsRefusalNext(code) {
    switch (code) {
        case 'method':
            return 'use GET /__dsh_a2a/node-ops to read the status, or POST the same path with { action } to run an operation';
        case 'input-install':
            return 'install takes the tarball as base64 in tgz, or in release the version of the release that the node is to fetch, and with it the tarball\'s sha256 as 64 hex characters; send these and retry';
        case 'input-declare':
            return 'pass declare as npm (the tarball is the registry\'s own for that version) or file, or leave it out, and retry';
        case 'input-rollback':
            return 'pass id as a backup id listed by GET /__dsh_a2a/node-ops, or leave it out to roll back to the latest backup';
        case 'input-action':
            return 'pass action as install, rollback or restart and retry';
        case 'owner-proof':
            return 'run node operations from the logged-in DSH browser owner session, or with a live owner delegate token';
        case 'owner-delegate':
            return 'the owner delegate token presented here is unknown, revoked or expired: present a live one, or run this from the logged-in browser owner session';
        case 'owner-delegate-scope':
            return 'this owner delegate token is not scoped for node operations: use a token whose scope includes them, or run this from the browser owner session';
        case 'owner-auth-unavailable':
            return 'restore or upgrade the host DSH browser owner auth service, then retry; nothing was changed on this node';
        case 'on-behalf-of':
            return 'send a valid on-behalf-of header carrying both id and name, or drop it and act as the browser owner, then retry';
        case 'not-installed':
            return 'this node runs from a source checkout, which node operations never replace: update the checkout itself instead';
        case 'busy':
            return 'another node operation is running: read GET /__dsh_a2a/node-ops until it has finished, then retry';
        case 'tarball':
            return 'build the plugin tarball again (pnpm pack) and send that file; this one could not be unpacked as the plugin package';
        case 'fetch':
            return 'see that this version has a release and that the node reaches github.com, and send the same again; or send the tarball itself in tgz';
        case 'deps-changed':
            return 'this tarball changes the plugin\'s dependencies, which an unpack-only install cannot add: update the node through its package manager, or pass forceDeps if you know the new dependencies are already present';
        case 'no-backup':
            return 'read GET /__dsh_a2a/node-ops for the backups this node keeps and pass one of their ids, or install a tarball instead';
        case 'restart-unavailable':
            return 'install a dsh-simple-restart made for the DSH version of that machine, or switch on the one that is there, then restart DSH there by hand; the operation before it was kept';
        case 'restart-unreachable':
            return 'the restart route on this node did not answer: check that DSH is serving, then send action restart again';
        case 'failed':
            return 'the operation stopped on an unexpected error: read GET /__dsh_a2a/node-ops to see what changed before retrying';
        default:
            return 'read the error in this reply, correct it and resend';
    }
}
/** With a next step when the answer is a refusal (`ok: false`), unchanged otherwise. */
function withNext(out) {
    return out.ok === false && out.next === undefined ? { ...out, next: nodeOpsRefusalNext(typeof out.code === 'string' ? out.code : '') } : out;
}
/** A base64 tarball of up to ~30 MB. */
export const MAX_NODE_OPS_BODY_BYTES = 40_000_000;
/**
 * Ask this node's dsh-simple-restart route to restart it, the way a same-origin browser on this machine would.
 * @param port - the port this host serves on.
 * @param ctx - the plugin's context.
 * @returns the route's answer, with its HTTP status.
 */
export async function loopbackRestart(port, ctx) {
    try {
        const res = await askOwnHost(ctx, port, '/dsh-simple-restart/api/restart', 'POST');
        // An address that no plugin serves: 405 where the host's own web page answers for the rest, which takes GET only, else 404.
        if (res.status === 404 || res.status === 405)
            return { ok: false, status: res.status, code: 'restart-unavailable', error: 'no dsh-simple-restart plugin runs on this node: it is not installed or is switched off, or DSH left it out as not made for its version' };
        let body = {};
        try {
            body = await res.json();
        }
        catch { /* answered without JSON */ }
        return { ...body, ok: res.status === 202, status: res.status };
    }
    catch (error) {
        return { ok: false, code: 'restart-unreachable', error: `the restart route did not answer on http://127.0.0.1:${String(port)}: ${String(error)}` };
    }
}
/**
 * Register the node operations face.
 * @param server - the host's web server.
 * @param d - what the face needs.
 */
export function registerNodeOpsFace(server, d) {
    const restart = d.restart ?? ((port) => loopbackRestart(port, d.ctx));
    d.ctx.effect(() => registerFace(server, {
        kind: 'exact',
        path: '/__dsh_a2a/node-ops',
        handler: d.controlRoute((req, res) => {
            const send = (status, value) => { const payload = JSON.stringify(value); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
            if (req.method === 'GET') {
                send(200, d.ops.status());
                return;
            }
            if (req.method !== 'POST') {
                send(405, { ok: false, code: 'method', error: 'GET status or POST an operation', next: nodeOpsRefusalNext('method') });
                return;
            }
            let connection;
            try {
                connection = d.ctx.get('connection');
            }
            catch { /* refused below */ }
            const proof = browserOwnerProof(connection, req);
            if (!proof.ok) {
                send(proof.status, { ...proof, next: nodeOpsRefusalNext(String(proof.code)) });
                return;
            }
            const who = req.headers[OWNER_DELEGATE_HEADER] !== undefined ? 'delegate' : 'owner';
            // Not where the request came in: at the own port for other hosts (src/peer-door.ts) there is no restart route.
            const port = server.port ?? req.socket.localPort ?? 0;
            d.readJsonBody(req, res, (body) => {
                const f = body;
                const thenRestart = async (out) => {
                    if (out.ok !== true || f.restart !== true) {
                        send(200, withNext(out));
                        return;
                    }
                    const answer = await restart(port);
                    d.ops.logRestart(who, answer);
                    send(200, { ...out, restart: withNext(answer) });
                };
                // #898 review P2: an unexpected failure still answers the request instead of leaving it hanging.
                const failed = (error) => { try {
                    send(500, { ok: false, code: 'failed', error: String(error?.message ?? error), next: nodeOpsRefusalNext('failed') });
                }
                catch { /* already answered */ } };
                if (f.action === 'install') {
                    const { tgz, release } = f, named = typeof release === 'string' && SAFE_VERSION.test(release);
                    if ((release === undefined ? typeof tgz !== 'string' : tgz !== undefined || !named) || typeof f.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(f.sha256)) {
                        send(400, { ok: false, code: 'input', error: 'install takes tgz (base64) or release (a version), and sha256 (hex)', next: nodeOpsRefusalNext('input-install') });
                        return;
                    }
                    // #936: how the profile declares it; the CLI says npm when the tarball is the registry's own for that version.
                    if (f.declare !== undefined && f.declare !== 'npm' && f.declare !== 'file') {
                        send(400, { ok: false, code: 'input', error: 'declare is npm or file', next: nodeOpsRefusalNext('input-declare') });
                        return;
                    }
                    const how = [f.sha256, who, f.forceDeps === true, f.declare === 'npm' ? 'npm' : 'file'];
                    if (named) {
                        void d.ops.installRelease(release, ...how).then(thenRestart).catch(failed);
                        return;
                    }
                    void thenRestart(d.ops.install(Buffer.from(tgz, 'base64'), ...how)).catch(failed);
                    return;
                }
                if (f.action === 'rollback') {
                    if (f.id !== undefined && typeof f.id !== 'string') {
                        send(400, { ok: false, code: 'input', error: 'id must be a backup id', next: nodeOpsRefusalNext('input-rollback') });
                        return;
                    }
                    void thenRestart(d.ops.rollback(who, f.id)).catch(failed);
                    return;
                }
                if (f.action === 'restart') {
                    void restart(port).then((answer) => { d.ops.logRestart(who, answer); send(200, withNext(answer)); }).catch(failed);
                    return;
                }
                send(400, { ok: false, code: 'input', error: 'action must be install, rollback or restart', next: nodeOpsRefusalNext('input-action') });
            }, MAX_NODE_OPS_BODY_BYTES);
        }),
    }), 'a2a: owner node operations');
}
