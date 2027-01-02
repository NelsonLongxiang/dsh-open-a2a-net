import { TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_MAX_LIMIT } from "../session-transcript.js";
import { registerFace } from "./route-policy.js";
/**
 * #282 S1: one next step for each refusal of `/__dsh_a2a/session-log` and `/__dsh_a2a/remote-session-log`,
 * keyed by the refusal's `code`. Names no token, secret, file path or host.
 * @param code - the refusal's code.
 * @returns the single next step to take.
 */
export function sessionLogRefusalNext(code) {
    switch (code) {
        case 'invalid-id':
            return 'pass a plain session id without "/", "\\" or "..", or omit id on /__dsh_a2a/session-log to list readable sessions';
        case 'list-failed':
            return 'check that the host sessions directory is readable on this node, then retry GET /__dsh_a2a/session-log';
        case 'tail-unavailable':
            return 'call GET /__dsh_a2a/session-log without id to list readable session ids on this node, then retry with one of them';
        case 'read-failed':
            return 'check the host transcript file permissions and integrity on this node, then retry GET /__dsh_a2a/session-log';
        case 'unknown-peer':
            return 'pass a tracked peer URL from this node\'s peer list, or add that peer on this host before retrying';
        case 'unknown-team':
            return 'check the team handle against the peer directory and confirm its host peer is tracked and reachable, then retry';
        case 'missing-target':
            return 'pass either peer=<tracked-peer-url> or team=<zone/handle> to /__dsh_a2a/remote-session-log and retry';
        case 'session-not-found':
            return 'list sessions on that peer or pass an explicit id=<session-id> with peer=<tracked-peer-url> and retry';
        case 'remote-unavailable':
            return 'check that the target peer is reachable and linked with a valid key for /a2a/log, then retry';
        default:
            return 'read the error in this reply, correct it and resend';
    }
}
function refuse(code, error) {
    return { ok: false, code, error, next: sessionLogRefusalNext(code) };
}
/**
 * Register the local transcript reader and the remote-log proxy on the shared web server.
 * @param d - the captures listed on {@link SessionLogFaceDeps}.
 */
export function registerSessionLogFaces(webServer, d) {
    const { ctx, config, controlRoute, scanSessionLogList, readSessionLogTail, peerStore, peerFetch, peerRequestHeaders, directoryPeerCandidates, memoizedCardFetch } = d;
    // Session transcript reader (0.6.11): the workbench inspector shows the
    // tail of a LOCAL node's own conversation log inline — owner ruling
    // 2026-10-20 banned navigation, and reading is the need jumps used to
    // serve. The id gate is artifact existence under this host's sessions
    // tree — reading is a host-workbench concern, not a network-membership
    // concern, so archived and never-joined sessions stay readable while the
    // network faces keep their own visibility rules. Path shape is still
    // checked (no '/', '\', '..') and the tree never leaves <dshHome>/sessions.
    // Without an id the same face lists readable sessions (newest activity
    // first, capped) so the workbench directory can offer log rows even when
    // the network directory shows none. Caps mirror session-transcript.ts.
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/session-log',
        handler: controlRoute((req, res) => {
            const url = new URL(req.url ?? '/', 'http://x');
            const id = url.searchParams.get('id') ?? '';
            const limitArg = Number(url.searchParams.get('limit') ?? TRANSCRIPT_DEFAULT_LIMIT);
            const limit = Number.isFinite(limitArg) ? Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(limitArg))) : TRANSCRIPT_DEFAULT_LIMIT;
            let result;
            if (id.includes('/') || id.includes('\\') || id.includes('..')) {
                result = refuse('invalid-id', 'id is required');
            }
            else if (id === '') {
                // Listing face: every session directory holding a log artifact.
                try {
                    const rows = scanSessionLogList();
                    result = { ok: true, count: rows.length, sessions: rows.slice(0, 50) };
                }
                catch (error) {
                    result = refuse('list-failed', `transcript list failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            else {
                try {
                    const tail = readSessionLogTail(id, limit);
                    if (!tail.ok)
                        result = refuse('tail-unavailable', tail.error);
                    else
                        result = { ok: true, id: tail.id, count: tail.messages.length, messages: tail.messages };
                }
                catch (error) {
                    result = refuse('read-failed', `transcript failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            const payload = JSON.stringify(result);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
            res.end(payload);
        }),
    }), 'a2a: session-log route');
    // 0.6.15: the local proxy for REMOTE session logs. The workbench runs
    // in this host's browser page, so cross-host reads must originate from
    // this host (no CORS, one trust boundary). ?team=<zone/id8> resolves
    // directory candidates that publish that team (same walk as routing);
    // ?peer=<base-url> targets one tracked peer directly and MUST name a
    // URL already in the peer store — the proxy never fetches an
    // arbitrary address. The caller label we present is config.team (this
    // node's own zone handle, the same host face quick-dispatch uses).
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/remote-session-log',
        handler: controlRoute(async (req, res) => {
            const url = new URL(req.url ?? '/', 'http://x');
            const team = url.searchParams.get('team') ?? '';
            const peer = url.searchParams.get('peer') ?? '';
            const id = url.searchParams.get('id') ?? '';
            const limitArg = Number(url.searchParams.get('limit') ?? TRANSCRIPT_DEFAULT_LIMIT);
            const limit = Number.isFinite(limitArg) ? Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(limitArg))) : TRANSCRIPT_DEFAULT_LIMIT;
            const finish = (body) => {
                const payload = JSON.stringify(body);
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
            };
            if (id.includes('/') || id.includes('\\') || id.includes('..')) {
                finish(refuse('invalid-id', 'id is required'));
                return;
            }
            const trackedPeers = new Set(peerStore.list().map(entry => entry.replace(/\/+$/, '')));
            let targets;
            if (peer !== '') {
                const normalized = peer.replace(/\/+$/, '');
                if (!trackedPeers.has(normalized)) {
                    finish(refuse('unknown-peer', 'unknown peer on this node — the proxy only reads tracked peers'));
                    return;
                }
                targets = [normalized];
            }
            else if (team !== '') {
                const failures = [];
                targets = await directoryPeerCandidates(memoizedCardFetch(), team, failures);
                if (targets.length === 0) {
                    finish(refuse('unknown-team', `no directory candidate publishes team "${team}"${failures.length > 0 ? ` (${failures.slice(0, 3).join('; ')})` : ''}`));
                    return;
                }
            }
            else {
                finish(refuse('missing-target', 'team or peer is required'));
                return;
            }
            // 0.6.16: a team-handle read without an explicit id names a NODE, not
            // a session. The handle suffix (zone/<id8>) is the first 8 hex of the
            // peer-side session id (sessionTeamOf), so resolve the listing once
            // and pick that session — bare zone teams fall back to the newest.
            // An explicit id (peer drill) short-circuits this.
            let resolvedId = id;
            if (resolvedId === '' && team !== '') {
                const suffix = team.includes('/') ? team.slice(team.lastIndexOf('/') + 1) : '';
                for (const base of targets) {
                    const listUrl = new URL('/a2a/log', base);
                    listUrl.searchParams.set('caller_session', config.team);
                    try {
                        const listResponse = await peerFetch(listUrl, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json', ...peerRequestHeaders(new URL('/a2a/log', base).toString(), 'GET') } });
                        const listBody = await listResponse.json().catch(() => ({ ok: false, error: `peer answered HTTP ${listResponse.status}` }));
                        if (listResponse.ok && listBody.ok === true && Array.isArray(listBody.sessions)) {
                            const picked = suffix !== '' ? listBody.sessions.find(row => row.id.includes(suffix)) : listBody.sessions[0];
                            if (picked !== undefined) {
                                resolvedId = picked.id;
                                break;
                            }
                        }
                    }
                    catch {
                        // listing failed on this candidate — the tail attempt below
                        // will surface the honest error for the same base
                    }
                }
                if (resolvedId === '') {
                    finish(refuse('session-not-found', `no readable session on this peer matches "${team}"`));
                    return;
                }
            }
            const attempts = [];
            for (const base of targets) {
                const target = new URL('/a2a/log', base);
                target.searchParams.set('caller_session', config.team);
                if (resolvedId !== '')
                    target.searchParams.set('id', resolvedId);
                target.searchParams.set('limit', String(limit));
                try {
                    const response = await peerFetch(target, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json', ...peerRequestHeaders(new URL('/a2a/log', base).toString(), 'GET') } });
                    const body = await response.json().catch(() => ({ ok: false, error: `peer answered HTTP ${response.status}` }));
                    if (response.ok && body.ok === true) {
                        finish({ ...body, via: base });
                        return;
                    }
                    attempts.push(`${base}: ${body.error ?? `HTTP ${response.status}`}`);
                }
                catch (error) {
                    attempts.push(`${base}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            finish(refuse('remote-unavailable', `remote log unavailable — ${attempts.join(' | ')}`));
        }),
    }), 'a2a: remote-session-log proxy route');
}
