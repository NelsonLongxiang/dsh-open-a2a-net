/**
 * superagent's HTTP faces (moved out of src/index.ts for the #77 / #570 line ratchet): the owner's control route, the two
 * signed host-to-host faces, decision cards and their files, the model catalog, and the instance's teams. Behaviour is
 * unchanged; what the faces need from the host's closure comes in as {@link SuperagentFaceDeps}.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/superagent
 */
import { CLI_HANDLE_RE } from "../cli-deposit.js";
import { isCredentialSummary, optionIds, needsInput, recommendedNeedsInput } from "../superagent/host/decisions.js";
/** #888 D4: the two derived input flags the decision pages read; never stored with the card. */
// #923: each listed card carries its options' ids and the recommendation's, for deciding by id.
const optionIdFlags = (card) => optionIds(card);
const inputFlags = (card) => ({ needsInput: needsInput(card), recommendedNeedsInput: recommendedNeedsInput(card) });
import { originClaimRefusalNext } from "../origin-claim.js";
import { BLOB_FILE_MAX, formatFileRef } from "../blob-store.js";
import { DECISION_PENDING_BY, decisionPendingAudience } from "../superagent/host/decisions.js";
import { parseStateQuery, STATE_SECTIONS } from "../superagent/host/state-query.js";
import { TICKET_DIRS_LIMIT_DEFAULT, TICKET_DIRS_LIMIT_MAX, ticketDirSources, ticketDirsView } from "../superagent/host/ticket-dirs.js";
import { verifyCard } from "../card.js";
import { claimCovers } from "../task-auth.js";
import { hostModels } from "../user-session-model.js";
import { browserOwnerProof, deliverableScoreProof, keepControlRefusal, needsBrowserOwnerAlone, needsTeamDelegateProof, touchesRules } from "../superagent/host/owner-proof.js";
import { OWNER_DELEGATE_AUDIT_LIMIT_MAX, OWNER_DELEGATE_HEADER, issueOwnerDelegate, parseOwnerDelegates, readOwnerDelegateAudit, revokeOwnerDelegate } from "../superagent/host/owner-delegate.js";
import { OwnerPairings } from "../superagent/host/owner-pairing.js";
import { clickLink, EVERYTHING } from "../owner-clicks.js";
import { scopeRefusal, validOwnerScope } from "../superagent/host/owner-delegate-scope.js";
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canvasOwnerFingerprint, splitCanvasOwner } from "../canvas-id.js";
import { readPeerStatusQuery } from "../superagent/host/peer-channel.js";
import { attended, registerFace } from "./route-policy.js";
/**
 * The registry's teams as the ticket-dirs view and the retirer read them (#1420).
 * @param teams - the registry.
 * @returns each team's ledger visit, archive and captured workspaces.
 */
export function ticketDirTeams(teams) {
    return teams.rows().flatMap((row) => {
        const team = teams.get(row.id);
        return team === undefined ? [] : [{ id: row.id, forEachTicket: visit => team.store.tickets.forEach(visit), archived: () => team.archivedTickets(), workspaces: () => team.executor.capturedWorkspaces() }];
    });
}
/**
 * Each live seat's working directory, as its session header has it.
 * @param sessionNodes - the live seats.
 * @returns their cwds.
 */
export function liveSeatCwds(sessionNodes) {
    const cwds = [];
    for (const agent of sessionNodes.values()) {
        const cwd = agent.session?.header?.cwd;
        if (typeof cwd === 'string')
            cwds.push(cwd);
    }
    return cwds;
}
/** The view with the last retirement pass beside it: per row what the pass decided, and its counts (#1420 slice 2b); with
 *  the purge on, per row what it would remove or removed, and its counts (slice 2c). */
function withRetire(view, report) {
    const byPath = new Map(report.rows.map(row => [row.path, row]));
    const purged = new Map((report.purge?.rows ?? []).map(row => [row.path, row]));
    return {
        ...view,
        rows: view.rows.map((row) => {
            const outcome = byPath.get(row.path), purge = purged.get(row.path);
            if (outcome === undefined && purge === undefined)
                return row;
            return {
                ...row,
                ...(outcome !== undefined ? { retire: { action: outcome.action, status: outcome.status, ...(outcome.reason !== '' ? { reason: outcome.reason } : {}), ...(outcome.detail !== '' ? { detail: outcome.detail } : {}) } } : {}),
                ...(purge !== undefined ? { purge: purge.reason !== '' ? { reason: purge.reason } : { targets: purge.targets.map(t => ({ class: t.class, path: t.path, status: t.status, ...(t.detail !== '' ? { detail: t.detail } : {}), ...(t.removedEntries > 0 ? { removedEntries: t.removedEntries, freedBytes: t.freedBytes } : {}) })) } } : {}),
            };
        }),
        retire: { mode: report.mode, at: report.at, finishedAt: report.finishedAt, processScan: report.processScan, counts: report.counts },
        ...(report.purge !== undefined ? { purge: { mode: report.purge.mode, counts: report.purge.counts } } : {}),
    };
}
/**
 * #282 S1: map a superagent-face refusal code to one concrete next step the caller can take.
 * Every refusal carries exactly one `next`; none leaks tokens, delegate credentials or internal paths.
 */
export function superagentFaceRefusalNext(code, reason) {
    switch (code) {
        case 'method':
            return 'read the route docs for /__dsh_a2a/superagent* and resend with the method it names (GET to read, POST to write)';
        // The two host-to-host faces (/a2a/superagent-member, /a2a/superagent-team) are not under that path and take one
        // thing each, so they name what they take. Their refusals carry these codes outright; deriving them from the
        // error text read them as a fault of this host (#282 review round 3).
        case 'peer-method':
            return 'POST a JSON body to this host-to-host face; it takes no other method';
        case 'peer-body':
            return 'send the body as one JSON object and resend';
        case 'peer-too-large':
            return 'send a body of at most 64 KiB; these host-to-host faces take no more';
        case 'action':
            return 'send one of the documented action values in the JSON body and retry';
        case 'owner-proof':
            return 'open this host in the DSH browser as its logged-in owner and resend the request from that page';
        case 'owner-auth-unavailable':
            return 'wait for the DSH browser owner auth service to come back, then retry the same request';
        case 'no-owner-login':
            return 'on the machine of that node run `a2a-net user issue --dsh-home DIR`, and take its token over here with `a2a-net user import --token-file F`';
        case 'owner-delegate':
            return 'pass a valid, not-yet-revoked owner-delegate credential in the delegate header (issue one via POST /__dsh_a2a/owner-delegates) and retry';
        case 'owner-delegate-scope':
            return 'have the owner issue a delegate whose scope covers this action, then retry with it';
        case 'on-behalf-of':
            return 'send the on-behalf-of header with a valid id and name, or drop it, then retry';
        case 'name':
            return 'pass name as a non-empty string of at most 80 characters and retry';
        case 'scope':
            return 'pass scope as one of the documented owner-delegate scopes and retry';
        case 'limit':
            return `pass limit as an integer between 1 and ${String(OWNER_DELEGATE_AUDIT_LIMIT_MAX)} and retry`;
        case 'team':
            return 'run GET /__dsh_a2a/superagent/teams to list the teams on this instance and retry with an existing teamId';
        case 'team-required':
            return 'resend with an explicit teamId (use the teamId in this answer if present, or an empty string for the primary team)';
        case 'ambiguous-ticket':
            return 'resend with the full ticket ID';
        case 'query':
            return `fix the state query parameters to the listed sections (${STATE_SECTIONS.join(', ')}) and retry`;
        case 'body':
            return 'send a JSON object body with the documented fields and retry';
        case 'score':
            return 'send either an integer score from 1 to 5 or disposition "skip" (never both, skip requires a nonblank reason), with reason and feedback each at most 2000 characters, and retry';
        case 'reason':
            return 'pass a non-empty reason string within the documented length limit and retry';
        case 'card':
            return 'read the waiting decision cards via GET /__dsh_a2a/superagent/decisions and retry with a live card id';
        // #282 review round 3: codes the decision route passes through from the host, each with one clear next step.
        case 'no-card':
            // Not the `card` next step: this question is not a card with options at all, so there is no card id to retry with.
            return 'that question takes a text answer, not an option: resend with text only';
        case 'needs-choice':
            return 'choose one of the card options by name and resend; a decision of this level cannot be approved with one click';
        case 'needs-input':
            // #929: the owner can fill it in from the CLI too (user decide <card> / user answer <ticket> with --option and the text or --file)
            return 'an option needs something filled in (text or a file): resend naming the option (--option <text|o2|2>) with the text or the file, or fill it in on the decision page';
        // #282 review round 4: the non-5xx 200 refusals that matched no prefix above.
        case 'input':
            return 'read the error in this reply: it names the input or precondition that was refused; correct it and resend';
        case 'already-decided':
            return 'that card was already decided: read the waiting decision cards via GET /__dsh_a2a/superagent/decisions for what is still open';
        // #282 review round 4: the id named nothing live (a revoked delegate, a pairing no longer pending).
        case 'not-found':
            return 'nothing live matches the id in this request: re-read the list it came from (GET /__dsh_a2a/owner-delegates) and retry with a current one';
        // #282 review round 4: peer-channel and remote-operation refusals carry code 'op' and no error text.
        case 'op':
            return 'this peer operation was refused for the reason this reply carries; re-read the channel or operation state before sending it again';
        case 'not-owner':
            return 'only the owner can do this, on their own decision page; a delegate or observer session cannot';
        case 'choice':
            return 'send the option id the card offers (attachments only on non-peer-channel cards) and retry';
        case 'stale':
            return 're-read the decision card (its question generation changed) and stage against the new one';
        case 'ticket-mismatch':
            return 'use the card id that belongs to that ticket (re-read the decisions) and retry';
        case 'too-large':
            return `shrink the file to at most ${String(BLOB_FILE_MAX)} bytes and upload again`;
        case 'file':
            return 'read the card again for the current file sha256 reference; the channel keeps files for 24 hours';
        case 'outbound-input':
            return 'send only the original card id and its displayed task id (no replaced target, text or sender) and retry';
        case 'narrow-recovery-input':
            return 'for prepare send card_id, task_id, receiver (home, key, session), reconciliation and checked_original_chain true; for reconcile or send send card_id, task_id and permit';
        case 'narrow-recovery-receiver':
        case 'narrow-recovery-unavailable':
        case 'outbound-unavailable':
            return 'retry the same action once the outbound channel of this host recovers; re-read the card first if it moved';
        case 'unavailable':
            return 'retry the same request once this host finishes the pending write';
        case 'diagnostics-unavailable':
            return 'retry GET /__dsh_a2a/superagent/diagnostics once the sessions service is back';
        case 'ticket-dirs-limit':
            return `pass limit as an integer between 1 and ${String(TICKET_DIRS_LIMIT_MAX)}, or leave it out for the first ${String(TICKET_DIRS_LIMIT_DEFAULT)} rows, and retry`;
        case 'ticket-dirs-unavailable':
            return 'retry GET /__dsh_a2a/superagent/ticket-dirs once; if it keeps failing, check this host can still list its seats\' workspaces';
        case 'internal-error':
            return 'retry the same request once; if it keeps failing inspect the logs of this host for the superagent face error';
        // Codes this face already emits in its own source (#282 review, round 1).
        case 'handle':
            return 'pass handle as a root team identity of the form <name>/<16 hex> and retry';
        case 'arguments':
            return 'send a JSON object body with the documented fields (not null, not an array) and retry';
        case 'catalog':
            return 'retry the model catalog read once the model service answers; if it keeps failing check that a model provider is configured on this host';
        case 'no-service':
            return 'configure a model provider on this host (the model catalog service is not available) and retry';
        case 'not-allowed':
            return 'submit the change through the owner-local route only (source \'owner-local\' or omitted); other sources are refused here';
        case 'not-granted':
            return 'read the waiting decision card again and decide a card that is still live (this one was already decided or is no longer granted)';
        case 'not-live':
            return 'open this session in the DSH page of this host, which loads it, then send the same request again';
        case 'not-joined':
            return 'join this session to the A2A network first (the a2a_whoami tool shows the join state), then retry the request';
        case 'not-listed':
            return 'run a2a_teams to list the teams reachable from this host and retry with one of their addresses';
        case 'not-member':
            return 'use a signer that is a member of the team this request is for, then retry';
        case 'not-signer':
            return 'sign the request with the key that speaks for the named member, then retry';
        case 'not-team':
            return 'run GET /__dsh_a2a/superagent/teams to list this instance\'s teams and retry naming an existing one';
        case 'text':
            return 'send text as a non-empty string of at most 20000 characters and retry';
        // Review of #1526 (should-fix 1): a split's part request is not judged on its own, so there is nothing to correct.
        case 'splitPart':
            return 'nothing to resend; follow the ticket the error names';
        case 'untrusted-origin':
            return originClaimRefusalNext(reason) ?? 'send a signed, body-bound OriginClaim with the request (the host refuses an unbound or untrusted origin) and retry';
        default:
            // Codes the services hand back through this face (staffing, scheduling, recovery) are not enumerated
            // one by one. Their `error` names the refused input, so the honest next step is to read it and resend.
            return 'read the error in this reply: it names the input or precondition that was refused; correct it and resend';
    }
}
/**
 * Derive the refusal code of a bare `{ ok: false, error }` payload.
 *
 * The face reports many caller-side problems with a 200 status (canvas id shape, an unknown action, a missing handle, a
 * captured exception), so the error text is consulted first and independently of the status: a 200 refusal that says
 * `action must be …` is an input problem, not a server fault, and telling the caller to retry and read the host log
 * would send them into the same refusal again.
 */
function superagentRefusalCode(status, payload) {
    if (typeof payload.code === 'string' && payload.code !== '')
        return payload.code;
    const error = typeof payload.error === 'string' ? payload.error : '';
    // Caller-side input errors, whatever the status the face chose to send them under.
    // #282 review round 3: the three input refusals of the two host-to-host faces. Left underived they read as a fault of this host.
    if (error === 'POST required')
        return 'peer-method';
    if (error === 'not JSON')
        return 'peer-body';
    if (error === 'payload too large')
        return 'peer-too-large';
    if (error.startsWith('action '))
        return 'action';
    if (error.startsWith('limit '))
        return 'limit';
    if (error.startsWith('name '))
        return 'name';
    if (error.startsWith('scope '))
        return 'scope';
    if (error.startsWith('text '))
        return 'text';
    if (error.startsWith('handle '))
        return 'handle';
    if (error.startsWith('team must be a canvas id'))
        return 'body';
    if (error.startsWith('that canvas is this host'))
        return 'body';
    if (error.startsWith('the team is bound to no canvas'))
        return 'team';
    if (error.startsWith('the team host must be a linked peer'))
        return 'team';
    if (error.startsWith('no linked peer'))
        return 'team';
    if (error.includes('must be a linked peer'))
        return 'team';
    if (payload.sections !== undefined)
        return 'query';
    // Status-based fallbacks for the shapes that carry no useful text.
    if (status === 405)
        return 'method';
    if (status === 410)
        return 'file';
    if (status === 413)
        return 'too-large';
    if (status === 404)
        return error === 'no such file on a card' ? 'file' : 'team';
    if (status === 400)
        return 'body';
    if (status === 503)
        return 'unavailable';
    if (status >= 500)
        return 'internal-error';
    // A 200 refusal whose text matched nothing above is NOT taken for a fault of this host (#282 review round 4).
    // This face passes through many service-layer refusals — a settings field that will not parse, a team missing its
    // canvas or router, a seat that does not exist, a delegate id already revoked — and those are the caller's own
    // input or a "not found", not a crash. Telling them to retry and read this host's logs sends them the wrong way,
    // and for the bare { ok: false } refusals there is not even an error to read. The catch arms of this face, which
    // really are captured exceptions, now say code: 'internal-error' themselves.
    return 'input';
}
/**
 * #282 S1: give one superagent-face refusal its `code` and its single `next`. Successful payloads pass through
 * untouched, so this is safe to wrap around every `send` of the face.
 */
export function superagentRefusal(status, value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return value;
    const payload = value;
    const isRefusal = payload.ok === false || (status >= 400 && typeof payload.code === 'string');
    if (!isRefusal)
        return value;
    const code = superagentRefusalCode(status, payload);
    const next = typeof payload.next === 'string' && payload.next.length > 0 ? payload.next : superagentFaceRefusalNext(code);
    return { ...payload, ok: false, code, next };
}
/**
 * Register every superagent face on the settled web server.
 * @param webServer - the host's web server.
 * @param d - what the faces need from the host.
 */
export function registerSuperagentFaces(webServer, d) {
    const { ctx, config, superagentHost, superagentTeams, controlRoute, readJsonBody, recordActivity, routeTrunk, sessionNodes, sessionPresetOf, sessionTeamOf, joinedSessions, archivedSessionFilter, verifyOriginClaim, fetchPeerCard, peerStore, cardCache, ownCanvasFingerprint, peerAdmissionLinkState, blobStore, sidebarSends } = d;
    const requireBrowserOwner = (req, send, delegate = true) => {
        let connection;
        try {
            connection = ctx.get('connection');
        }
        catch { /* inactive provider: the unavailable proof below refuses */ }
        const proof = browserOwnerProof(connection, req, { delegate });
        if (!proof.ok) {
            send(proof.status, proof);
            return false;
        }
        return true;
    };
    // #1248: an answer records who sent it, so it reads the principal from the same proof: no proxy means the browser owner.
    const requireOwnerSender = (req, send) => {
        let connection;
        try {
            connection = ctx.get('connection');
        }
        catch { /* inactive provider: the unavailable proof below refuses */ }
        const proof = browserOwnerProof(connection, req, { deferAudit: true });
        if (!proof.ok) {
            send(proof.status, proof);
            return undefined;
        }
        if (proof.delegate === undefined)
            return {};
        if (!proof.commit({})) {
            send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
            return undefined;
        }
        return { proxy: { name: proof.delegate.name, ...(proof.onBehalfOf !== undefined ? { onBehalfOf: proof.onBehalfOf.name } : {}) } };
    };
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/superagent/diagnostics',
        handler: controlRoute((req, res) => {
            const send = (status, value) => {
                value = superagentRefusal(status, value);
                res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(value));
            };
            if (!requireBrowserOwner(req, send, false))
                return;
            if (req.method !== 'GET') {
                send(405, { code: 'method' });
                return;
            }
            try {
                const sessions = ctx.get('sessions');
                if (sessions === undefined) {
                    send(503, { code: 'diagnostics-unavailable' });
                    return;
                }
                const liveSessions = sessions.list().length;
                const parsedTranscriptBytesEstimate = d.transcriptCache.parsedBytesEstimate();
                const teamHistoryFileBytes = superagentTeams.all().reduce((bytes, team) => bytes + team.store.historyFileBytes(), 0);
                send(200, { liveSessions, parsedTranscriptBytesEstimate, teamHistoryFileBytes, unreleasedQueryLeases: '未采集' });
            }
            catch {
                send(503, { code: 'diagnostics-unavailable' });
            }
        }),
    }), 'a2a: owner aggregate diagnostics');
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/superagent/ticket-dirs',
        handler: controlRoute((req, res) => {
            const send = (status, value) => {
                value = superagentRefusal(status, value);
                res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(value));
            };
            if (!requireBrowserOwner(req, send, false))
                return;
            if (req.method !== 'GET') {
                send(405, { code: 'method' });
                return;
            }
            // #1420 slice 1: the ticket directories members left in their workspaces, by name only, classified against the teams'
            // tickets and their retention archives. Roots: every live seat's cwd and every workspace captured for an assignment.
            const raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('limit');
            let limit = TICKET_DIRS_LIMIT_DEFAULT;
            if (raw !== null) {
                const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
                if (!Number.isInteger(parsed) || parsed < 1 || parsed > TICKET_DIRS_LIMIT_MAX) {
                    send(400, { ok: false, code: 'ticket-dirs-limit', error: `limit must be an integer 1..${String(TICKET_DIRS_LIMIT_MAX)}` });
                    return;
                }
                limit = parsed;
            }
            try {
                const { roots, ledger } = ticketDirSources(ticketDirTeams(superagentTeams), d.seatCwds());
                const view = ticketDirsView({ roots, ledger, now: new Date().toISOString(), limit });
                // #1420 slices 2b and 2c: what the last retirement pass decided for each row, what its purge took, and their counts.
                const report = d.ticketDirRetire?.();
                send(200, report === undefined ? view : withRetire(view, report));
            }
            catch {
                send(503, { ok: false, code: 'ticket-dirs-unavailable', error: 'the ticket directories could not be listed; nothing was returned' });
            }
        }),
    }), 'a2a: owner ticket directories view');
    {
        // superagent design v4, PR-B: the owner's workbench face of the engine (owner control route only).
        // GET: the engine state; POST: settings (router, allowed senders, Sources, pause), request (the workbench Source),
        // stop / retry a ticket (upstream's people commands).
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method === 'GET') {
                    if (needsTeamDelegateProof(req) && !requireBrowserOwner(req, send))
                        return;
                    const params = new URL(req.url ?? '/', 'http://x').searchParams;
                    const asked = superagentTeams.get(params.get('teamId') ?? undefined);
                    if (asked === undefined) {
                        send(404, { ok: false, error: 'no such team on this instance' });
                        return;
                    }
                    // The team page's 搜索: this team's records only, like the state it reads.
                    const search = params.get('search');
                    if (search !== null) {
                        send(200, asked.search(search));
                        return;
                    }
                    // #1088: `only`, `open` and `summaryMax` trim the state on this side; with none of them it is all of it, as before.
                    const query = parseStateQuery(params);
                    if ('error' in query) {
                        send(400, { ok: false, error: query.error, sections: STATE_SECTIONS });
                        return;
                    }
                    send(200, asked.state(query));
                    return;
                }
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    const sa = superagentTeams.get(typeof fields.teamId === 'string' ? fields.teamId : undefined);
                    if (sa === undefined) {
                        send(404, { ok: false, error: 'no such team on this instance' });
                        return;
                    }
                    try {
                        if (fields.action === 'settings') {
                            const save = () => { send(200, sa.saveSettings(fields.settings, id => joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true, sessionPresetOf, 'owner')); };
                            // A shell on this machine passes the control route; a rule change needs what only the owner's browser holds (design D10).
                            if (!touchesRules(fields.settings)) {
                                save();
                                return;
                            }
                            if (requireBrowserOwner(req, send, !needsBrowserOwnerAlone(fields.settings)))
                                save();
                            return;
                        }
                        else if (fields.action === 'sync-github-allowed') {
                            // Design github-issues G6, G7: add the repositories' collaborators with push access to allowed.github; owner only.
                            if (!requireBrowserOwner(req, send))
                                return;
                            void (async () => {
                                const found = await sa.githubCollaborators();
                                if (!found.ok) {
                                    send(200, found);
                                    return;
                                }
                                const before = sa.settings.allowed.github ?? [];
                                const added = found.logins.filter(login => !before.some(a => a.toLowerCase() === login.toLowerCase()));
                                if (added.length === 0) {
                                    send(200, { ok: true, added: [], allowed: before });
                                    return;
                                }
                                const saved = sa.saveSettings({ allowed: { github: [...before, ...added] } }, id => joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true, sessionPresetOf, 'owner');
                                send(200, saved.ok ? { ok: true, added, allowed: saved.settings.allowed.github } : saved);
                            })().catch((error) => { send(500, { ok: false, error: String(error) }); });
                            return;
                        }
                        else if (fields.action === 'outbound-narrow-prepare' || fields.action === 'outbound-narrow-reconcile' || fields.action === 'outbound-narrow-send') {
                            if (!requireBrowserOwner(req, send))
                                return;
                            const preparing = fields.action === 'outbound-narrow-prepare';
                            const allowed = new Set(['action', 'teamId', 'card_id', 'task_id', ...(preparing ? ['receiver', 'reconciliation', 'checked_original_chain'] : ['permit'])]);
                            if (Object.keys(fields).some(k => !allowed.has(k)) || typeof fields.card_id !== 'string' || typeof fields.task_id !== 'string' || fields.card_id.length > 100 || fields.task_id.length > 80) {
                                send(400, { ok: false, code: 'narrow-recovery-input' });
                                return;
                            }
                            if (preparing) {
                                const r = fields.receiver;
                                if (fields.checked_original_chain !== true || typeof fields.reconciliation !== 'string' || !r || typeof r.home !== 'string' || typeof r.key !== 'string' || typeof r.session !== 'string' || Object.keys(r).some(k => !['home', 'key', 'session'].includes(k))) {
                                    send(400, { ok: false, code: 'narrow-recovery-receiver' });
                                    return;
                                }
                                void sa.prepareNarrowOutbound(fields.card_id, fields.task_id, { home: r.home, key: r.key, session: r.session }, fields.reconciliation).then(r => send(200, r)).catch(() => send(503, { ok: false, code: 'narrow-recovery-unavailable' }));
                            }
                            else
                                void sa.runNarrowOutbound(fields.card_id, fields.task_id, fields.permit, fields.action === 'outbound-narrow-send').then(r => send(200, r)).catch(() => send(503, { ok: false, code: 'narrow-recovery-unavailable' }));
                            return;
                        }
                        else if (fields.action === 'outbound-reconcile' || fields.action === 'outbound-retry') {
                            if (!requireBrowserOwner(req, send))
                                return;
                            const allowed = new Set(['action', 'teamId', 'card_id', 'task_id']);
                            if (Object.keys(fields).some(key => !allowed.has(key)) || typeof fields.card_id !== 'string' || typeof fields.task_id !== 'string' || fields.card_id.length > 100 || fields.task_id.length > 80) {
                                send(400, { ok: false, code: 'outbound-input', error: '仅接受原卡片与显示的原 task，不可替换目标、原文或发送身份。' });
                                return;
                            }
                            void sa.recoverOutbound(fields.card_id, fields.task_id, fields.action === 'outbound-retry').then(result => send(200, result)).catch(() => send(503, { ok: false, code: 'outbound-unavailable', error: '恢复服务不可用，未确认再次发送；请按原 task 对账。' }));
                            return;
                        }
                        else if (fields.action === 'cast-withdraw') {
                            // #902 S4: the owner withdraws a card waiting for one of this team's sessions, or an armed release.
                            if (!requireBrowserOwner(req, send))
                                return;
                            send(200, sa.ownerCastQueue({ action: 'withdraw', session_id: typeof fields.session_id === 'string' ? fields.session_id : '', id: typeof fields.id === 'string' ? fields.id : '' }));
                        }
                        else if (fields.action === 'request') {
                            send(200, sa.request(typeof fields.text === 'string' ? fields.text : '', typeof fields.thread === 'string' ? fields.thread : undefined, fields.via === 'cli' ? 'cli' : undefined));
                        }
                        else if (fields.action === 'request-status') {
                            send(200, typeof fields.input_id === 'string' || typeof fields.ticket_id === 'string'
                                ? sa.inputStatus(typeof fields.ticket_id === 'string' ? fields.ticket_id : '', typeof fields.input_id === 'string' ? fields.input_id : '')
                                : sa.requestStatus(typeof fields.trigger_id === 'string' ? fields.trigger_id : ''));
                        }
                        else if (fields.action === 'answer') {
                            const sender = requireOwnerSender(req, send);
                            if (sender === undefined)
                                return;
                            send(200, sa.answer(typeof fields.ticket_id === 'string' ? fields.ticket_id : '', typeof fields.text === 'string' ? fields.text : '', typeof fields.option === 'string' ? fields.option : undefined, fields.files, typeof fields.questionVersion === 'string' ? fields.questionVersion : undefined, sender.proxy));
                        }
                        else if (fields.action === 'serve') {
                            // Design v5 (D4): serve another host's team — the canvas team `<zone>/canvas/<name>@<fp8>`. The fingerprint picks
                            // the linked peer whose signed card key it names and which advertises that canvas; that key is pinned, so only it
                            // may assign these sessions work. null leaves. The member host's owner consents here; the team host cannot
                            // take another host's sessions on its own (U17).
                            if (fields.team === null) {
                                send(200, sa.serveTeam(undefined, [], () => false));
                                return;
                            }
                            const team = typeof fields.team === 'string' ? fields.team.trim() : '';
                            const members = Array.isArray(fields.members) ? fields.members.filter((m) => typeof m === 'string') : [];
                            void (async () => {
                                const split = splitCanvasOwner(team);
                                if (split.owner === undefined || !/^[^/\s]+\/canvas\/[^/\s]+$/.test(split.team)) {
                                    send(200, { ok: false, error: 'team must be a canvas id with its owner: <zone>/canvas/<name>@<fp8>' });
                                    return;
                                }
                                if (split.owner === ownCanvasFingerprint) {
                                    send(200, { ok: false, error: "that canvas is this host's own: its sessions join it as members on the canvas" });
                                    return;
                                }
                                let found;
                                for (const url of new Set([...peerStore.list(), ...cardCache.keys()])) {
                                    const card = await fetchPeerCard(url).catch(() => undefined);
                                    if (card === undefined || !verifyCard(card, Date.now()).ok || typeof card.publicKey !== 'string' || canvasOwnerFingerprint(card.publicKey) !== split.owner)
                                        continue;
                                    if (!(card.canvasOrg ?? []).some(entry => entry.team === split.team && entry.team === card.team + '/canvas/' + entry.name))
                                        continue;
                                    found = { url, card };
                                    break;
                                }
                                if (found === undefined) {
                                    send(200, { ok: false, error: `no linked peer's signed card is the owner of ${team} (key fingerprint ${split.owner}) and advertises it` });
                                    return;
                                }
                                // The link judgement reads the cached card: cache the verified one first, as the canvas member proof does.
                                cardCache.set(found.url, { at: Date.now(), card: found.card });
                                if (peerAdmissionLinkState(found.url).link !== 'linked' || d.relayedOnly(found.url)) {
                                    send(200, { ok: false, error: 'the team host must be a linked peer this host reaches straight: a relay carries no work for a team\'s members' });
                                    return;
                                }
                                send(200, sa.serveTeam({ url: new URL(found.url).origin, key: found.card.publicKey, canvas: team }, members, id => joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true, sessionPresetOf));
                            })().catch(error => send(200, { ok: false, code: 'internal-error', error: String(error) }));
                        }
                        else if (fields.action === 'reevaluate') {
                            // Design superagent-reevaluate-note D1: the owner asks for a fresh judgement of a stored message.
                            send(200, sa.reevaluate(typeof fields.trigger_id === 'string' ? fields.trigger_id : ''));
                        }
                        else if (fields.action === 'admit-root') {
                            // The owner's decision, so the same browser-owner proof as the other owner-only actions, before any effect.
                            if (!requireBrowserOwner(req, send))
                                return;
                            // superagent-root-team S5: the owner lets a root team on another host send this team requests.
                            const handle = typeof fields.handle === 'string' ? fields.handle.trim() : '';
                            // Two links, both the owner's: the wire's (a requester link on the team's canvas, pinned to the root's home host)
                            // and the team's (bot list and root rule). The first comes first: a bot entry the wire refuses would admit nothing.
                            const canvas = sa.settings.canvas;
                            if (!CLI_HANDLE_RE.test(handle))
                                send(200, { ok: false, error: 'handle (the root team identity, <name>/<16 hex>) is required' });
                            else if (canvas === undefined)
                                send(200, { ok: false, error: 'the team is bound to no canvas: bind it before admitting a root' });
                            else
                                void (async () => {
                                    const link = d.linkRequester === undefined ? { ok: true } : await d.linkRequester(canvas, handle, fields.home);
                                    // #282 review round 2 (suggested): link.error is an injected runtime value, so its text carries no
                                    // static guarantee for the derivation — name the code instead of deriving it.
                                    if (!link.ok) {
                                        send(200, { ok: false, code: 'team', error: link.error });
                                        return;
                                    }
                                    sa.admitRequester(handle);
                                    send(200, { ok: sa.admittedRoots().includes(handle), admits: sa.admittedRoots(), ...(link.home !== undefined ? { home: link.home } : {}) });
                                })().catch(error => send(200, { ok: false, code: 'internal-error', error: String(error) }));
                        }
                        else if (fields.action === 'move-seat') {
                            // Named dispatch N2: the owner moves a seat (its stable id) to the session that replaced its member.
                            const moved = sa.named.moveSeat(typeof fields.from === 'string' ? fields.from : '', typeof fields.to === 'string' ? fields.to : '');
                            sa.pass();
                            send(200, moved);
                        }
                        else if (fields.action === 'priority') {
                            // #965 / #929: auditable pre-dispatch queue priority & qualified seat designation — browser owner or full owner delegate only.
                            let connection;
                            try {
                                connection = ctx.get('connection');
                            }
                            catch { /* inactive provider: browserOwnerProof fails closed */ }
                            const proof = browserOwnerProof(connection, req, { deferAudit: true });
                            if (!proof.ok) {
                                send(proof.status, proof);
                                return;
                            }
                            if (proof.delegate !== undefined) {
                                if (!proof.commit({ action: 'ticket.priority', ticket_id: typeof fields.ticket_id === 'string' ? fields.ticket_id : '', priority: fields.priority, member: fields.member })) {
                                    send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                                    return;
                                }
                            }
                            const actor = proof.delegate === undefined
                                ? 'browser-owner'
                                : proof.onBehalfOf !== undefined
                                    ? `delegate:${proof.delegate.id} (${proof.onBehalfOf.id})`
                                    : `delegate:${proof.delegate.id}`;
                            const out = sa.scheduleTicket({
                                ticketId: typeof fields.ticket_id === 'string' ? fields.ticket_id : '',
                                ...(Object.hasOwn(fields, 'priority') ? { priority: fields.priority } : {}),
                                ...(Object.hasOwn(fields, 'member') ? { member: fields.member } : {}),
                                reason: fields.reason,
                                actor,
                                ...(Object.hasOwn(fields, 'approval') ? { approval: fields.approval } : {}),
                            });
                            if (out.ok === true && out.changed === true)
                                sa.pass();
                            send(200, out);
                        }
                        else if (fields.action === 'release-slot') {
                            // #965 T08 Rule A: verifiable delivery slot release — browser owner or full owner delegate only.
                            let connection;
                            try {
                                connection = ctx.get('connection');
                            }
                            catch { /* inactive provider: browserOwnerProof fails closed */ }
                            const proof = browserOwnerProof(connection, req, { deferAudit: true });
                            if (!proof.ok) {
                                send(proof.status, proof);
                                return;
                            }
                            if (proof.delegate !== undefined) {
                                if (!proof.commit({ action: 'ticket.release-slot', ticket_id: typeof fields.ticket_id === 'string' ? fields.ticket_id : '', operation_id: fields.operation_id })) {
                                    send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                                    return;
                                }
                            }
                            const actor = proof.delegate === undefined
                                ? 'browser-owner'
                                : proof.onBehalfOf !== undefined
                                    ? `delegate:${proof.delegate.id} (${proof.onBehalfOf.id})`
                                    : `delegate:${proof.delegate.id}`;
                            const out = sa.releaseDeliveredSlot({
                                operationId: fields.operation_id,
                                ticketId: fields.ticket_id,
                                assignmentId: fields.assignment_id,
                                run: fields.run,
                                reason: fields.reason,
                                actor,
                                ...(Object.hasOwn(fields, 'approval') ? { approval: fields.approval } : {}),
                                evidence: fields.evidence,
                            });
                            if (out.ok === true && out.released === true)
                                sa.pass();
                            send(200, out);
                        }
                        else if (fields.action === 'supersede') {
                            // #965 T08 Rule B: owner-authorized atomic supersede — browser owner or full owner delegate only.
                            let connection;
                            try {
                                connection = ctx.get('connection');
                            }
                            catch { /* inactive provider: browserOwnerProof fails closed */ }
                            const proof = browserOwnerProof(connection, req, { deferAudit: true });
                            if (!proof.ok) {
                                send(proof.status, proof);
                                return;
                            }
                            if (proof.delegate !== undefined) {
                                if (!proof.commit({ action: 'ticket.supersede', old_ticket_id: typeof fields.old_ticket_id === 'string' ? fields.old_ticket_id : '', new_ticket_id: typeof fields.new_ticket_id === 'string' ? fields.new_ticket_id : '', operation_id: fields.operation_id })) {
                                    send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                                    return;
                                }
                            }
                            const actor = proof.delegate === undefined
                                ? 'browser-owner'
                                : proof.onBehalfOf !== undefined
                                    ? `delegate:${proof.delegate.id} (${proof.onBehalfOf.id})`
                                    : `delegate:${proof.delegate.id}`;
                            const out = sa.supersedeTicket({
                                operationId: fields.operation_id,
                                oldTicketId: fields.old_ticket_id,
                                oldRun: fields.old_run,
                                newTicketId: fields.new_ticket_id,
                                sharedRef: fields.shared_ref,
                                reason: fields.reason,
                                actor,
                                ...(Object.hasOwn(fields, 'approval') ? { approval: fields.approval } : {}),
                                ...(Object.hasOwn(fields, 'member') ? { member: fields.member } : {}),
                                ...(Object.hasOwn(fields, 'priority') ? { priority: fields.priority } : {}),
                            });
                            if (out.ok === true && out.reconciled === true)
                                sa.pass();
                            send(200, out);
                        }
                        else if (fields.action === 'unbind-blocked') {
                            // #1265: take a person/blocked ticket off its seat — browser owner or full owner delegate only.
                            let connection;
                            try {
                                connection = ctx.get('connection');
                            }
                            catch { /* inactive provider: browserOwnerProof fails closed */ }
                            const proof = browserOwnerProof(connection, req, { deferAudit: true });
                            if (!proof.ok) {
                                send(proof.status, proof);
                                return;
                            }
                            if (proof.delegate !== undefined) {
                                if (!proof.commit({ action: 'ticket.unbind-blocked', ticket_id: typeof fields.ticket_id === 'string' ? fields.ticket_id : '' })) {
                                    send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                                    return;
                                }
                            }
                            const actor = proof.delegate === undefined
                                ? 'browser-owner'
                                : proof.onBehalfOf !== undefined
                                    ? `delegate:${proof.delegate.id} (${proof.onBehalfOf.id})`
                                    : `delegate:${proof.delegate.id}`;
                            const out = sa.unbindBlocked({ ticketId: fields.ticket_id, reason: fields.reason, actor, ...(Object.hasOwn(fields, 'approval') ? { approval: fields.approval } : {}) });
                            if (out.ok === true && out.unbound === true)
                                sa.pass();
                            send(200, out);
                        }
                        else if (fields.action === 'end-stale-assignment') {
                            // #1438: end a dormant/stale running assignment without waking its member session — browser owner or full owner delegate only.
                            let connection;
                            try {
                                connection = ctx.get('connection');
                            }
                            catch { /* inactive provider: browserOwnerProof fails closed */ }
                            const proof = browserOwnerProof(connection, req, { deferAudit: true });
                            if (!proof.ok) {
                                send(proof.status, proof);
                                return;
                            }
                            if (proof.delegate !== undefined) {
                                if (!proof.commit({ action: 'ticket.end-stale-assignment', ticket_id: typeof fields.ticket_id === 'string' ? fields.ticket_id : '', operation_id: fields.operation_id })) {
                                    send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                                    return;
                                }
                            }
                            const actor = proof.delegate === undefined
                                ? 'browser-owner'
                                : proof.onBehalfOf !== undefined
                                    ? `delegate:${proof.delegate.id} (${proof.onBehalfOf.id})`
                                    : `delegate:${proof.delegate.id}`;
                            const out = sa.endStaleAssignment({
                                operationId: fields.operation_id,
                                ticketId: fields.ticket_id,
                                run: fields.run,
                                reason: fields.reason,
                                ...(Object.hasOwn(fields, 'ended_reason') ? { endedReason: fields.ended_reason } : {}),
                                actor,
                                ...(Object.hasOwn(fields, 'approval') ? { approval: fields.approval } : {}),
                                ...(fields.force === true ? { force: true } : {}),
                            });
                            if (out.ok === true && out.reconciled === true && out.member_loaded === true)
                                sa.pass();
                            send(200, out);
                        }
                        else if (fields.action === 'stop' || fields.action === 'retry') {
                            let ticketId = typeof fields.ticket_id === 'string' ? fields.ticket_id : '';
                            if (fields.action === 'stop' && (typeof fields.reason !== 'string' || fields.reason.trim() === '')) {
                                send(200, { ok: false, code: 'reason', error: 'Send a nonblank reason for the stop.' });
                                return;
                            }
                            if (fields.action === 'stop') {
                                if (typeof fields.teamId !== 'string') {
                                    send(200, { ok: false, code: 'team-required', error: 'Send teamId to select the team (empty string selects the primary team).' });
                                    return;
                                }
                                if (sa.store.tickets.get(ticketId) === undefined && ticketId.length >= 8) {
                                    const matches = sa.store.tickets.list().filter(ticket => ticket.id.startsWith(ticketId));
                                    if (matches.length > 1) {
                                        send(200, { ok: false, code: 'ambiguous-ticket', error: 'Ticket prefix matches multiple tickets in this team. Send the full ticket ID.' });
                                        return;
                                    }
                                    if (matches.length === 1)
                                        ticketId = matches[0].id;
                                }
                            }
                            // #1330: with no teamId the primary team was picked above, so another team's ticket read as "Unknown ticket".
                            if (typeof fields.teamId !== 'string' && sa.store.tickets.get(ticketId) === undefined) {
                                const holder = superagentTeams.all().find(team => team.store.tickets.get(ticketId) !== undefined);
                                if (holder !== undefined) {
                                    const teamId = superagentTeams.idOf(holder);
                                    send(200, { ok: false, code: 'team-required', teamId, error: `ticket ${ticketId} is not on the primary team: send teamId "${teamId}"` });
                                    return;
                                }
                            }
                            const ticket = fields.action === 'stop'
                                ? sa.stopTicket(ticketId, fields.reason)
                                : sa.retryTicket(ticketId);
                            sa.pass();
                            send(200, { ok: true, ticket });
                        }
                        else
                            send(200, { ok: false, error: 'action must be settings, request, answer, serve, move-seat, admit-root, priority, release-slot, supersede, unbind-blocked, end-stale-assignment, stop, retry, cast-withdraw, outbound-reconcile, outbound-retry or reevaluate' });
                    }
                    catch (error) {
                        send(200, { ok: false, code: 'internal-error', error: error instanceof Error ? error.message : String(error) });
                    }
                }, 64_000);
            }),
        }), 'a2a: superagent control route');
        // PR-C2: the two host-to-host faces. Each takes a signed, body-bound OriginClaim and judges the signer's card key against
        // the key the owner pinned: the team host's key on a member host, the member host's key on the team host.
        const signedFace = (path, judge, label, acceptCli = false) => {
            ctx.effect(() => registerFace(webServer, {
                kind: 'exact',
                path,
                handler: (req, res) => {
                    // #282 S1: the host-to-host faces take the same refusal shape — a refusal gets its code and next step, and
                    // Content-Length is computed from what is actually sent.
                    const send = (value) => { const payload = JSON.stringify(superagentRefusal(200, value)); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                    if (req.method !== 'POST') {
                        send({ ok: false, code: 'peer-method', error: 'POST required' });
                        return;
                    }
                    const chunks = [];
                    let size = 0;
                    req.on('data', (chunk) => { size += chunk.length; if (size <= 64 * 1024)
                        chunks.push(chunk); });
                    req.on('end', () => {
                        void (async () => {
                            if (size > 64 * 1024) {
                                send({ ok: false, code: 'peer-too-large', error: 'payload too large' });
                                return;
                            }
                            const rawBody = Buffer.concat(chunks);
                            let body;
                            try {
                                body = JSON.parse(rawBody.toString('utf8'));
                            }
                            catch {
                                send({ ok: false, code: 'peer-body', error: 'not JSON' });
                                return;
                            }
                            // Pi platform P4: the team face also takes a CLI claim (a Pi seat deposited here); the member face does not.
                            const claim = await verifyOriginClaim(req, { rawBody, ...(acceptCli ? { cli: true } : {}) });
                            if (!claim.ok || !claim.bound || claim.bodyBound !== true || typeof claim.card.publicKey !== 'string') {
                                recordActivity('in', path, String(req.headers['x-a2a-caller'] ?? 'unknown'), false);
                                superagentHost.noteRefusal('superagent-untrusted-origin', { caller: String(req.headers['x-a2a-caller'] ?? 'unknown'), target: path });
                                const reason = claim.ok ? undefined : claim.reason;
                                send({ ok: false, code: 'untrusted-origin', error: `a signed, body-bound OriginClaim is required (${claim.ok ? 'unbound' : claim.reason})`, next: superagentFaceRefusalNext('untrusted-origin', reason) });
                                return;
                            }
                            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
                                send({ ok: false, code: 'arguments' });
                                return;
                            }
                            const out = await judge(body, { caller: claim.caller, key: claim.card.publicKey, cli: claim.cli === true });
                            recordActivity('in', path, claim.caller, out.ok === true);
                            // A signer that is not the pinned key (an impostor sharing a handle) is refused by identity; a malformed body is not counted.
                            if (out.ok !== true && ['not-signer', 'not-team', 'not-member'].includes(String(out.code)))
                                superagentHost.noteRefusal(`superagent-${String(out.code)}`, { caller: claim.caller, target: path });
                            send(out);
                        })().catch(error => send({ ok: false, code: 'internal-error', error: String(error) }));
                    });
                },
            }), label);
        };
        // Design M6: each team answers only for its own members and pinned keys, so the first that does not refuse is the one.
        const firstTeam = async (ask) => {
            let refused = { ok: false, code: 'not-team', error: 'no team here' };
            for (const team of superagentTeams.all()) {
                refused = await ask(team);
                if (!['not-team', 'not-member'].includes(String(refused.code)))
                    return refused;
            }
            return refused;
        };
        signedFace('/a2a/superagent-member', async (body, claim) => {
            if (typeof body.op !== 'string' || !body.op.startsWith('peer-channel-'))
                return firstTeam(team => team.assignedWork(body.op, body.member, claim.key, body.text, body.run, body.ticket));
            const result = await firstTeam(team => team.peerMemberDelivery(body.op, body.member, claim.key, body.team, body.message));
            if (body.op !== 'peer-channel-status' || result.ok !== true)
                return result;
            const query = readPeerStatusQuery(body.message);
            if (query === undefined || typeof body.team !== 'string' || typeof body.member !== 'string' || typeof result.status !== 'string' || d.signPeerStatus === undefined)
                return { ok: false, code: 'unavailable' };
            return { ...result, proof: d.signPeerStatus(body.team, body.member, query, result.status) };
        }, 'a2a: superagent member face');
        signedFace('/a2a/superagent-team', async (body, claim) => {
            if (typeof body.member !== 'string' || !claimCovers(body.member, claim.caller))
                return { ok: false, code: 'not-signer', error: 'the signer does not speak for that member' };
            const { member } = body;
            if (!claim.cli && typeof body.op === 'string' && body.op.startsWith('peer-channel-')) {
                for (const team of superagentTeams.all()) {
                    const result = await team.peerRemoteOperation(body.op, member, claim.key, body.report);
                    if (result.code !== 'not-member')
                        return result;
                }
                return { ok: false, code: 'not-member' };
            }
            return firstTeam(team => team.remoteEvent(body.op, member, claim.key, body.report, claim.cli));
        }, 'a2a: superagent team face', true);
    }
    /** Design M8: the teams linked instances advertise on their cards; only a team whose A2A Source is on is advertised. */
    function linkedTeams() {
        return [...cardCache.entries()].flatMap(([url, hit]) => {
            const card = hit.card;
            if (card === undefined || typeof card.publicKey !== 'string' || !verifyCard(card, Date.now()).ok || peerAdmissionLinkState(url).link !== 'linked')
                return [];
            const owner = canvasOwnerFingerprint(card.publicKey);
            return (card.canvasOrg ?? []).filter(entry => entry.superagentTeam === true && entry.team === `${card.team}/canvas/${entry.name}`)
                .map(entry => ({ id: `remote:${entry.team}@${owner}`, primary: false, remote: true, canvas: entry.name, address: `${entry.team}@${owner}`, open: true, host: card.name ?? new URL(url).host }));
        });
    }
    {
        // Delivery ledger: the control gate reads; only a live request-bound owner capability scores.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact', path: '/__dsh_a2a/superagent/deliverables',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method === 'GET') {
                    if ((req.headers[OWNER_DELEGATE_HEADER] !== undefined || needsTeamDelegateProof(req)) && !requireBrowserOwner(req, send))
                        return;
                    const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('teamId') ?? '';
                    const team = superagentTeams.get(id);
                    if (!team) {
                        send(404, { ok: false, code: 'team', error: 'no such team' });
                        return;
                    }
                    send(team.deliverables.ready ? 200 : 503, { ok: team.deliverables.ready, deliverables: team.deliverableRows(), conflicts: team.deliverables.conflicts() });
                    return;
                }
                if (req.method !== 'POST') {
                    send(405, { ok: false, code: 'method' });
                    return;
                }
                readJsonBody(req, res, body => {
                    if (!body || typeof body !== 'object' || Array.isArray(body)) {
                        send(400, { ok: false, code: 'body' });
                        return;
                    }
                    const f = body;
                    if ((f.teamId !== undefined && typeof f.teamId !== 'string') || typeof f.id !== 'string' || f.id.length > 500
                        || (f.feedback !== undefined && (typeof f.feedback !== 'string' || f.feedback.length > 2000))) {
                        send(400, { ok: false, code: 'score' });
                        return;
                    }
                    const isSkip = f.disposition !== undefined;
                    if (isSkip) {
                        if (f.disposition !== 'skip' || f.score !== undefined) {
                            send(400, { ok: false, code: 'score' });
                            return;
                        }
                        if (typeof f.reason !== 'string' || f.reason.trim() === '' || f.reason.length > 2000) {
                            send(400, { ok: false, code: 'reason', error: 'skip disposition requires a nonblank reason at most 2000 characters' });
                            return;
                        }
                    }
                    else if (!Number.isInteger(f.score) || f.score < 1 || f.score > 5
                        || (f.reason !== undefined && (typeof f.reason !== 'string' || f.reason.length > 2000))) {
                        send(400, { ok: false, code: 'score' });
                        return;
                    }
                    const teamId = typeof f.teamId === 'string' ? f.teamId : '';
                    let connection;
                    try {
                        connection = ctx.get('connection');
                    }
                    catch { /* refuse unavailable authentication */ }
                    const proof = isSkip
                        ? deliverableScoreProof(connection, req, { team: teamId || 'primary', id: f.id, disposition: 'skip', reason: f.reason.trim(), feedback: f.feedback ?? '' })
                        : deliverableScoreProof(connection, req, { team: teamId || 'primary', id: f.id, score: f.score, reason: f.reason ?? '', feedback: f.feedback ?? '' });
                    if (!proof.ok) {
                        send(proof.status, proof);
                        return;
                    }
                    const team = superagentTeams.get(teamId);
                    if (!team) {
                        send(404, { ok: false, code: 'team', error: 'no such team' });
                        return;
                    }
                    send(200, isSkip
                        ? team.skipDeliverable(proof.capability, f.id, f.reason.trim(), f.feedback)
                        : team.scoreDeliverable(proof.capability, f.id, f.score, f.reason, f.feedback));
                });
            }),
        }), 'a2a: delivery ledger face');
        // Decision cards: what waits for the owner, and their decision (C3, C5).
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/decisions',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                // Each card names its team's canvas address: the right bar stages the owner's files to it (C8).
                if (req.method === 'GET') {
                    if (needsTeamDelegateProof(req) && !requireBrowserOwner(req, send))
                        return;
                    let connection;
                    try {
                        connection = ctx.get('connection');
                    }
                    catch { /* No browser Owner service. */ }
                    const owner = browserOwnerProof(connection, req, { delegate: false, probe: true }).ok;
                    send(200, { ...(owner ? { observerDecisions: superagentTeams.observerDecisionBoard() } : {}), decisions: superagentTeams.decisionCards().map(card => ({ ...card, ...inputFlags(card), ...optionIdFlags(card), ...(typeof card.team === 'string' && card.team !== '' ? { address: `${config.team}/canvas/${card.team}` } : {}) })), health: superagentTeams.health() });
                    return;
                }
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    const requestedTeamId = typeof fields.teamId === 'string' ? fields.teamId : '';
                    const id = typeof fields.id === 'string' ? fields.id : '';
                    const questionVersion = typeof fields.questionVersion === 'string' && fields.questionVersion.trim() !== '' ? fields.questionVersion.trim() : undefined;
                    const team = superagentTeams.get(requestedTeamId === '' ? undefined : requestedTeamId);
                    // A member's shell on this machine passes the control route; deciding is the owner's alone (C5).
                    if (fields.how === 'observer-correct' || fields.how === 'credential-control') {
                        if (!requireBrowserOwner(req, send, false))
                            return;
                        if (team === undefined) {
                            send(404, { ok: false, error: 'no such team on this instance' });
                            return;
                        }
                        send(200, team.ownerObserverDecision(id, fields.how, fields.generation, fields.option, fields.note));
                        return;
                    }
                    // #929 / #951 S1b: scoped ticket answer via `decision.decide` (bound strictly to the requested team).
                    if (fields.how === 'answer') {
                        const sender = requireOwnerSender(req, send);
                        if (sender === undefined)
                            return;
                        if (team === undefined) {
                            send(404, { ok: false, error: 'no such team on this instance' });
                            return;
                        }
                        const ticketId = typeof fields.ticketId === 'string' ? fields.ticketId : typeof fields.ticket_id === 'string' ? fields.ticket_id : '';
                        send(200, team.answer(ticketId, typeof fields.text === 'string' ? fields.text : '', typeof fields.option === 'string' ? fields.option : undefined, fields.files, questionVersion, sender.proxy));
                        return;
                    }
                    // #934 (comment 7179965170): check whether a waiting card belongs to another team on this instance,
                    // but enforce owner/delegate auth (and peer-channel browser-only proof) before disclosing teamId.
                    const matchingCards = id !== '' ? superagentTeams.decisionCards().filter(card => card.id === id) : [];
                    const waitingOnOtherTeam = matchingCards.some(card => (typeof card.teamId === 'string' ? card.teamId : '') === requestedTeamId)
                        ? undefined
                        : matchingCards[0];
                    const otherTeamId = waitingOnOtherTeam !== undefined ? (typeof waitingOnOtherTeam.teamId === 'string' ? waitingOnOtherTeam.teamId : '') : undefined;
                    const peerCard = (team?.isPeerChannelCard(id) ?? false) || waitingOnOtherTeam?.source === 'peer-channel'
                        || (otherTeamId !== undefined && (superagentTeams.get(otherTeamId === '' ? undefined : otherTeamId)?.isPeerChannelCard(id) ?? false));
                    // #903 P0 card: a blueprint card is the browser owner's alone, like a peer-channel one: no owner delegate, whatever its scope.
                    const blueprintCard = (team?.isBlueprintCard(id) ?? false) || waitingOnOtherTeam?.source === 'blueprint'
                        || (otherTeamId !== undefined && (superagentTeams.get(otherTeamId === '' ? undefined : otherTeamId)?.isBlueprintCard(id) ?? false));
                    // A credential summary card is the browser owner's alone too.
                    const summaryCard = (team?.isCredentialFullCard(id) ?? false) || (waitingOnOtherTeam !== undefined && isCredentialSummary(waitingOnOtherTeam))
                        || (otherTeamId !== undefined && (superagentTeams.get(otherTeamId === '' ? undefined : otherTeamId)?.isCredentialFullCard(id) ?? false));
                    const browserOnly = blueprintCard || summaryCard;
                    // #1248: where a delegate may decide at all, the decision records which one did.
                    const sender = !peerCard && !browserOnly ? requireOwnerSender(req, send) : requireBrowserOwner(req, send, false) ? {} : undefined;
                    if (sender === undefined)
                        return;
                    if (waitingOnOtherTeam !== undefined && otherTeamId !== undefined) {
                        const error = otherTeamId === '' ? '这张卡属于主团队（teamId 为空），请不要传错 teamId' : `这张卡属于团队 ${otherTeamId}，请带 teamId`;
                        send(200, { ok: false, code: 'team', teamId: otherTeamId, error });
                        return;
                    }
                    if (team === undefined) {
                        send(404, { ok: false, error: 'no such team on this instance' });
                        return;
                    }
                    // #1265: a choice that unbinds a ticket is the control action itself, so it takes the same authority and audit line.
                    const unbindTicket = team.unbindTarget(id, fields.how, fields.option);
                    if (unbindTicket !== undefined) {
                        let connection;
                        try {
                            connection = ctx.get('connection');
                        }
                        catch { /* inactive provider: browserOwnerProof fails closed */ }
                        const proof = browserOwnerProof(connection, req, { deferAudit: true });
                        if (!proof.ok) {
                            send(proof.status, proof);
                            return;
                        }
                        // #1213: the proof let this scoped delegate through for the route, so this refusal is kept here.
                        if (proof.scope !== undefined) {
                            keepControlRefusal(req, 403, scopeRefusal.code);
                            send(scopeRefusal.status, scopeRefusal);
                            return;
                        }
                        if (proof.delegate !== undefined && !proof.commit({ action: 'ticket.unbind-blocked', ticket_id: unbindTicket, card_id: id })) {
                            send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                            return;
                        }
                    }
                    // #1330: a health card's stop is the ticket-stop control action itself, so first choice and retry both take
                    // that action's authority: a scoped delegate admitted for decision.decide alone may not end the ticket.
                    const stopTarget = team.orphanStopTargetOf(id, fields.how, fields.option);
                    if (stopTarget !== undefined) {
                        let connection;
                        try {
                            connection = ctx.get('connection');
                        }
                        catch { /* inactive provider: browserOwnerProof fails closed */ }
                        const proof = browserOwnerProof(connection, req, { deferAudit: true });
                        if (!proof.ok) {
                            send(proof.status, proof);
                            return;
                        }
                        if (proof.scope !== undefined) {
                            keepControlRefusal(req, 403, scopeRefusal.code);
                            send(scopeRefusal.status, scopeRefusal);
                            return;
                        }
                        if (proof.delegate !== undefined && !proof.commit({ action: 'ticket.stop', ticket_id: stopTarget, card_id: id })) {
                            send(503, { ok: false, code: 'owner-delegate', error: '属主代理的审计记录写不进去，未执行操作。' });
                            return;
                        }
                    }
                    if (fields.how === 'withdraw') {
                        send(200, team.decide(id, 'withdraw', undefined, fields.reason ?? fields.note, undefined, false, questionVersion, sender.proxy));
                        return;
                    }
                    if (peerCard) {
                        void team.checkPeerDecision(id, fields.option).then(current => {
                            send(200, current ? team.decide(id, fields.how, fields.option, fields.note, fields.files, true, questionVersion) : { ok: false, code: 'not-granted' });
                        }).catch(() => send(503, { ok: false, code: 'unavailable' }));
                        return;
                    }
                    send(200, team.decide(id, fields.how, fields.option, fields.note, fields.files, browserOnly, questionVersion, sender.proxy));
                });
            }),
        }), 'a2a: superagent decisions face');
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact', path: '/__dsh_a2a/superagent/peer-channels',
            handler: controlRoute((req, res) => {
                const send = (status, value) => {
                    value = superagentRefusal(status, value);
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(value));
                };
                if (!requireBrowserOwner(req, send, false))
                    return;
                if (req.method !== 'POST') {
                    send(405, { ok: false, code: 'method' });
                    return;
                }
                readJsonBody(req, res, body => {
                    const fields = body;
                    const team = superagentTeams.get(fields?.teamId);
                    send(200, team?.peerChannelAdmin(undefined, fields?.op, fields?.id, fields?.reason) ?? { ok: false, code: 'not-team' });
                });
            }),
        }), 'a2a: owner peer channel administration');
        // C8: a file on a card, for the owner. Only files a card names, only while the file channel still holds them (24 h).
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/decisions/file',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                const fail = (status, error) => { send(status, { ok: false, error }); };
                const query = new URL(req.url ?? '/', 'http://local').searchParams;
                if (req.method === 'POST') {
                    // #929 / #951 S1b: stage an attachment bound strictly to one waiting card + team + question generation under an
                    // un-routable pending audience; grants become visible to the team's canvas only when the decision/answer commits.
                    const teamId = query.get('teamId') ?? '';
                    const cardId = (query.get('id') ?? '').trim();
                    const ticketId = query.get('ticketId') ?? undefined;
                    const requestedVersion = query.get('questionVersion') ?? undefined;
                    const name = query.get('name') ?? 'file';
                    const team = superagentTeams.get(teamId === '' ? undefined : teamId);
                    const peerCard = (team?.isPeerChannelCard(cardId) ?? false);
                    if (!requireBrowserOwner(req, send, !peerCard)) {
                        req.resume();
                        return;
                    }
                    if (team === undefined) {
                        send(404, { ok: false, code: 'team', error: 'no such team on this instance' });
                        req.resume();
                        return;
                    }
                    if (cardId === '') {
                        send(400, { ok: false, code: 'card', error: 'id (waiting decision card id) is required' });
                        req.resume();
                        return;
                    }
                    if (peerCard) {
                        send(400, { ok: false, code: 'choice', error: 'peer-channel cards do not accept file attachments' });
                        req.resume();
                        return;
                    }
                    const card = team.decisionCards().find(c => c.id === cardId);
                    if (card === undefined) {
                        send(409, { ok: false, code: 'stale', error: 'no waiting decision card with that id on this team' });
                        req.resume();
                        return;
                    }
                    if (ticketId !== undefined && ticketId !== '' && card.ticketId !== ticketId) {
                        send(409, { ok: false, code: 'ticket-mismatch', error: 'decision card does not belong to that ticket on this team' });
                        req.resume();
                        return;
                    }
                    const liveVersion = team.questionVersionOfCard(card);
                    if (card.ticketId !== undefined && (liveVersion === undefined || liveVersion === '')) {
                        send(409, { ok: false, code: 'stale', error: 'ticket card has no live question generation; re-read before staging' });
                        req.resume();
                        return;
                    }
                    if (requestedVersion !== undefined && requestedVersion !== '' && requestedVersion !== liveVersion) {
                        send(409, { ok: false, code: 'stale', error: 'question generation changed; re-read the card before staging' });
                        req.resume();
                        return;
                    }
                    if ((team.settings.canvas ?? '') === '') {
                        send(400, { ok: false, code: 'team', error: 'team has no canvas configured for decision attachments' });
                        req.resume();
                        return;
                    }
                    const declared = Number(req.headers['content-length'] ?? NaN);
                    if (Number.isFinite(declared) && declared > BLOB_FILE_MAX) {
                        send(413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes` });
                        req.resume();
                        return;
                    }
                    const chunks = [];
                    let size = 0;
                    let over = false;
                    req.on('data', (chunk) => {
                        size += chunk.byteLength;
                        if (size > BLOB_FILE_MAX) {
                            over = true;
                            return;
                        }
                        if (!over)
                            chunks.push(chunk);
                    });
                    req.on('end', () => attended(res, ctx, () => {
                        if (over) {
                            send(413, { ok: false, code: 'too-large', error: `the file channel takes at most ${String(BLOB_FILE_MAX)} bytes` });
                            return;
                        }
                        // Re-verify target card, ticket, canvas, and question generation right before persisting to disk so a card
                        // that changed or closed during upload leaves zero staged blobs/grants.
                        const freshCard = team.decisionCards().find(c => c.id === cardId);
                        if (freshCard === undefined) {
                            send(409, { ok: false, code: 'stale', error: 'decision card is no longer waiting; upload discarded' });
                            return;
                        }
                        if (ticketId !== undefined && ticketId !== '' && freshCard.ticketId !== ticketId) {
                            send(409, { ok: false, code: 'ticket-mismatch', error: 'decision card no longer matches that ticket; upload discarded' });
                            return;
                        }
                        const freshVersion = team.questionVersionOfCard(freshCard);
                        if (freshVersion !== liveVersion || (freshCard.ticketId !== undefined && (freshVersion === undefined || freshVersion === '')) || (requestedVersion !== undefined && requestedVersion !== '' && requestedVersion !== freshVersion)) {
                            send(409, { ok: false, code: 'stale', error: 'question generation changed during upload; upload discarded' });
                            return;
                        }
                        if ((team.settings.canvas ?? '') === '') {
                            send(400, { ok: false, code: 'team', error: 'team has no canvas configured for decision attachments' });
                            return;
                        }
                        const pendingTo = decisionPendingAudience(teamId, freshCard.id, freshVersion);
                        const staged = blobStore.stage(Buffer.concat(chunks), { name, to: pendingTo, by: DECISION_PENDING_BY });
                        const from = d.ownOrigin?.() ?? '';
                        send(staged.ok ? 200 : staged.code === 'too-large' ? 413 : staged.code === 'full' ? 507 : 400, {
                            ...staged,
                            ...(staged.ok && from !== '' ? { ref: formatFileRef({ sha256: staged.sha256, size: staged.size, name: staged.name, from }) } : {}),
                            ...(staged.ok ? { cardId: freshCard.id, teamId, ...(freshVersion !== undefined ? { questionVersion: freshVersion } : {}) } : {}),
                        });
                    }));
                    return;
                }
                if (req.method !== 'GET') {
                    fail(405, 'GET or POST only');
                    return;
                }
                const team = superagentTeams.get(query.get('teamId') ?? undefined);
                const sha256 = query.get('sha256') ?? '';
                if (team === undefined || !/^[0-9a-f]{64}$/.test(sha256)) {
                    fail(404, 'no such file on a card');
                    return;
                }
                if (!requireBrowserOwner(req, send))
                    return;
                const file = team.decisionFile(query.get('card') ?? '', sha256);
                if (file === undefined) {
                    fail(404, 'no such file on a card');
                    return;
                }
                const grant = blobStore.list().find(g => g.sha256 === sha256);
                const bytes = grant === undefined ? undefined : blobStore.read(grant);
                if (bytes === undefined) {
                    fail(410, '文件已过期：文件通道只保留 24 小时。');
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.byteLength, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
                res.end(bytes);
            }),
        }), 'a2a: superagent decision file face');
    }
    {
        // The models a team's roles may run (owner 2026-11-10): DSH's own catalog, proxied; the page falls back to free text.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/models',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                // In-process modelCatalog (review of #566): the HTTP face answers 401 without a browser cookie.
                const { catalog: listed } = hostModels(name => ctx.get(name));
                if (listed === undefined) {
                    send(200, { ok: false, code: 'no-service' });
                    return;
                }
                return listed().then(catalog => { send(200, catalog); }, (error) => { send(200, { ok: false, code: 'catalog', error: String(error) }); });
            }),
        }), 'a2a: superagent models face');
        // Design M3/M5: the instance's teams, and adding one.
        // Staffing changes (S1a): the owner's own route to the host's executor. Reading is the control route; a change or an
        // agreement needs the owner's GUI login (a team session has a shell here, and loopback proves nothing; design D10).
        if (d.staffing !== undefined) {
            const staffing = d.staffing;
            ctx.effect(() => registerFace(webServer, {
                kind: 'exact',
                path: '/__dsh_a2a/superagent/staffing',
                handler: controlRoute((req, res) => {
                    const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                    if (req.method === 'GET') {
                        send(200, { entries: staffing.list() });
                        return;
                    }
                    readJsonBody(req, res, (body) => {
                        const fields = body;
                        if (!requireBrowserOwner(req, send))
                            return;
                        void (async () => {
                            if (fields.action === 'submit') {
                                const change = (fields.change ?? {});
                                // This route speaks only for the owner: the market's entry (S1b) comes with its own signature.
                                if (change.source !== undefined && change.source !== 'owner-local') {
                                    send(200, { ok: false, code: 'not-allowed', error: 'this route submits owner-local changes only' });
                                    return;
                                }
                                const out = await staffing.submit({ id: String(change.id ?? ''), source: 'owner-local', by: { person: 'owner' }, ...(typeof change.summary === 'string' ? { summary: change.summary } : {}), ops: Array.isArray(change.ops) ? change.ops : [] });
                                if (out.ok && fields.agree === true && out.entry.state === 'awaiting') {
                                    send(200, await staffing.agree(out.entry.id, 'owner-route'));
                                    return;
                                }
                                send(200, out);
                            }
                            else if (fields.action === 'agree')
                                send(200, await staffing.agree(typeof fields.id === 'string' ? fields.id : '', 'owner-route'));
                            else
                                send(200, { ok: false, error: 'action must be submit or agree' });
                        })().catch((error) => { send(500, { ok: false, error: String(error) }); });
                    });
                }),
            }), 'a2a: superagent staffing face');
        }
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/members',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method !== 'GET') {
                    send(405, { ok: false, error: 'method not allowed' });
                    return;
                }
                if (needsTeamDelegateProof(req) && !requireBrowserOwner(req, send))
                    return;
                const params = new URL(req.url ?? '/', 'http://x').searchParams;
                const asked = superagentTeams.get(params.get('teamId') ?? undefined);
                if (asked === undefined) {
                    send(404, { ok: false, error: 'no such team on this instance' });
                    return;
                }
                send(200, asked.membersView());
            }),
        }), 'a2a: superagent members face');
        // #931 5f: the assistant scope for the owner's settings page. The owner's own browser only: a control key or a delegate is
        // refused, and the page leaves the setting out for it. Asking is not an attempt to write, so a refusal here is not kept.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/assistant-scope',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method !== 'GET') {
                    send(405, { ok: false, error: 'method not allowed' });
                    return;
                }
                let connection;
                try {
                    connection = ctx.get('connection');
                }
                catch { /* inactive provider: the proof below refuses */ }
                const proof = browserOwnerProof(connection, req, { delegate: false, probe: true });
                if (!proof.ok) {
                    send(proof.status, proof);
                    return;
                }
                const asked = superagentTeams.get(new URL(req.url ?? '/', 'http://x').searchParams.get('teamId') ?? undefined);
                if (asked === undefined) {
                    send(404, { ok: false, error: 'no such team on this instance' });
                    return;
                }
                send(200, asked.assistantScopeView());
            }),
        }), 'a2a: superagent assistant scope face');
        // #931 R2c: this team's `a2a_user` calls (when, seat, command, what it named, a digest of the arguments), newest first. Only this team's rows.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/assistant-calls',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method !== 'GET') {
                    send(405, { ok: false, error: 'method not allowed' });
                    return;
                }
                if (needsTeamDelegateProof(req) && !requireBrowserOwner(req, send))
                    return;
                const params = new URL(req.url ?? '/', 'http://x').searchParams;
                const asked = superagentTeams.get(params.get('teamId') ?? undefined);
                if (asked === undefined) {
                    send(404, { ok: false, error: 'no such team on this instance' });
                    return;
                }
                const rawLimit = params.get('limit');
                let limit;
                if (rawLimit !== null) {
                    const parsed = /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
                    if (!Number.isInteger(parsed) || parsed < 1 || parsed > OWNER_DELEGATE_AUDIT_LIMIT_MAX) {
                        send(400, { ok: false, code: 'limit', error: `limit must be an integer 1..${String(OWNER_DELEGATE_AUDIT_LIMIT_MAX)}` });
                        return;
                    }
                    limit = parsed;
                }
                send(200, asked.assistantCalls(limit));
            }),
        }), 'a2a: superagent assistant calls face');
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/superagent/teams',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method === 'GET') {
                    if (needsTeamDelegateProof(req) && !requireBrowserOwner(req, send))
                        return;
                    // ?session=<id>: also the requests that session's team tab sent to other instances, with their receipts.
                    const asked = new URL(req.url ?? '/', 'http://localhost').searchParams.get('session') ?? '';
                    send(200, { teams: [...superagentTeams.rows().map(row => ({ ...row, waiting: superagentTeams.get(row.id)?.personWaitingCount() ?? 0, ...(row.canvas !== undefined ? { address: `${config.team}/canvas/${row.canvas}`, ...(d.canvasLabel?.(row.canvas) !== undefined ? { label: d.canvasLabel(row.canvas) } : {}) } : {}) })), ...linkedTeams()],
                        ...(asked !== '' && sidebarSends !== undefined ? { sent: sidebarSends.of(asked) } : {}) });
                    return;
                }
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    if (fields.action === 'send') {
                        // Design M9: as the session the view is open in, through the ordinary route, so every gate of a2a_route applies.
                        const address = typeof fields.address === 'string' ? fields.address : '', text = typeof fields.text === 'string' ? fields.text.trim() : '';
                        const from = typeof fields.session === 'string' ? fields.session : '';
                        if (!linkedTeams().some(team => team.address === address)) {
                            send(200, { ok: false, code: 'not-listed', error: 'that team is not on a linked instance, or it takes no A2A requests' });
                            return;
                        }
                        if (text === '' || text.length > 20_000) {
                            send(200, { ok: false, code: 'text', error: 'text is required, at most 20000 characters' });
                            return;
                        }
                        void (async () => {
                            await d.awaken?.(from);
                            const agent = sessionNodes.get(from);
                            if (agent === undefined && joinedSessions.has(from)) {
                                send(200, { ok: false, code: 'not-live', error: 'this session is not loaded, and loading it failed: open it, then send again' });
                                return;
                            }
                            if (agent === undefined) {
                                send(200, { ok: false, code: 'not-joined', error: 'join this session to the A2A network first: a request to another instance is sent as this session' });
                                return;
                            }
                            const out = await routeTrunk({ team: address, message: text, async: true }, agent, new AbortController().signal);
                            const sender = sessionTeamOf(agent);
                            // Its receipts come back to the tab, not into the session (owner ruling 2026-11-13).
                            if (out.ok !== false && typeof out.task_id === 'string')
                                sidebarSends?.register({ taskId: out.task_id, session: String(agent.id), sender, address, text });
                            send(200, { ...out, sender });
                        })().catch((error) => { send(200, { ok: false, code: 'internal-error', error: String(error) }); });
                        return;
                    }
                    send(200, superagentTeams.add({ canvas: fields.canvas, router: fields.router }, id => joinedSessions.has(id) && archivedSessionFilter()?.(id) !== true, sessionPresetOf));
                });
            }),
        }), 'a2a: superagent teams face');
    }
}
/**
 * The owner-delegate faces, on every host, with superagent on or off: list, issue and revoke on the control route, and
 * (#933) terminal pairing — the owner allows or refuses a pairing there, while the terminal starts and polls on its own
 * open route.
 * @param webServer - the host's web server.
 * @param d - the context, the control-route guard, the body reader and the delegate store.
 */
export function registerOwnerDelegateFaces(webServer, d) {
    const { ctx, controlRoute, readJsonBody } = d;
    const delegatesPath = d.ownerDelegatesPath;
    const auditPath = d.ownerDelegatesAuditPath ?? join(dirname(delegatesPath), 'owner-delegates-audit.jsonl');
    {
        // The control API's user scope (owner-delegate.ts): list for the control key; issue and revoke for the browser owner
        // only, so a remote node's owner can hand its agent a delegate without a shell on that node.
        const read = (path) => { try {
            return readFileSync(path, 'utf8');
        }
        catch {
            return undefined;
        } };
        const write = (path, text) => { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 }); renameSync(tmp, path); };
        // #933: terminal pairing (owner-pairing.ts). The owner allows a pairing on this page, which only marks it; the delegate is
        // issued when the terminal holding the pairing's secret collects it, its token answered once, so a pairing allowed but
        // never collected (it expired, or the node restarted) leaves no credential behind.
        const pairings = new OwnerPairings();
        d.clicks?.push(() => pairings.list().filter(row => row.state === 'waiting').map(({ id, name, code, scope = [EVERYTHING], days, at, expiresAt }) => ({ id, kind: 'terminal', name, code, scope, days, since: Date.parse(at), until: Date.parse(expiresAt), link: clickLink(id) })));
        const issueFor = (name, days, scope) => {
            const out = issueOwnerDelegate(delegatesPath, name, days, { read, write, random: () => ({ token: `dshod_${randomBytes(32).toString('base64url')}`, id: randomUUID() }), now: () => new Date() }, scope);
            return { token: out.token, id: out.record.id, scope: out.record.scope };
        };
        const sweepPairings = () => { pairings.sweep(); };
        /** A standalone node has no browser login: nobody could allow a pairing there. */
        const hasLogin = () => { try {
            return ctx.get('connection') !== undefined;
        }
        catch {
            return true;
        } };
        /** The host's word on who is signed in; without it nobody is the owner. */
        const connectionNow = () => { try {
            return ctx.get('connection');
        }
        catch {
            return undefined;
        } };
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/owner-delegates',
            handler: controlRoute((req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
                if (req.method === 'GET') {
                    const params = new URL(req.url ?? '/', 'http://local').searchParams;
                    const wantAudit = params.get('audit') === '1' || params.get('audit') === 'true' || params.has('delegate');
                    const rawLimit = params.get('limit');
                    let limit;
                    if (rawLimit !== null) {
                        if (!/^\d+$/.test(rawLimit)) {
                            send(400, { ok: false, code: 'limit', error: `limit must be an integer 1..${String(OWNER_DELEGATE_AUDIT_LIMIT_MAX)}` });
                            return;
                        }
                        const parsed = Number(rawLimit);
                        if (!Number.isInteger(parsed) || parsed < 1 || parsed > OWNER_DELEGATE_AUDIT_LIMIT_MAX) {
                            send(400, { ok: false, code: 'limit', error: `limit must be an integer 1..${String(OWNER_DELEGATE_AUDIT_LIMIT_MAX)}` });
                            return;
                        }
                        limit = parsed;
                    }
                    const delegateId = params.get('delegate') ?? undefined;
                    const text = read(delegatesPath);
                    sweepPairings();
                    send(200, {
                        delegates: (text === undefined ? [] : parseOwnerDelegates(text)).map(({ sha256: _sha, ...row }) => row),
                        pairings: pairings.list(),
                        // Whether whoever looks may press 「允许」: the page has them sign in first where not.
                        owner: browserOwnerProof(connectionNow(), req, { delegate: false, probe: true }).ok,
                        ...(wantAudit ? { audit: readOwnerDelegateAudit(auditPath, { ...(delegateId !== undefined ? { delegateId } : {}), ...(limit !== undefined ? { limit } : {}) }) } : {}),
                    });
                    return;
                }
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    // Issuing needs the real browser owner; a delegate may revoke (itself or another), never issue.
                    const proof = browserOwnerProof(connectionNow(), req, { delegate: fields.action === 'revoke' });
                    if (!proof.ok) {
                        send(proof.status, proof);
                        return;
                    }
                    if (fields.action === 'issue') {
                        const name = typeof fields.name === 'string' ? fields.name.trim() : '';
                        if (name === '' || name.length > 80) {
                            send(400, { ok: false, error: 'name is required, at most 80 characters' });
                            return;
                        }
                        const days = typeof fields.days === 'number' && Number.isFinite(fields.days) ? fields.days : 30;
                        if (Object.hasOwn(fields, 'scope') && !validOwnerScope(fields.scope)) {
                            send(400, { ok: false, error: 'scope must be an array of supported owner actions' });
                            return;
                        }
                        const scope = validOwnerScope(fields.scope) ? fields.scope : undefined;
                        const out = issueOwnerDelegate(delegatesPath, name, days, { read, write, random: () => ({ token: `dshod_${randomBytes(32).toString('base64url')}`, id: randomUUID() }), now: () => new Date() }, scope);
                        const { sha256: _sha, ...record } = out.record;
                        send(200, { ok: true, delegate: record, token: out.token });
                        return;
                    }
                    if (fields.action === 'revoke') {
                        const id = typeof fields.id === 'string' ? fields.id : '';
                        const revoked = revokeOwnerDelegate(delegatesPath, id, { read, write, now: () => new Date() });
                        send(200, revoked ? { ok: true } : { ok: false, code: 'not-found', error: 'there is no live delegate with that id' });
                        return;
                    }
                    // #933: only the browser owner allows or refuses a terminal pairing (a delegate never mints a delegate).
                    if (fields.action === 'pair-approve' || fields.action === 'pair-deny') {
                        sweepPairings();
                        const id = typeof fields.id === 'string' ? fields.id : '';
                        if (fields.action === 'pair-deny') {
                            const denied = pairings.deny(id);
                            send(200, denied.ok ? denied : { ok: false, code: 'not-found', error: 'there is no pending pairing with that id' });
                            return;
                        }
                        const approved = pairings.approve(id);
                        send(approved.ok ? 200 : 404, approved);
                        return;
                    }
                    send(400, { ok: false, error: 'action must be issue, revoke, pair-approve or pair-deny' });
                });
            }),
        }), 'a2a: owner delegates face');
        // #933: a terminal starts a pairing and polls for its answer. Open by nature (the terminal has no credential yet); the
        // limits are in OwnerPairings: few pending, ten minutes, a per-address start budget, the owner matching the code, and a
        // secret only the terminal holds. Answers are never cached; the token appears only in the one approved poll.
        ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/owner-delegates/pair',
            handler: (req, res) => {
                const send = (status, value) => { const payload = JSON.stringify(superagentRefusal(status, value)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' }); res.end(payload); };
                if (req.method !== 'POST') {
                    send(405, { ok: false, error: 'POST start or poll' });
                    return;
                }
                readJsonBody(req, res, (body) => {
                    const fields = body;
                    sweepPairings();
                    if (fields.action === 'start' && !hasLogin()) {
                        send(503, { ok: false, code: 'no-owner-login', error: 'this node has no browser login, so nobody could allow a pairing here' });
                        return;
                    }
                    if (fields.action === 'start') {
                        const out = pairings.start(req.socket.remoteAddress ?? '', fields.name, fields.days, fields.scope);
                        send(out.ok ? 200 : out.code === 'input' ? 400 : 429, out);
                        return;
                    }
                    if (fields.action === 'poll') {
                        const answer = pairings.poll(fields.id, fields.secret, issueFor);
                        send(answer.state === 'retry' ? 503 : 200, answer);
                        return;
                    }
                    send(400, { ok: false, error: 'action must be start or poll' });
                });
            },
        }), 'a2a: owner delegate pairing face');
    }
}
