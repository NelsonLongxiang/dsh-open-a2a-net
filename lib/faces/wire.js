import { FollowupAcceptanceUnknown, ACCEPTANCE_UNKNOWN_NOTE, ACCEPTANCE_INSERTED_NOTE } from "../followup-admission.js";
import { answersOurs } from "../direct-forward.js";
import { isRemoteMemberRef, validRemoteMemberRef } from "../canvas-store.js";
import { homeCanvasTeam } from "../canvas-id.js";
import { splitQualifiedMember } from "../canvas-member.js";
import { validateWireHandoff } from "../task-delegation.js";
import { CLI_HANDLE_RE } from "../cli-deposit.js";
import { TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_MAX_LIMIT } from "../session-transcript.js";
import { refuseIfBudgetExhausted } from "../recursion-guard.js";
import { peerPayloadFingerprint, WIRE_ERROR_IDEMPOTENCY_CONFLICT, WIRE_ERROR_REPLAY_REJECTED } from "../idempotency-store.js";
import { briefOf } from "../task-ledger.js";
import { holdsRow, parseReceipt, taskIdRefusal } from "../receipt.js";
import { receiptMailboxBirth, receiptMailboxHash } from "../receipt-mailbox.js";
import { archivedBySameReceipt } from "../task-ledger-rows.js";
import { buildAuthorization, claimCovers, nextOf, refusalOf } from "../task-auth.js";
import { AdmittedBookkeepingError, ADMITTED_BOOKKEEPING_NOTE } from "../admitted-bookkeeping.js";
import { capacityRefusalOf, capacityRefusalNote } from "../task-delivery-capacity.js";
import { isRootOriginUrl, originClaimRefusalNext, unknownHostText } from "../origin-claim.js";
import { hasOriginClaimFields, completeInboundVerification, verifiedInboundAdmission, WIRE_ERROR_INBOUND_VERIFICATION } from "../inbound-verification.js";
import { carriesRelayHeader } from "../relay-hop.js";
import { withResponseFields } from "../response-fields.js";
import { WIRE_ERROR_PAYLOAD_TOO_LARGE, withinRouteBodyCap } from "../transport-caps.js";
import { WakeBlockedError, wakeRefusalText } from "../wake-guard.js";
import { attended, registerFace } from "./route-policy.js";
import { repeatEvery } from "../timers.js";
import { thrown } from "../unattended.js";
import { shortSessionId } from "../session-short-id.js";
export function wireFaceRefusalNext(key, reason) {
    switch (key) {
        case 'canvas-method': return 'send POST /a2a/canvas-op with a signed JSON body { op, name, id }';
        case 'too-large': return 'shrink the request body below this route\'s size cap (or send the file over the file channel) and retry';
        case 'malformed': return 'send the request body as one JSON object and retry';
        case 'untrusted-origin':
            return originClaimRefusalNext(reason) ?? 'sign the request with your node card key (X-A2A-Caller, -Url, -Ts, -Sig headers) and retry';
        case 'self-envelope': return 'change this host\'s own canvas through its local control route, not the peer face';
        case 'not-linked': return 'ask this host\'s owner to link your host (bilateral seed, canvas ref, or same-host membership), then retry';
        case 'superagent-team': return 'ask the owner of the host that runs this superagent team to make the change there';
        case 'canvas-create': return 'pick a canvas name that does not start with roster:, or remove an unused team, then retry create';
        case 'canvas-reserved': return 'pick a canvas name that does not start with roster: and retry';
        case 'canvas-member': return 'pass name and id (a joined session id, or a zone-qualified remote team handle) and retry';
        case 'home-pin': return 'drop home from the body; ask this host\'s owner to set a CLI home pin on their local control route';
        case 'member-refused': return 'fix the member named in error (it must resolve to a live member this host accepts) and retry';
        case 'canvas-name': return 'pass the canvas name and retry';
        case 'canvas-op': return 'pass op as create, add-member, remove-member, or remove and retry';
        case 'internal': return 'retry later; if it keeps failing, ask this host\'s owner to check the host log';
        case 'log-method': return 'send GET /a2a/log?caller_session=<your session> (add &id=<session> for one transcript)';
        case 'unauthorized': return 'pass this host\'s apiKey (or your link key) in the X-API-Key header and retry';
        case 'caller': return 'pass caller_session as your session handle on a team this host shares with you, then retry';
        case 'log-id': return 'send GET /a2a/log without id to list readable sessions, then retry with one listed id';
        case 'session-unavailable': return 'send GET /a2a/log without id to list readable sessions and pick one listed there';
        case 'team-message': return 'pass both team and message as non-empty strings and retry';
        case 'task-id': return 'use a task_id of header-safe characters within the length limit (or omit it) and retry';
        case 'recovery-consent': return 'ask the receiver\'s owner for a fresh one-request recovery consent, then resend it signed with wait: false';
        case 'recovery-fence': return 'do not resend; POST /a2a/query with task_id and fingerprint to reconcile the original request';
        case 'router': return 'send to the address named in error, or ask that team\'s owner, then retry';
        case 'acceptance-unknown': return 'do not resend yet; POST /a2a/query with task_id and fingerprint to learn whether it was accepted';
        case 'cancel': return 'send the cancellation from the original caller with a body-bound signed envelope';
        case 'handoff': return 'send the cross-host handoff from the current active holder with a body-bound OriginClaim (wait: false) to a verified member of the same canvas';
        case 'unknown-host': return 'ask this host\'s owner to list your host in its `peers`, or to pair the two hosts, then retry';
        default: return 'read error, fix the request it names, then retry';
    }
}
/**
 * #139 (design §4.4): add `settlement: {status:'refused', reason, task_id}`
 * to whatever JSON object this response ends with. The delivery face has
 * many exits (mailbox, no-wait, waiting, refusals); deferring the head until
 * the body is known keeps one rule for all of them. A non-JSON or non-object
 * body is sent unchanged.
 */
export function withSettlementField(res, settlement) {
    withResponseFields(res, { settlement });
}
/** The origin of a card URL for the authorization record; the raw text, bounded, when it does not parse. */
const originOf = (url) => {
    try {
        return new URL(url).origin;
    }
    catch {
        return url.slice(0, 256);
    }
};
/** Same scheme/host/port; false when either side is empty or malformed. */
function sameOrigin(a, b) {
    try {
        return a !== '' && b !== '' && new URL(a).origin === new URL(b).origin;
    }
    catch {
        return false;
    }
}
/**
 * #187: what a verified claim may vouch for at settlement. The signing key always (the card was
 * fetched and its key verified); the ORIGIN only when the claim URL is that origin's root — a card
 * fetched from a path under an origin proves the path's publisher, not the origin's host.
 */
export function settlerClaimFields(claim, originOf) {
    if (!claim.ok || claim.cli === true || claim.card === undefined || claim.callerUrl === undefined)
        return {};
    return { ...(isRootOriginUrl(claim.callerUrl) ? { claimOrigin: originOf(claim.callerUrl) } : {}), claimKey: claim.card.publicKey };
}
/**
 * Register the small wire faces on a settled web server.
 * @param webServer - the settled host web server.
 * @param d - the captures listed on {@link WireDeps}.
 */
/** #298: how long, and how many, sync-answered forwards are remembered for marking their duplicate receipt. */
export const SYNC_ANSWERED_TTL_MS = 3_600_000;
export const SYNC_ANSWERED_CAP = 256;
/**
 * #298: forwards whose final sync answer — the member's own reply, not a delivered/mailbox placeholder — was
 * fully written back to the CLI that sent them. That member's receipt for the same task, landing in that CLI's
 * mailbox unrefused, is marked a duplicate — never dropped. In memory only: after a restart the receipt arrives
 * unmarked, which is today's behaviour.
 */
export class SyncAnswered {
    now;
    rows = new Map();
    constructor(now = Date.now) {
        this.now = now;
    }
    note(taskId, handle, answeredBy) {
        this.sweep();
        this.rows.delete(taskId);
        this.rows.set(taskId, { handle, answeredBy, at: this.now() });
        while (this.rows.size > SYNC_ANSWERED_CAP)
            this.rows.delete(this.rows.keys().next().value);
    }
    /** True once for a task answered to exactly this handle by exactly this sender; the row is consumed. */
    take(taskId, handle, sender) {
        this.sweep();
        const row = this.rows.get(taskId);
        if (row === undefined || row.handle !== handle || row.answeredBy !== sender)
            return false;
        this.rows.delete(taskId);
        return true;
    }
    sweep() {
        const cutoff = this.now() - SYNC_ANSWERED_TTL_MS;
        for (const [taskId, row] of this.rows)
            if (row.at <= cutoff)
                this.rows.delete(taskId);
    }
}
export function registerWireFaces(webServer, d) {
    const { ctx, logger, config, cliDeposits, canvasStore, canvasNameReserved, sessionNodes, joinedSessions, idempotencyStore, verifyOriginClaim, remoteCliProof, callerLinkedToThisHost, knownHost, recordActivity, peerKeyAdmits, a2aCallerRefusal, a2aCallerAdmission, allowlistVersionNow, observeAuthorization, scanSessionLogList, readSessionLogTail, taskLedger, refuseIfFlooded, refuseIfQueueFull, settleAndAnnounce, settleWithVerdict, waitForForwardBirth, session, resolveAgentForTeam, parseCanvasTeamName, canvasLiveAgent, wakeColdTeam, probeConsumption, sessionTeamOf, localSessionOfHandle, followupRelay, cancelQueuedTask, sanitizeFromClause, armReceiptAutosend, eventCountOf, receiptExpectationOf, armAsyncNudge, liveAgent, callerIsAgent, selfRouteText, noWakeFaceText, archivedColdMatchText, noColdMatchText, routeIntoAgent, } = d;
    const syncAnswered = new SyncAnswered();
    // gh#45 CLI 户口卡面 (peer face, unsigned card serve): the deposited
    // CLI's SIGNED card is served verbatim under its own base URL — an
    // OriginClaim verification of a CLI envelope fetches exactly here
    // (callerUrl + /.well-known/agent-card.json). Expired or unknown
    // handles 404 (auto-deregistered — the identity is dead until
    // re-publish).
    ctx.effect(() => registerFace(webServer, {
        kind: 'prefix',
        path: '/a2a/cli',
        handler: (req, res) => {
            const MOUNT = '/a2a/cli';
            const rest = (req.url ?? '').slice(MOUNT.length);
            const m = /^\/([^/]+)\/\.well-known\/agent-card\.json$/.exec(rest);
            if (req.method !== 'GET' || m === null) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end();
                return;
            }
            const handle = decodeURIComponent(m[1]);
            const row = cliDeposits.get(handle);
            if (row === undefined) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(row.cardJson);
        },
    }), 'a2a: cli deposit card face');
    // gh#41 fleet planning, peer-write face: a LINKED peer may regulate this
    // host's canvas teams (create / add-member / remove-member / remove) with a
    // VERIFIED OriginClaim envelope. The owner's ruling: any peer composes
    // and regulates the whole fleet — the bilateral/operator link IS the
    // authorization, the envelope proves the key, and every op lands in the
    // activity ring + host log for audit. Unlinked or unsigned callers get
    // a refusal, never a mutation.
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/canvas-op',
        handler: async (req, res) => {
            const send = (status, payload) => {
                res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
            };
            if (req.method !== 'POST') {
                send(200, JSON.stringify({ ok: false, error: 'POST required', next: wireFaceRefusalNext('canvas-method') }));
                return;
            }
            const chunks = [];
            let size = 0;
            req.on('data', (chunk) => { size += chunk.length; if (size > 16 * 1024) {
                chunks.length = 0;
                return;
            } chunks.push(chunk); });
            req.on('end', () => {
                void (async () => {
                    try {
                        if (size > 16 * 1024) {
                            send(413, JSON.stringify({ ok: false, error: 'payload too large', next: wireFaceRefusalNext('too-large') }));
                            return;
                        }
                        const rawBody = Buffer.concat(chunks);
                        const body = JSON.parse(rawBody.toString('utf8'));
                        const claim = await verifyOriginClaim(req, { rawBody });
                        if (!claim.ok) {
                            logger.warn(`a2a: canvas-op claim failed (${claim.reason}) — caller=${String(req.headers['x-a2a-caller'] ?? '')} url=${String(req.headers['x-a2a-caller-url'] ?? '')} ts=${String(req.headers['x-a2a-caller-ts'] ?? '')}`);
                            send(200, JSON.stringify({ ok: false, error: `untrusted-origin: OriginClaim verification failed (${claim.reason}) — canvas regulation requires a signed envelope`, code: -32000, next: wireFaceRefusalNext('untrusted-origin', claim.reason) }));
                            return;
                        }
                        // This host edits its own canvas through the local control, never
                        // through this peer face. A claim naming OUR origin is an envelope
                        // we stamped on some outbound request (a card fetch to any tracked
                        // peer, linked or not) being replayed at us: the claim is stateless
                        // and binds no target, so the same-host basis must not admit it here.
                        if (sameOrigin(claim.callerUrl, d.ownCardUrl)) {
                            recordActivity('in', 'fleet-canvas', claim.caller, false);
                            send(200, JSON.stringify({ ok: false, error: 'a host does not regulate its own canvas through the peer face (replayed self envelope refused)', next: wireFaceRefusalNext('self-envelope') }));
                            return;
                        }
                        if (!callerLinkedToThisHost(claim.caller, claim.callerUrl, claim.card)) {
                            recordActivity('in', 'fleet-canvas', claim.caller, false);
                            send(200, JSON.stringify({ ok: false, error: `caller "${claim.caller}" is not linked to this host — canvas regulation requires the operator link (bilateral seed, canvas ref, or same-host membership)`, next: wireFaceRefusalNext('not-linked') }));
                            return;
                        }
                        const op = body.op;
                        const name = typeof body.name === 'string' ? body.name : '';
                        const rawId = typeof body.id === 'string' ? body.id : '';
                        if (d.teamCanvasBound?.(name) === true) {
                            recordActivity('in', 'fleet-canvas', claim.caller, false);
                            send(200, JSON.stringify({ ok: false, error: '[superagent-team-canvas] a superagent team is changed only by its own host\'s owner', next: wireFaceRefusalNext('superagent-team') }));
                            return;
                        }
                        // gh#131: a peer names our sessions by handle — the session it names, for removal.
                        // A bare handle may still infer for routing, never for deleting another stored slot.
                        const provenOwn = rawId.endsWith('@' + d.ownCanvasFingerprint);
                        const id = (provenOwn ? localSessionOfHandle(rawId) : undefined) ?? rawId;
                        let payload;
                        if (op === 'create') {
                            const stored = canvasNameReserved(name) ? undefined : canvasStore.create(name);
                            payload = stored === undefined ? { ok: false, error: 'invalid, roster-reserved name or team cap reached', next: wireFaceRefusalNext('canvas-create') } : { ok: true, members: canvasStore.membersOf(stored) };
                        }
                        else if (op === 'add-member') {
                            // gh#131: a handle is stored as sent, even one of this host's own — the
                            // local tiers read it as the session it names at route time.
                            const memberValid = isRemoteMemberRef(rawId) ? validRemoteMemberRef(rawId) : rawId !== '' && (sessionNodes.has(rawId) || joinedSessions.has(rawId));
                            if (!canvasStore.hasTeam(name) && canvasNameReserved(name))
                                payload = { ok: false, error: 'roster reserves this canvas name', next: wireFaceRefusalNext('canvas-reserved') };
                            else if (name === '' || !memberValid)
                                payload = { ok: false, error: 'name and a member (joined session id, or a zone-qualified remote team handle) are required', next: wireFaceRefusalNext('canvas-member') };
                            else {
                                // A peer may compose references, never decide this operator's CLI home pin.
                                if (body.home !== undefined)
                                    payload = { ok: false, error: 'CLI home pins may only be set by this host local control route', next: wireFaceRefusalNext('home-pin') };
                                else {
                                    const proof = await d.canvasMemberForWrite(rawId, undefined, claim.card);
                                    const teamRefusal = proof.ok ? d.teamCanvasRefusal?.(name, proof.member) : undefined;
                                    if (!proof.ok)
                                        payload = { ...proof, next: wireFaceRefusalNext('member-refused') };
                                    else if (teamRefusal !== undefined)
                                        payload = { ok: false, error: teamRefusal, next: wireFaceRefusalNext('member-refused') };
                                    else {
                                        canvasStore.create(name);
                                        payload = { ok: canvasStore.addMember(name, proof.member, undefined, { ownerKey: proof.ownerKey }), members: canvasStore.membersOf(name) };
                                    }
                                }
                            }
                        }
                        else if (op === 'remove-member') {
                            // Either shape may be stored (an older edit kept the handle): remove both (review of PR #151 P2-1).
                            const removed = name !== '' && [...new Set([id, rawId])].map(each => canvasStore.removeMember(name, each)).some(Boolean);
                            payload = { ok: removed, members: name !== '' ? canvasStore.membersOf(name) : undefined };
                        }
                        else if (op === 'remove') {
                            // Dissolve. Idempotent: a team that is not here (another peer got
                            // there first) is the outcome the caller asked for — `removed`
                            // says which it was.
                            payload = name === '' ? { ok: false, error: 'name is required', next: wireFaceRefusalNext('canvas-name') } : { ok: true, removed: canvasStore.remove(name) };
                        }
                        else {
                            payload = { ok: false, error: 'op must be create | add-member | remove-member | remove', next: wireFaceRefusalNext('canvas-op') };
                        }
                        recordActivity('in', 'fleet-canvas', `${claim.caller}:${String(op)}`, payload.ok);
                        logger.info(`a2a: fleet canvas op from ${claim.caller} (${String(op)} ${name}${id !== '' ? ` ${id}` : ''}) -> ${payload.ok ? 'applied' : `refused: ${payload.error ?? '?'}`}`);
                        send(200, JSON.stringify(payload));
                    }
                    catch (error) {
                        send(200, JSON.stringify({ ok: false, error: `canvas-op failed: ${error instanceof Error ? error.message : String(error)}`, next: wireFaceRefusalNext('internal') }));
                    }
                })();
            });
        },
    }), 'a2a: fleet canvas-op peer route');
    // 0.6.15: the read-only peer log face — a peer asks for THIS node's
    // session transcript tail (or, without id, the readable-session
    // listing) so a remote workbench can show "what has this node been
    // talking about". Admission is a2aCallerRefusal — exactly the rule
    // /a2a/direct applies to message delivery: caller_session required,
    // zone/id8 callers judged on shared teams. Read semantics are the
    // local /__dsh_a2a/session-log face verbatim (artifact existence is
    // the only gate; archived and never-joined sessions stay readable;
    // caps mirror session-transcript.ts). Nothing here steers a session,
    // claims a task, or writes state — the only side effects are the
    // activity-ring record and the admission path's background
    // directory learn.
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/log',
        handler: async (req, res) => {
            const send = (status, body) => {
                const payload = JSON.stringify(body);
                res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
            };
            if (req.method !== 'GET') {
                send(405, { ok: false, error: 'GET is the only method on this face', next: wireFaceRefusalNext('log-method') });
                return;
            }
            // V2 (gh#7, S1): the read-only log face rides the same apiKey gate
            // as delivery — a configured key (or #317 link key) must be presented here too.
            if (!await peerKeyAdmits(req)) {
                send(401, { ok: false, error: 'unauthorized: X-API-Key required (apiKey is configured)', code: -32000, next: wireFaceRefusalNext('unauthorized') });
                return;
            }
            const url = new URL(req.url ?? '/', 'http://x');
            const caller = url.searchParams.get('caller_session') ?? '';
            const id = url.searchParams.get('id') ?? '';
            const limitArg = Number(url.searchParams.get('limit') ?? TRANSCRIPT_DEFAULT_LIMIT);
            const limit = Number.isFinite(limitArg) ? Math.max(1, Math.min(TRANSCRIPT_MAX_LIMIT, Math.floor(limitArg))) : TRANSCRIPT_DEFAULT_LIMIT;
            const refusal = a2aCallerRefusal(caller);
            if (refusal !== undefined) {
                recordActivity('in', 'log', caller === '' ? 'anonymous' : caller, false);
                send(200, { ok: false, error: refusal, code: -32000, next: nextOf(a2aCallerAdmission(caller)) ?? wireFaceRefusalNext('caller') });
                return;
            }
            // gh#9+gh#10: the log face reuses the exact OriginClaim
            // verification (§8.3) — same window semantics as delivery.
            const logClaim = await verifyOriginClaim(req);
            if (!logClaim.ok) {
                if (logClaim.reason !== 'absent' || config.originClaimWindow !== true) {
                    recordActivity('in', 'log', caller, false);
                    send(200, { ok: false, error: `untrusted-origin: OriginClaim verification failed (${logClaim.reason}) — present a signed envelope or upgrade your node`, code: -32000, next: wireFaceRefusalNext('untrusted-origin', logClaim.reason) });
                    return;
                }
                d.bumpLegacyInbound(req, caller);
            }
            else {
                // What sessions said is for the hosts this one knows, each under its own signature for this very request.
                const proven = logClaim.bound && claimCovers(caller, logClaim.caller);
                if (!proven || !await knownHost(req, logClaim)) {
                    recordActivity('in', 'log', caller, false);
                    send(200, proven
                        ? { ok: false, error: unknownHostText(caller, logClaim.callerUrl), code: -32000, next: wireFaceRefusalNext('unknown-host') }
                        : { ok: false, error: `untrusted-origin: the envelope does not prove "${caller}" for this request: that zone has to sign it for an address the receiving host lists as its own (its owner adds one to \`originClaimAudiences\`)`, code: -32000, next: wireFaceRefusalNext('untrusted-origin') });
                    return;
                }
            }
            recordActivity('in', 'log', caller, true);
            if (id.includes('/') || id.includes('\\') || id.includes('..')) {
                send(200, { ok: false, error: 'id is required', next: wireFaceRefusalNext('log-id') });
                return;
            }
            if (id === '') {
                try {
                    const rows = scanSessionLogList().filter(row => d.restrictedSession?.(row.id) !== true);
                    send(200, { ok: true, count: rows.length, sessions: rows.slice(0, 50) });
                }
                catch (error) {
                    send(200, { ok: false, error: `transcript list failed: ${error instanceof Error ? error.message : String(error)}`, next: wireFaceRefusalNext('internal') });
                }
                return;
            }
            if (d.restrictedSession?.(id) === true) {
                send(200, { ok: false, error: 'session unavailable', next: wireFaceRefusalNext('session-unavailable') });
                return;
            }
            try {
                const tail = readSessionLogTail(id, limit);
                if (!tail.ok)
                    send(200, { ok: false, error: tail.error, next: wireFaceRefusalNext('session-unavailable') });
                else
                    send(200, { ok: true, id: tail.id, count: tail.messages.length, messages: tail.messages });
            }
            catch (error) {
                send(200, { ok: false, error: `transcript failed: ${error instanceof Error ? error.message : String(error)}`, next: wireFaceRefusalNext('internal') });
            }
        },
    }), 'a2a: peer log face endpoint');
    /** Mailbox insertion is durable before this original-debt settlement can run. No delivery is replayed here. */
    function finishMailboxReceipt(commit) {
        // A mailbox receipt settles only while the same CLI identity holds the mailbox. A session receipt (#708 R2) is already
        // in its session and has no holder key; the original task's birth below is its identity check.
        if (!commit.targetKey.startsWith('session:') && cliDeposits.heldKey(commit.handle) !== commit.targetKey)
            throw Error('receipt mailbox owner changed; reconciliation required');
        const parsed = parseReceipt(commit.message);
        const row = taskLedger.find(parsed.taskId), archived = taskLedger.archive().find(r => r.taskId === parsed.taskId);
        if (commit.originalBirth !== undefined && (!row && !archived || receiptMailboxBirth((row ?? archived)) !== commit.originalBirth))
            throw Error('original mailbox receipt task birth changed');
        if (commit.phase !== 'pending')
            return commit.phase;
        if (archived?.endedBy === 'cancelled' || archived?.endedBy === 'abandoned') {
            cliDeposits.completeReceiptCommit(commit.transportId, 'refused', { settlement: 'refused', reason: 'task-ended' });
            return 'refused';
        }
        // #881 v2 B2: a task another receipt already settled endorses nothing; only a replay of this same receipt (the same
        // settler and summary, after a stop between settling and recording) keeps its positive verdict. The transport phase is
        // unchanged: the receipt was delivered either way; what the row's reader sees is the verdict.
        const verdict = archived?.endedBy === 'receipt'
            ? (!holdsRow(parsed.envelope) && archivedBySameReceipt(archived, commit.settler.caller, parsed.summary) ? { settlement: 'settled' } : { settlement: 'none', reason: 'already-settled' })
            : settleWithVerdict(commit.message, commit.settler, commit.handle);
        const phase = verdict.refusal === undefined ? 'delivered' : 'refused';
        cliDeposits.completeReceiptCommit(commit.transportId, phase, { settlement: verdict.settlement, ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) });
        idempotencyStore.recordOutcome(commit.transportId, { status: 'completed', reply: 'receipt ' + phase, receiptDelivery: phase });
        return phase;
    }
    let stoppedMailboxRecovery = false;
    ctx.effect(() => {
        const scan = () => { if (stoppedMailboxRecovery)
            return; try {
            for (const commit of cliDeposits.pendingReceiptCommits())
                try {
                    finishMailboxReceipt(commit);
                }
                catch {
                    logger.warn('a2a: original mailbox receipt settlement remains blocked');
                }
        }
        catch {
            logger.warn('a2a: receipt mailbox recovery storage unavailable');
        } };
        queueMicrotask(scan);
        const timer = repeatEvery(ctx, scan, 1000);
        return () => { stoppedMailboxRecovery = true; timer(); };
    }, 'a2a: durable mailbox receipt settlement recovery');
    // W7 slice 2: the S1 outcome-retrieval surface — a READ-ONLY lookup of
    // one claimed task's settled outcome. The body carries ONLY the task id
    // and the submit payload's fingerprint (peerPayloadFingerprint, the
    // gate's own shared implementation): the fingerprint match is the
    // authorization, and the fan-out probe never leaks the original message
    // to peers that never saw it. Constant-200 semantics — a query NEVER
    // produces a wire error code (the frozen -32002/-32003 vocabulary stays
    // submit-only), never claims, never steers, never enters a session: the
    // gate's "verdict before steer" has its mirror in "a query executes
    // nothing". Malformed fields degrade to unknown-task rather than
    // guessing; an unparseable body answers 400 like /a2a/direct.
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/query',
        handler: (req, res) => {
            const chunks = [];
            let size = 0;
            let overflowed = false;
            req.on('data', (chunk) => {
                if (overflowed)
                    return;
                const next = size + chunk.length;
                if (next > 65_536) {
                    overflowed = true;
                    chunks.length = 0;
                    return;
                }
                size = next;
                chunks.push(chunk);
            });
            req.on('error', () => {
                if (!res.headersSent) {
                    res.writeHead(400);
                    res.end();
                }
            });
            req.on('end', () => attended(res, ctx, () => {
                if (overflowed) {
                    if (!res.writableEnded && !res.headersSent) {
                        const payload = JSON.stringify({ error: 'payload too large', code: WIRE_ERROR_PAYLOAD_TOO_LARGE, next: wireFaceRefusalNext('too-large') });
                        res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                    }
                    return;
                }
                let body;
                try {
                    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    if (body === null || typeof body !== 'object' || Array.isArray(body))
                        throw new TypeError('query body must be a JSON object'); // #168: `null` read body.task_id in this 'end' callback → uncaught → host exit, no auth needed
                }
                catch {
                    const payload = JSON.stringify({ error: 'malformed body', code: -32000, next: wireFaceRefusalNext('malformed') });
                    res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                    res.end(payload);
                    return;
                }
                const taskId = typeof body.task_id === 'string' ? body.task_id : '';
                const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint : '';
                // #1585 review: an id no task can carry names no task here, before any lookup. The keys relayed results are kept
                // under (`relay-result <id>`) are such ids, so a query cannot tell one of them from a task this host never saw.
                if (taskIdRefusal(taskId) !== undefined) {
                    const payload = JSON.stringify({ found: false, reason: 'unknown-task', task_id: taskId });
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                    res.end(payload);
                    return;
                }
                let verdict = taskId === '' || fingerprint === ''
                    ? { found: false, reason: 'unknown-task' }
                    : idempotencyStore.query(taskId, fingerprint);
                try {
                    let commit = cliDeposits.receiptCommitFor(taskId);
                    // #708 R2: a query for a durable receipt whose settlement is still owed first tries to finish that settlement
                    // (the same step the recovery scan takes); a still-failing store keeps the answer pending.
                    if (commit?.phase === 'pending' && commit.fingerprint === fingerprint) {
                        try {
                            finishMailboxReceipt(commit);
                        }
                        catch { /* stays pending */ }
                        commit = cliDeposits.receiptCommitFor(taskId);
                    }
                    if (commit && commit.fingerprint === fingerprint)
                        verdict = commit.phase === 'pending' ? { found: true, status: 'pending' } : { found: true, status: 'completed', receiptDelivery: commit.phase, reply: 'receipt ' + commit.phase, settledAt: commit.at };
                }
                catch { /* corrupt receipt journal supplies no stronger evidence */ }
                if (d.requestRecovery) {
                    try {
                        const result = d.requestRecovery.outcome(taskId, fingerprint);
                        if (result !== undefined) {
                            if (result === 'accepted' && verdict.found && verdict.status !== 'pending')
                                withResponseFields(res, { recovery_delivery: 'accepted' });
                            else {
                                const value = { found: true, status: 'pending', task_id: taskId, ...(result === 'accepted' ? { recovery_delivery: 'accepted' } : result === 'ready' && !verdict.found && verdict.reason === 'unknown-task' && !taskLedger.find(taskId) && !taskLedger.archive().some(row => row.taskId === taskId) && !taskLedger.deliveryFor(taskId) ? { recovery_delivery: 'ready' } : {}) };
                                const payload = JSON.stringify(value);
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                                res.end(payload);
                                return;
                            }
                        }
                    }
                    catch {
                        const payload = JSON.stringify({ found: false, reason: 'unknown-task', task_id: taskId });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                }
                const payload = JSON.stringify(verdict.found
                    ? verdict.status === 'pending'
                        ? { found: true, status: 'pending', task_id: taskId }
                        : verdict.status === 'completed'
                            ? {
                                found: true,
                                status: 'completed',
                                ...(verdict.receiptDelivery ? { receipt_delivery: verdict.receiptDelivery } : {}),
                                reply: verdict.reply,
                                settled_at: new Date(verdict.settledAt).toISOString(),
                                task_id: taskId,
                                ...(verdict.truncated === true ? { truncated: true } : {}),
                            }
                            : {
                                found: true,
                                status: 'failed',
                                ...(verdict.delivery === 'not-sent' ? { delivery: 'not-sent' } : {}),
                                error: verdict.error,
                                settled_at: new Date(verdict.settledAt).toISOString(),
                                task_id: taskId,
                                ...(verdict.truncated === true ? { truncated: true } : {}),
                            }
                    : { found: false, reason: verdict.reason, task_id: taskId });
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                res.end(payload);
            }));
        },
    }), 'a2a: query endpoint');
    ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/a2a/direct',
        handler: async (req, res) => {
            const chunks = [];
            let size = 0;
            // B5 enforcement: 512 KiB hard cap. An oversized body is rejected,
            // never truncated and never connection-killed mid-read — buffering
            // stops at the crossing chunk, the stream drains to `end`, and the
            // peer receives one structured 413 with a wire error code (the old
            // behavior tore the socket down with no diagnosis at all).
            let overflowed = false;
            const declared = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
            if (Number.isFinite(declared) && !withinRouteBodyCap(declared))
                overflowed = true;
            req.on('data', (chunk) => {
                if (overflowed)
                    return;
                const next = size + chunk.length;
                if (!withinRouteBodyCap(next)) {
                    overflowed = true;
                    chunks.length = 0;
                    return;
                }
                size = next;
                chunks.push(chunk);
            });
            /* v8 ignore next 6 -- client aborts surface as 'close' via the shared
               webServer's per-request guard; a raw req 'error' needs a malformed
               HTTP stream the webServer rejects before this handler exists */
            req.on('error', () => {
                if (!res.headersSent) {
                    res.writeHead(400);
                    res.end();
                }
            });
            req.on('end', () => {
                void (async () => {
                    if (overflowed) {
                        if (!res.writableEnded && !res.headersSent) {
                            const payload = JSON.stringify({ error: 'payload too large', code: WIRE_ERROR_PAYLOAD_TOO_LARGE, next: wireFaceRefusalNext('too-large') });
                            res.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                        }
                        return;
                    }
                    const rawBody = Buffer.concat(chunks);
                    let body;
                    try {
                        body = JSON.parse(rawBody.toString('utf8'));
                        if (body === null || typeof body !== 'object' || Array.isArray(body))
                            throw new TypeError('direct body must be a JSON object'); // #168: `null` read body.team in this async 'end' callback → unhandled rejection → host exit
                    }
                    catch {
                        const payload = JSON.stringify({ error: 'malformed body', code: -32000, next: wireFaceRefusalNext('malformed') });
                        res.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // V2 (gh#7, S1): the delivery face honors the apiKey gate exactly
                    // like the control face — a configured key without this header
                    // used to let anyone reachable steer sessions while the control
                    // routes demanded the key, making it decorative for delivery.
                    // Without a key the signature decides, and whether this host knows the one that signed (`knownHost`, below).
                    // #317: a link key admits only its own verified, body-bound peer.
                    // #1477 3b-3b-ii-a: a relay forwards no key. A request through a relay is decided by its relayed claim below,
                    // as on a host without an apiKey: B's owner confirmed the grant, and A's and R's keys are pinned here.
                    if (!carriesRelayHeader(req.rawHeaders) && !await peerKeyAdmits(req, rawBody)) {
                        const payload = JSON.stringify({ error: 'unauthorized: X-API-Key required on the delivery face (apiKey is configured)', code: -32000, next: wireFaceRefusalNext('unauthorized') });
                        res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // #282 S2: our own `<canvas>@<fp8>` is our canvas; a foreign suffix stays for the forward walk.
                    const team = homeCanvasTeam(typeof body.team === 'string' ? body.team : '', d.ownCanvasFingerprint);
                    const message = typeof body.message === 'string' ? body.message : '';
                    // Design v5 (D2): a route to the bound team canvas is admitted and mailed as one to the team's address; the
                    // requester's own spelling is what the team answers on behalf of (review R1).
                    const mailTeam = d.teamMailboxOf?.(team) ?? team;
                    const addressed = mailTeam !== team && typeof body.team === 'string' ? body.team : team;
                    const caller = typeof body.caller_session === 'string' ? body.caller_session : '';
                    // P2 receipt-callback: where THIS node's receipt should route on
                    // the caller's side — the caller knows its routable address best
                    // (a joined session's node team, e.g. via the transport face's
                    // callbackTarget mapping). Bounded; absent → the caller label
                    // plays its usual role.
                    const callback = typeof body.callback === 'string' && body.callback !== '' && body.callback.length <= 128 ? body.callback : '';
                    const noWait = body.wait === false;
                    const contextId = typeof body.context_id === 'string' && body.context_id !== '' ? body.context_id : `ctx-${Math.random().toString(16).slice(2, 10)}`;
                    // The caller-born task id (idempotency key): echo it when present
                    // so the receipt header correlates with the caller's own result;
                    // pre-0.5.3 callers carry none and this node mints one.
                    const taskId = typeof body.task_id === 'string' && body.task_id !== '' ? body.task_id : `direct-${Math.random().toString(16).slice(2, 10)}`;
                    if (team === '' || message === '') {
                        const payload = JSON.stringify({ error: 'team and message are required', code: -32000, next: wireFaceRefusalNext('team-message') });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // #114 S5: a caller-born id must be header-safe — refused before
                    // admission, claim or steer, so nothing is booked under it.
                    const idRefusal = taskIdRefusal(taskId);
                    if (idRefusal !== undefined) {
                        const payload = JSON.stringify({ error: idRefusal, code: -32000, team, task_status: 'TASK_STATE_FAILED', next: wireFaceRefusalNext('task-id') });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // Phase-3 admission (owner ruling 2026-09-01, decision-seat
                    // filed): an inbound direct delivery must show a SHARED team.
                    // Local-zone callers are judged synchronously and exactly — the
                    // memberships live in this host's own canvas records.
                    // Anonymous-delivery refusal (S3 phase-3b, test-seat finding
                    // direct-001649ab): a delivery with NO caller_session field
                    // skips the admission gate entirely (nothing to judge) — that
                    // anonymous hole let any local process or reachable peer inject
                    // into a live session. The protocol contract is caller_session;
                    // its absence is now refused instead of silently waved through.
                    // (0.6.15: the rule now lives in a2aCallerRefusal so the
                    // read-only /a2a/log face admits callers by exactly the same
                    // standard as message delivery.)
                    // Complete present-envelope validation before evaluating request admission.
                    // The fully absent-envelope migration policy remains independent.
                    const foreignCli = d.teamScope() && CLI_HANDLE_RE.test(caller) && cliDeposits.get(caller) === undefined;
                    const envelopePresent = hasOriginClaimFields(req);
                    const earlyClaim = envelopePresent ? await completeInboundVerification(() => verifyOriginClaim(req, { cli: true, rawBody, relay: 'direct' })) : { ok: false, reason: 'absent' };
                    const memberClaim = /^[^/\s]+\/[0-9a-f]{8}(?:@[0-9a-f]{8})?$/.test(caller) || caller === config.team || caller.startsWith(config.team + '/') || canvasStore.list().some(name => canvasStore.rawMembersOf(name).some(ref => ref === caller || ref.startsWith(caller + '@'))) || String(req.headers['x-a2a-caller'] ?? '') === config.team;
                    const gate = verifiedInboundAdmission(earlyClaim, envelopePresent, memberClaim, key => a2aCallerAdmission(caller, mailTeam, undefined, key));
                    const refuseUnverified = (reason) => {
                        recordActivity('in', team, caller, false);
                        const payload = JSON.stringify({ error: 'untrusted-origin: OriginClaim verification failed (' + reason + ')', code: WIRE_ERROR_INBOUND_VERIFICATION, reason, team, task_status: 'TASK_STATE_FAILED', delivered: false, next: wireFaceRefusalNext('untrusted-origin', reason) });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                    };
                    if (!gate.ok) {
                        refuseUnverified(gate.reason);
                        return;
                    }
                    let narrow;
                    if (body.request_recovery !== undefined) {
                        try {
                            if (!d.requestRecovery || !earlyClaim.ok || !earlyClaim.bound || earlyClaim.bodyBound !== true || !isRootOriginUrl(earlyClaim.callerUrl) || earlyClaim.cli === true || !noWait || body.cancel_task_id !== undefined || parseReceipt(message) !== null)
                                throw Error('verified original host and request required');
                            narrow = await d.requestRecovery.inspect(body.request_recovery, { caller, hostKey: earlyClaim.card.publicKey, home: originOf(earlyClaim.callerUrl), team, message, taskId, contextId, noWait, callback });
                        }
                        catch {
                            const payload = JSON.stringify({ error: 'one-request recovery consent unavailable or mismatched; no delivery', task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, code: -32000, next: wireFaceRefusalNext('recovery-consent') });
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(payload);
                            return;
                        }
                    }
                    else if (d.requestRecovery) {
                        try {
                            if (d.requestRecovery.fences(caller, team, message, taskId))
                                throw Error('original request is fenced');
                        }
                        catch {
                            res.writeHead(409, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'original request has a recovery fence or corrupt recovery journal; reconcile without replay', task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, code: -32000, acceptance: 'unknown', next: wireFaceRefusalNext('recovery-fence') }));
                            return;
                        }
                    }
                    const priorFingerprint = peerPayloadFingerprint({ caller, message, noWait, team });
                    const priorTransport = idempotencyStore.query(taskId, priorFingerprint);
                    if (earlyClaim.ok && priorTransport.found && priorTransport.status === 'completed' && priorTransport.receiptDelivery === 'delivered' && d.receiptReplayAllowed(message, caller, team, earlyClaim)) {
                        const payload = JSON.stringify({ routed: true, delivered: true, receipt: 'none', team, task_id: taskId, task_status: 'TASK_STATE_COMPLETED', note: 'receipt delivery already confirmed' });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    const cliProof = !narrow && (foreignCli || CLI_HANDLE_RE.test(caller) && cliDeposits.get(caller) === undefined) && earlyClaim?.ok ? await remoteCliProof(caller, earlyClaim).catch(() => undefined) : undefined;
                    let admission = narrow ? { ok: true, via: 'peer-org', rule: 'request-recovery', basis: [narrow.binding.requestId] } : foreignCli ? a2aCallerAdmission(caller, mailTeam, cliProof, earlyClaim?.ok ? earlyClaim.card.publicKey : undefined) : gate.admission;
                    // The rules above judge a name. Under a host's signature it counts only from a host this one knows, or for its answer to
                    // work it was given here, which waits for nothing said in return; the receipts and the intake below bring a key of their own.
                    const stranger = admission.ok && earlyClaim.ok && earlyClaim.cli !== true
                        && !(noWait && answersOurs(taskLedger.find(parseReceipt(message)?.taskId ?? ''), team, earlyClaim)) && !await knownHost(req, earlyClaim);
                    if (stranger)
                        admission = { ok: false, refusal: unknownHostText(caller, earlyClaim.ok ? earlyClaim.callerUrl : ''), next: wireFaceRefusalNext('unknown-host') };
                    // #282 S3 (same team authorizes): a receipt for this host's own forward, to the CLI that sent it, from a
                    // receiver frozen at birth on the selected peer's key — the owner's signed canvas is the return path.
                    const echoed = !admission.ok && cliDeposits.get(team) !== undefined ? parseReceipt(message) : null;
                    if (echoed !== null) {
                        // Verify first, so an unsigned or Sig2-only caller cannot hold the connection on an in-flight forward (#287 review P3);
                        // then a body-bound receipt may beat the dispatch's HTTP answer: wait for this forward's row to be born (#287 P2).
                        const receiptClaim = earlyClaim;
                        if (receiptClaim.ok && receiptClaim.bodyBound === true)
                            await waitForForwardBirth(message);
                        const basis = receiptClaim.ok ? d.forwardReceiptBasis(echoed.taskId, caller, team, receiptClaim) : undefined;
                        if (basis !== undefined)
                            admission = { ok: true, via: 'peer-org', rule: 'peer-org', basis: [basis] };
                    }
                    // Design v5 (v5-B2): a superagent team answers this host's own request from its process face, on its canvas's
                    // behalf — admitted for that request's receipt alone (teamReceiptBasis), whatever the target session's links.
                    const teamAnswer = earlyClaim.ok && earlyClaim.cli !== true && isRootOriginUrl(earlyClaim.callerUrl)
                        ? (echoed ?? parseReceipt(message)) : null;
                    const teamReceiptBasis = teamAnswer !== null && earlyClaim.ok
                        ? d.teamReceiptBasis?.(teamAnswer.taskId, caller, team, teamAnswer.envelope?.onBehalfOf, earlyClaim) : undefined;
                    if (!admission.ok && teamReceiptBasis !== undefined)
                        admission = { ok: true, via: 'peer-org', rule: 'peer-org', basis: [teamReceiptBasis] };
                    // Owner ruling 2026-11-14 (option B): a request (never a receipt) from a session on a linked host to a superagent
                    // team's canvas address passes the host gate; whether the team takes it is the team owner's decision (M12 card).
                    if (!admission.ok && echoed === null && teamAnswer === null && earlyClaim.ok && parseReceipt(message) === null) {
                        // The canvas address the caller named (a superagent team's mailbox is its own handle: `mailTeam` is not it).
                        const basis = await d.superagentIntakeBasis?.(team, caller, earlyClaim, taskId).catch(() => undefined);
                        if (basis !== undefined)
                            admission = { ok: true, via: 'peer-org', rule: 'superagent-intake', basis: [basis] };
                    }
                    const callerRefusal = refusalOf(admission);
                    if (callerRefusal !== undefined || !admission.ok) {
                        recordActivity('in', team, caller === '' ? 'anonymous' : caller, false);
                        if (!stranger && earlyClaim.ok && typeof earlyClaim.card.publicKey === 'string' && earlyClaim.card.publicKey !== '') {
                            d.recordVerifiedUnadmitted?.({
                                caller,
                                callerOrigin: originOf(earlyClaim.callerUrl),
                                signerKey: earlyClaim.card.publicKey,
                                targetTeam: team,
                                isCli: earlyClaim.cli === true,
                            });
                        }
                        const next = nextOf(admission);
                        const payload = JSON.stringify({ error: callerRefusal, code: -32000, team, task_status: 'TASK_STATE_FAILED', next: next ?? wireFaceRefusalNext('caller') });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // An answer to work from a page is that page's, not the seat's whose name the work went out under.
                    const routerRefusal = d.sidebarClaims?.(mailTeam, message) === true ? undefined : d.superagentInbound(team) ?? d.teamAddressRefusal?.(team, message);
                    if (routerRefusal !== undefined) {
                        recordActivity('in', team, caller, false);
                        const payload = JSON.stringify({ error: routerRefusal, code: -32000, team, task_status: 'TASK_STATE_FAILED', next: wireFaceRefusalNext('router') });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // #1477 L8 A: pinned keys turned off since the relayed check refuse the request here, as that check would have. So does
                    // a request that would wait for its answer: A never sends one through a relay, and that path reads no switch (#1599).
                    if (earlyClaim.ok && earlyClaim.relay !== undefined && d.relayAdmissionOpen?.(noWait) === false) {
                        refuseUnverified('relay-hop');
                        return;
                    }
                    // #114 S6: a version an inbound record is born under is always in the history.
                    observeAuthorization('lazy');
                    // #114 S2: the version is read at admission time, beside the decision it explains.
                    const admittedAt = { version: allowlistVersionNow(), at: Date.now() };
                    // gh#9+gh#10 OriginClaim on the delivery face (M1): an envelope
                    // that is present but unverifiable rejects untrusted-origin; an
                    // ABSENT envelope during the window walks on with a counted
                    // legacyInbound warn (the operator watches the tail drain), and
                    // after the window closes it rejects like a failed signature —
                    // N3 proves a NAME's linkability, never key possession.
                    // gh#133: the delivery face is where a deposited CLI identity signs its routes.
                    const claim = earlyClaim;
                    // #1477 3b-3b-ii-d: a request taken through a relay keeps its grant on its main-path row; its final result goes back
                    // that way (docs/design/1477-relay-back.md §2).
                    const relayGrantId = claim.ok ? claim.relay?.grantId : undefined;
                    if (!claim.ok) {
                        if (claim.reason !== 'absent' || config.originClaimWindow !== true) {
                            recordActivity('in', team, caller, false);
                            const payload = JSON.stringify({ error: `untrusted-origin: OriginClaim verification failed (${claim.reason}) — present a signed envelope (X-A2A-Caller/-Url/-Ts/-Sig with your card key) or upgrade your node`, code: -32000, team, task_status: 'TASK_STATE_FAILED', next: wireFaceRefusalNext('untrusted-origin', claim.reason) });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                            return;
                        }
                        d.bumpLegacyInbound(req, caller);
                    }
                    // A verified claim proves the caller only when its signed zone covers it (review of PR #134 P1),
                    // and the host face only when it was signed from this very host (round 2: a zone name is not an origin).
                    const callerProof = !claim.ok ? 'legacy-window'
                        : admission.rule === 'remote-ref-cli' || admission.rule === 'request-recovery' || teamReceiptBasis !== undefined ? 'origin-claim'
                            : claim.cli === true ? (claimCovers(caller, claim.caller) ? 'cli-identity' : 'claim-mismatch')
                                : claim.bound !== true ? 'unbound'
                                    : !isRootOriginUrl(claim.callerUrl) ? 'claim-mismatch'
                                        : admission.rule === 'host-face' && originOf(claim.callerUrl) !== originOf(d.ownCardUrl) ? 'claim-mismatch'
                                            : claimCovers(caller, claim.caller) ? 'origin-claim' : 'claim-mismatch';
                    const proofClause = callerProof === 'origin-claim' && claim.ok ? `已验证来源 ${originOf(claim.callerUrl)}`
                        : callerProof === 'cli-identity' ? '未验证（cli-identity）' : `未验证（${callerProof}）`;
                    const directHeader = (from) => `[A2A direct] (task ${taskId}) ${proofClause} ${sanitizeFromClause(from)} (routed to ${team}) sent:`;
                    // #125 P2b: receiver-side fail-closed validation of a cross-host explicit handoff payload BEFORE
                    // idempotency claim, steer, or ledger mutation (prevents forged/tampered handoffs from poisoning taskId).
                    let verifiedHandoff;
                    if (body.handoff !== undefined) {
                        const refuseHandoff = (handoffCode, error) => {
                            recordActivity('in', team, caller === '' ? 'anonymous' : caller, false);
                            const payload = JSON.stringify({
                                error,
                                code: -32000,
                                handoff_code: handoffCode,
                                team,
                                task_id: taskId,
                                task_status: 'TASK_STATE_FAILED',
                                delivered: false,
                                next: wireFaceRefusalNext('handoff'),
                            });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                        };
                        if (!noWait || parseReceipt(message) !== null || body.cancel_task_id !== undefined || body.request_recovery !== undefined) {
                            refuseHandoff('invalid-delegation', 'cross-host handoff requires async wait:false non-receipt delivery');
                            return;
                        }
                        if (cliDeposits.get(mailTeam) !== undefined) {
                            refuseHandoff('cross-host-handoff-unsupported', 'CLI mailbox targets do not accept cross-host task handoff');
                            return;
                        }
                        if (!d.ownPublicKey || !claim.ok || !claim.bound || claim.bodyBound !== true || callerProof !== 'origin-claim' || claim.cli === true || !isRootOriginUrl(claim.callerUrl)) {
                            refuseHandoff('invalid-delegation', 'cross-host handoff requires a body-bound verified OriginClaim from a host card');
                            return;
                        }
                        const senderCardOrg = claim.card.canvasOrg;
                        const shortId = d.id8 ?? shortSessionId;
                        let verifiedRemoteMembers;
                        const rawHandoffCanvas = typeof body.handoff?.canvas === 'string'
                            ? body.handoff.canvas
                            : '';
                        if (rawHandoffCanvas !== '' && d.peerCanvasMembersOf !== undefined) {
                            const localCanvas = parseCanvasTeamName(rawHandoffCanvas);
                            if (localCanvas === undefined || !canvasStore.hasTeam(localCanvas)) {
                                verifiedRemoteMembers = await d.peerCanvasMembersOf(claim.card.publicKey, originOf(claim.callerUrl), rawHandoffCanvas).catch(() => undefined);
                            }
                        }
                        const canvasMembersOf = (canvas) => {
                            const localCanvas = parseCanvasTeamName(canvas);
                            if (localCanvas !== undefined && canvasStore.hasTeam(localCanvas)) {
                                return canvasStore.membersOf(localCanvas).map(ref => splitQualifiedMember(ref)?.handle ?? (ref.includes('/') ? ref : `${config.team}/${shortId(ref)}`));
                            }
                            if (canvas === rawHandoffCanvas && verifiedRemoteMembers !== undefined) {
                                return verifiedRemoteMembers;
                            }
                            if (Array.isArray(senderCardOrg)) {
                                for (const entry of senderCardOrg) {
                                    if (entry.team === canvas && Array.isArray(entry.members)) {
                                        return entry.members
                                            .filter((m) => typeof m === 'string')
                                            .map((ref) => splitQualifiedMember(ref)?.handle ?? ref);
                                    }
                                }
                            }
                            return undefined;
                        };
                        const handoffVerdict = validateWireHandoff(body.handoff, {
                            taskId,
                            caller,
                            targetTeam: team,
                            callback,
                            claimOrigin: originOf(claim.callerUrl),
                            ownPublicKey: d.ownPublicKey,
                            ownHostLabel: session,
                            canvasMembersOf,
                        });
                        if (!handoffVerdict.ok) {
                            refuseHandoff(handoffVerdict.code, handoffVerdict.error);
                            return;
                        }
                        verifiedHandoff = handoffVerdict;
                    }
                    if (refuseIfBudgetExhausted(req, res, team, caller, taskId, taskLedger))
                        return;
                    // Server-side idempotency (P3/B3): one key, one execution inside
                    // the window. Same key + same payload ⇒ replay; different payload
                    // ⇒ hard conflict (both 409). A replay must never re-enter the
                    // target session, no matter how it settles.
                    // A receiver consent may be issued while ordinary CLI proof awaits. Check again in the
                    // same synchronous turn as claiming the original task: either its claim vetoes a grant,
                    // or the existing grant fences this old request before any correspondence/effect.
                    if (!narrow && d.requestRecovery) {
                        try {
                            if (d.requestRecovery.fences(caller, team, message, taskId))
                                throw Error('original request is fenced');
                        }
                        catch {
                            res.writeHead(409, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'original request acquired a recovery fence during verification; reconcile without replay', task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, code: -32000, acceptance: 'unknown', next: wireFaceRefusalNext('recovery-fence') }));
                            return;
                        }
                    }
                    const idemFingerprint = peerPayloadFingerprint({ caller, message, noWait, team });
                    const priorDelivery = taskLedger.deliveryFor(taskId);
                    if (taskLedger.orphanDelivery(taskId) && priorDelivery?.callerKey === (claim.ok ? claim.card.publicKey : undefined) && idempotencyStore.query(taskId, idemFingerprint).found) {
                        const payload = JSON.stringify({ routed: true, delivered: true, team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_DELIVERED', receipt: 'routed', receiverBookkeeping: 'failed', note: ADMITTED_BOOKKEEPING_NOTE });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    if (priorDelivery?.state === 'reserved' && priorDelivery.callerKey === (claim.ok ? claim.card.publicKey : undefined) && idempotencyStore.query(taskId, idemFingerprint).found) {
                        const payload = JSON.stringify({ error: ACCEPTANCE_UNKNOWN_NOTE, acceptance: 'unknown', task_id: taskId, task_status: 'TASK_STATE_FAILED', code: -32000, next: wireFaceRefusalNext('acceptance-unknown') });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    const idemVerdict = idempotencyStore.claim(taskId, idemFingerprint, verifiedHandoff?.tail.at);
                    if (idemVerdict !== 'fresh') {
                        const replay = idemVerdict === 'replay';
                        // p1-mailbox-owes (S33, b): the original caller's same-payload resend of a task an owing deposit still owes
                        // reads as the first answer did — delivered, with the mailbox marker — so a caller whose first answer was lost
                        // books the debt now. Nothing is written again: no second mailbox row, no second inbound row, no second slot.
                        // Anyone else gets the ordinary 409 (the fingerprint binds the caller too; this check holds should that change).
                        const stillOwed = replay && cliDeposits.owes(mailTeam) ? taskLedger.find(taskId) : undefined;
                        if (stillOwed !== undefined && stillOwed.direction === 'inbound' && stillOwed.status === 'pending' && stillOwed.team === addressed && stillOwed.peer === `local:${caller}`) {
                            const payload = JSON.stringify({ routed: true, delivered: true, receipt: 'mailbox', team, task_id: taskId, context_id: stillOwed.contextId ?? contextId, task_status: 'TASK_STATE_DELIVERED', note: `delivered to the mailbox of ${team} — it owes a receipt` });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                            return;
                        }
                        // Conflicts warn (caller key reuse bugs); harmless replays stay silent.
                        if (!replay)
                            logger.warn(`a2a: idempotency CONFLICT on task ${taskId.slice(0, 80)} — same key reused with a different payload (caller bug; never auto-retry)`);
                        const payload = JSON.stringify({
                            error: replay ? 'duplicate task id within the idempotency window' : 'task id reused with a different payload',
                            code: replay ? WIRE_ERROR_REPLAY_REJECTED : WIRE_ERROR_IDEMPOTENCY_CONFLICT,
                            task_id: taskId,
                            replay,
                        });
                        res.writeHead(409, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    if (body.cancel_task_id !== undefined) {
                        const cancelledId = typeof body.cancel_task_id === 'string' ? body.cancel_task_id : '';
                        const original = taskLedger.find(cancelledId), originalClaim = original?.auth?.claim;
                        const allowed = claim.ok && claim.bodyBound === true && callerProof === 'origin-claim' && original?.direction === 'inbound' && original.auth?.caller === caller && originalClaim?.caller === claim.caller && originalClaim.origin === originOf(claim.callerUrl) && taskLedger.deliveryFor(cancelledId)?.callerKey === claim.card.publicKey;
                        if (!allowed) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'cancellation does not match the original authenticated caller', task_status: 'TASK_STATE_FAILED', next: wireFaceRefusalNext('cancel') }));
                            return;
                        }
                        taskLedger.cancel(cancelledId, 'authenticated caller stop notice');
                        let removed = false, steered = false;
                        try {
                            const notification = await cancelQueuedTask(cancelledId, message, caller, original);
                            removed = notification.removed;
                            steered = notification.steered;
                        }
                        catch (error) {
                            logger.warn('a2a: cancellation committed; stop notice was best-effort: %s', String(error));
                        }
                        const payload = JSON.stringify({ routed: true, delivered: true, removed, steered, receipt: 'none', team, task_id: taskId, task_status: 'TASK_STATE_COMPLETED', result: { text: 'cancellation admitted for original task' } });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    if (refuseIfFlooded(caller, message, team, taskId, res))
                        return;
                    // p1-mailbox-owes (S33): a deposit whose card declares it owes receipts is under the per-target cap like a session.
                    if (refuseIfQueueFull(caller, message, team, taskId, (cliDeposits.get(mailTeam) !== undefined && !cliDeposits.owes(mailTeam)) || d.superagentIntake(mailTeam), res))
                        return;
                    // The caller-side receipt correlation: a message shaped as a
                    // receipt resolves the task it echoes, whichever wait semantics
                    // carried it here. Correlation is bookkeeping only — the message
                    // steers on exactly as before.
                    // #114 S4: the settler is this delivery's caller, as proven here. A CLI identity's claim URL
                    // is not a host's origin (its origin is unconstrained), so it never vouches for one (review of PR #140 P1-2).
                    // #139: the claim's card key names the host whatever address spelling it signed with.
                    // The response can race a fast peer receipt. Wait for this exact forwarding birth before judging or acknowledging it.
                    await waitForForwardBirth(message);
                    let refusedSettlement, verdict;
                    const settler = { caller, proof: callerProof, ...settlerClaimFields(claim, originOf), ingress: 'wire' };
                    // #708 review R2: a receipt for a session settles only once it is in that session, as the CLI mailbox path does.
                    // A definite refusal to insert then leaves the caller's task owed and the sender's retained receipt retryable,
                    // never ended on this side while the sender's copy is blocked for good.
                    const deferSessionReceipt = noWait && parseReceipt(message) !== null && cliDeposits.get(mailTeam) === undefined && d.sidebarClaims?.(mailTeam, message) !== true;
                    try {
                        if (!deferSessionReceipt && (parseReceipt(message) === null || cliDeposits.get(mailTeam) === undefined))
                            refusedSettlement = (verdict = settleWithVerdict(message, settler, mailTeam)).refusal;
                    }
                    catch {
                        // A failed receipt settlement did not deliver: keep its fixed transport identity retryable.
                        if (parseReceipt(message) !== null)
                            idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                        // Body end runs outside the webServer guard; a failed commit must not escape or steer.
                        const payload = JSON.stringify({ error: 'task ledger write failed; settlement was not committed', code: -32000, task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, ...(parseReceipt(message) !== null ? { receipt_delivery: 'not-inserted' } : {}) });
                        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // #139 (design §4.4): every answer this delivery gets carries the refusal.
                    if (refusedSettlement !== undefined)
                        withSettlementField(res, refusedSettlement);
                    // #708 R2 (capacity): a deferred session receipt holds a recovery-journal slot before it is inserted, so a
                    // settlement failure after insertion can always be journaled. No free slot: refuse before insertion — the sender
                    // keeps its receipt and retries; nothing is in the session and nothing is settled here.
                    const journalSlot = deferSessionReceipt ? cliDeposits.reserveSessionReceiptSlot() : undefined;
                    if (deferSessionReceipt && journalSlot === undefined) {
                        idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                        logger.warn(`a2a: receipt ${taskId} refused before insertion: the receipt recovery journal is full`);
                        const payload = JSON.stringify({ error: 'receipt recovery journal is full; the receipt was not inserted — keep it and send it again later', code: -32000, task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, receipt_delivery: 'not-inserted' });
                        res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // #708 review R2 (lifetime): the slot belongs to the delivery attempt, not the HTTP connection. A closed response
                    // gives it back only while no cold wake is still able to insert; a pending wake keeps it until its continuation
                    // (deliver, or the wake's failure) ends. A journaled record took it already; release is idempotent.
                    let wakePending = false;
                    if (journalSlot !== undefined)
                        res.once('close', () => { if (!wakePending)
                            journalSlot(); });
                    let deferredSettled = false;
                    /** #708 R2: settle a deferred session receipt; false when it already answered (the ledger write failed). */
                    const settleDeferred = (inserted, session) => {
                        if (!deferSessionReceipt || deferredSettled)
                            return true;
                        deferredSettled = true;
                        try {
                            refusedSettlement = settleAndAnnounce(message, settler, team);
                            if (refusedSettlement !== undefined)
                                withSettlementField(res, refusedSettlement);
                            journalSlot?.();
                            return true;
                        }
                        catch {
                            if (!inserted)
                                idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                            // #708 R2 (post-insertion): the receipt is already in the session, so only the local settlement is owed.
                            // Journal it with the original task's birth; the recovery scan (and a query) finishes that settlement once
                            // storage recovers, and the query answers pending until then. Nothing re-inserts or re-posts the receipt.
                            else if (session !== undefined) {
                                try {
                                    const answered = parseReceipt(message);
                                    const original = taskLedger.find(answered.taskId) ?? taskLedger.archive().find(r => r.taskId === answered.taskId);
                                    const record = { version: 1, transportId: taskId, fingerprint: idemFingerprint, handle: mailTeam, targetKey: `session:${session}`, from: caller, message, settler, ...(original ? { originalBirth: receiptMailboxBirth(original) } : {}), at: Date.now(), phase: 'pending' };
                                    cliDeposits.journalSessionReceipt({ ...record, hash: receiptMailboxHash(record) }, journalSlot);
                                }
                                catch {
                                    logger.warn(`a2a: receipt ${taskId} is in session ${session} but neither its settlement nor its recovery record could be written`);
                                }
                            }
                            const payload = JSON.stringify(inserted
                                ? { error: 'receipt is in the session but local settlement commit failed; reconcile original transport', code: -32011, task_id: taskId, task_status: 'TASK_STATE_FAILED', acceptance: 'unknown' }
                                : { error: 'task ledger write failed; settlement was not committed', code: -32000, task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, receipt_delivery: 'not-inserted' });
                            res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                            return false;
                        }
                    };
                    // A request sent from a page is the person's: its receipt settles above and goes to the page, not to the session
                    // it went out as (owner ruling 2026-11-13: what a person sends from a page must not come back as a message that wakes it).
                    if (verdict !== undefined && d.sidebarReceipt?.(mailTeam, message, settler, verdict) === true) {
                        recordActivity('in', team, caller, true);
                        const note = `received for the page it was asked from, as ${team}`;
                        idempotencyStore.recordOutcome(taskId, { status: 'completed', reply: note, receiptDelivery: refusedSettlement === undefined ? 'delivered' : 'refused' });
                        const payload = JSON.stringify({ routed: true, delivered: true, receipt: 'sidebar', team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_COMPLETED', note });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    // gh#45 CLI mailbox (wire face): a delivery targeting a DEPOSITED
                    // CLI handle never resolves a session and never wakes — it lands
                    // in the deposit's mailbox and answers delivered. Placement here
                    // keeps the idempotency claim (above) exactly as for sessions.
                    const cliRow = cliDeposits.get(mailTeam);
                    if (cliRow !== undefined) {
                        const answered = parseReceipt(message);
                        // #298: only the answering member's own, unrefused receipt is the duplicate of a sync answer.
                        const duplicate = answered !== null && refusedSettlement === undefined && syncAnswered.take(answered.taskId, mailTeam, caller);
                        const thread = { taskId, contextId, proof: callerProof, ...(answered !== null ? { receiptFor: answered.taskId } : {}), ...(answered?.envelope?.disposition !== undefined ? { disposition: answered.envelope.disposition } : {}), ...(admission.ok ? { admission: admission.rule } : {}) };
                        const mailed = `${directHeader(caller)}\n\n${message}`;
                        let commit;
                        if (answered !== null) {
                            const original = taskLedger.find(answered.taskId) ?? taskLedger.archive().find(r => r.taskId === answered.taskId);
                            const receipt = { version: 1, transportId: taskId, fingerprint: idemFingerprint, handle: mailTeam, targetKey: cliDeposits.heldKey(mailTeam), from: caller, message, settler: { caller, proof: callerProof, ...settlerClaimFields(claim, originOf), ingress: 'wire' }, ...(original ? { originalBirth: receiptMailboxBirth(original) } : {}), at: Date.now(), phase: 'pending' };
                            commit = { ...receipt, hash: receiptMailboxHash(receipt) };
                        }
                        let evicted;
                        try {
                            evicted = answered === null ? cliDeposits.mail(mailTeam, caller, mailed, undefined, thread) : cliDeposits.mailReceipt(mailTeam, caller, mailed, thread, duplicate ? 'sync-answered' : undefined, commit);
                        }
                        catch {
                            if (answered !== null)
                                idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                            const payload = JSON.stringify({ error: 'receipt mailbox write failed; original task remains owed', code: -32000, task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, ...(answered !== null ? { receipt_delivery: 'not-inserted' } : {}) });
                            res.writeHead(503, { 'Content-Type': 'application/json' });
                            res.end(payload);
                            return;
                        }
                        if (commit) {
                            try {
                                const kept = cliDeposits.receiptCommitFor(taskId);
                                if (finishMailboxReceipt(kept) === 'refused')
                                    refusedSettlement = { status: 'refused', reason: 'settler-off-chain', task_id: answered.taskId };
                                if (refusedSettlement !== undefined)
                                    withSettlementField(res, refusedSettlement);
                            }
                            catch {
                                const payload = JSON.stringify({ error: 'mailbox receipt is durable but local settlement commit failed; reconcile original transport', code: -32011, task_id: taskId, task_status: 'TASK_STATE_FAILED', acceptance: 'unknown' });
                                res.writeHead(503, { 'Content-Type': 'application/json' });
                                res.end(payload);
                                return;
                            }
                        }
                        // p1-mailbox-owes (D-5): a row the cap pushed out takes its owed inbound row with it (slot freed, counted as evicted).
                        for (const gone of evicted)
                            if (gone.task_id !== undefined)
                                taskLedger.evictInbound(gone.task_id, taskLedger.find(gone.task_id)?.team ?? mailTeam);
                        recordActivity('in', team, caller, true);
                        logger.info(`a2a: cli mailbox delivery for ${mailTeam} (from ${caller}${mailTeam !== team ? `, addressed to ${addressed}` : ''})`);
                        if (answered === null && cliDeposits.owes(mailTeam)) {
                            // p1-mailbox-owes (S33, D-2): delivered, not final — the caller books a debt, this host keeps the owed
                            // inbound row (the per-target cap counts it) and records no outcome, so a resend reads pending.
                            // Preserve the exact return address and both verified keys for a team canvas's reply.
                            const auth = mailTeam !== team && admission.rule === 'remote-ref-cli' &&
                                claim.ok && claim.bound && claim.bodyBound === true && claim.cli !== true &&
                                isRootOriginUrl(claim.callerUrl) && cliProof?.key !== undefined
                                ? buildAuthorization(admission, {
                                    caller, proof: callerProof, ingress: 'wire', target: addressed, receiptTarget: caller,
                                    claim: { caller: claim.caller, origin: cliProof.origin }, carrierUrl: cliProof.origin,
                                    carrierKey: claim.card.publicKey, callerKey: cliProof.key,
                                    allowlistVersion: admittedAt.version, receivedAt: admittedAt.at,
                                }) : undefined;
                            taskLedger.trackInbound(taskId, addressed, caller, contextId === '' ? undefined : contextId, true, briefOf(message), auth);
                            // Design v5 (R5): a sync route to the team answers at once — the team works asynchronously.
                            if (mailTeam !== team) {
                                const teamPayload = JSON.stringify({ routed: true, delivered: true, receipt: 'mailbox', team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_DELIVERED', note: `delivered to the superagent team ${addressed} — it works asynchronously; its result arrives as this task's receipt` });
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(teamPayload) });
                                res.end(teamPayload);
                                return;
                            }
                            const payload = JSON.stringify({ routed: true, delivered: true, receipt: 'mailbox', team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_DELIVERED', note: `delivered to the mailbox of ${team} — it owes a receipt` });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                            return;
                        }
                        const note = `delivered to the mailbox of ${team} — the CLI polls while online`;
                        // gh#112 review: a mailbox delivery is final from this host's
                        // side, so a resend of this id reads `completed`. A receipt the
                        // CLI routes back later still reaches its caller, but does not
                        // replace this outcome (recordOutcome is first-writer-wins).
                        idempotencyStore.recordOutcome(taskId, { status: 'completed', reply: note, ...(answered !== null ? { receiptDelivery: refusedSettlement === undefined ? 'delivered' : 'refused' } : {}) });
                        // p1-context-read: name the conversation the row was mailed under, as every other taken reply does.
                        const payload = JSON.stringify({ routed: true, delivered: true, receipt: 'mailbox', team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_COMPLETED', note });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                        return;
                    }
                    const forwardMiss = async (original) => {
                        // A receipt forwarded from here settles this host's owed row only once the forward went out (3.65, 2026-11-23:
                        // settling first archived the row as completed while the forward was refused not-sent, and the reply was lost).
                        // #282 S2 review P1: forward with the id the caller sent — our own `@fp8` must find no other owner.
                        const result = await d.forwardDirect({ team: typeof body.team === 'string' ? body.team : team, message, caller, taskId, contextId, noWait,
                            auth: buildAuthorization(admission, { caller, proof: callerProof, ...(claim.ok ? { claim: { caller: claim.caller, origin: originOf(claim.callerUrl) } } : {}), ingress: 'wire', allowlistVersion: admittedAt.version, target: team, receiptTarget: caller, receivedAt: admittedAt.at }),
                            localCliProof: claim.ok && claim.cli === true && claim.bound && claim.caller === caller, guarded: req.headers['x-a2a-guard'] !== undefined }).catch((error) => ({ ok: false, error: `forwarding unavailable: ${String(error)}`, code: -32000, task_id: taskId }));
                        const failure = result.ok ? '' : result.acceptance === 'unknown' ? ACCEPTANCE_UNKNOWN_NOTE : await d.diagnoseCanvas(team, original + ' — ' + result.error, claim.ok && claim.cli === true && claim.bound && claim.caller === caller ? caller : undefined);
                        if (result.ok && result.settlementRefused !== true) {
                            if (!settleDeferred(true))
                                return;
                        }
                        // Not settled: the deferred receipt's journal slot is not needed (release is idempotent).
                        else
                            journalSlot?.();
                        // A forward refused before anything left this host (not-sent) frees the receipt's own transport id, so the same
                        // receipt can be sent again once the cause is fixed; recording it failed made every resend a replay the CLI reads as gone.
                        if (!result.ok && result.code !== -32005 && result.acceptance !== 'unknown' && result.delivery === 'not-sent' && parseReceipt(message) !== null)
                            idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                        else if (!result.ok && result.code !== -32005 && result.acceptance !== 'unknown')
                            idempotencyStore.recordOutcome(taskId, { status: 'failed', error: failure, ...(result.delivery === 'not-sent' ? { delivery: 'not-sent' } : {}) });
                        else if (result.ok && result.task_status === 'TASK_STATE_COMPLETED')
                            idempotencyStore.recordOutcome(taskId, { status: 'completed', reply: result.reply });
                        const payload = JSON.stringify(result.ok ? { routed: true, ...(result.task_status === 'TASK_STATE_DELIVERED' ? { delivered: true } : { result: { text: result.reply } }), team, task_id: taskId, context_id: contextId, task_status: result.task_status, acceptance: result.acceptance, consumed: result.consumed, bridge: result.bridge, receipt: result.receipt, ...(result.receiverBookkeeping === 'failed' ? { receiverBookkeeping: 'failed', note: ADMITTED_BOOKKEEPING_NOTE } : {}), forwarded: true } : { acceptance: result.acceptance, ...(result.delivery === 'not-sent' ? { delivery: 'not-sent' } : {}), error: failure, code: result.code ?? -32000, receipt: result.receipt, task_id: taskId, team, task_status: result.code === -32005 ? 'TASK_STATE_DELIVERED' : 'TASK_STATE_FAILED', ...(result.next !== undefined ? { next: result.next } : {}), ...(!result.ok && result.acceptance !== 'unknown' && result.refusal !== undefined ? { refusal: result.refusal } : {}), ...(!result.ok && result.acceptance !== 'unknown' && result.capacityRefusals !== undefined ? { capacityRefusals: result.capacityRefusals } : {}) });
                        // #298: only a reply the peer itself declares final (`reply_final`; never a host placeholder, review of
                        // #305 F3), handed to the CLI in full, marks that member's later receipt a duplicate — never a delivered,
                        // mailbox or bridge shape (F1), and never when the CLI gave up and closed the socket ('finish' does not fire).
                        const answeredBy = result.ok ? result.deliveredTo : undefined;
                        if (!noWait && result.ok && result.replyFinal === true && result.task_status === 'TASK_STATE_COMPLETED' && result.receipt === undefined && result.bridge === undefined && answeredBy !== undefined
                            && claim.ok && claim.cli === true && claim.bound && claim.caller === caller && cliDeposits.get(caller) !== undefined)
                            res.once('finish', () => syncAnswered.note(taskId, caller, answeredBy));
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                    };
                    // wait:false delivers without the final-reply hold: steer resolves
                    // synchronously inside routeIntoAgentFor, so by the time the agent
                    // lookup settles the message is already in — answer delivered and
                    // let the receipt contract carry the reply.
                    if (noWait) {
                        // gh#112 review P1: a no-wait refusal AFTER the idempotency
                        // claim records its failed outcome — otherwise a resend of the
                        // same id reads `pending` from /a2a/query forever and the
                        // caller is told an undelivered message already landed.
                        const refuseNoWait = (error, activity = true, refusal) => {
                            if (activity)
                                recordActivity('in', team, caller, false);
                            if (deferSessionReceipt && !deferredSettled) {
                                // #708 R2: nothing was inserted and nothing settled — the sender may resend this exact transport later.
                                idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                                const payload = JSON.stringify({ error, code: -32000, team, task_id: taskId, task_status: 'TASK_STATE_FAILED', delivered: false, receipt_delivery: 'not-inserted', ...(refusal ? { refusal } : {}) });
                                res.writeHead(503, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                                res.end(payload);
                                return;
                            }
                            idempotencyStore.recordOutcome(taskId, { status: 'failed', error });
                            const payload = JSON.stringify({ error, code: -32000, team, task_id: taskId, task_status: 'TASK_STATE_FAILED', ...(refusal ? { refusal } : {}) });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                        };
                        // Issue #41 companion fix: the no-wait inbound branch resolved
                        // only bare session teams — a canvas team delivery (wait:false)
                        // fell through to the cold tier and answered a bogus
                        // no-match although a live member existed. Same resolution as
                        // the waiting face (routeIntoAgent), and likewise NO initiator
                        // skip: the wire face delivers faithfully to the first live
                        // member, whoever the caller is.
                        const agent = resolveAgentForTeam(team) ?? canvasLiveAgent(parseCanvasTeamName(team));
                        const wake = agent !== undefined ? undefined : wakeColdTeam(team);
                        const deliver = async (target) => {
                            try {
                                await deliverInto(target);
                            }
                            finally {
                                journalSlot?.();
                            }
                        };
                        // #1477 L8 A (#1599 review B1): read the switch again where the request is taken in, in the same step as its
                        // steer and row; a refusal here gives the task id back, so the task can be sent again once the switch is on.
                        const relayClosed = () => {
                            if (!(claim.ok && claim.relay !== undefined && d.relayAdmissionOpen?.() === false))
                                return false;
                            idempotencyStore.releaseUncompleted(taskId, idemFingerprint);
                            refuseUnverified('relay-hop');
                            return true;
                        };
                        const deliverInto = async (target) => {
                            if (relayClosed())
                                return;
                            const from = caller === '' ? 'an unknown node' : caller;
                            const memberRefusal = d.memberAcceptRefusal?.(String(target.id));
                            if (memberRefusal !== undefined) {
                                refuseNoWait(memberRefusal);
                                return;
                            }
                            if (verifiedHandoff !== undefined && sessionTeamOf(target) !== verifiedHandoff.tail.to) {
                                refuseNoWait(`cross-host handoff target "${verifiedHandoff.tail.to}" resolved to unexpected session "${sessionTeamOf(target)}"`);
                                return;
                            }
                            // The receipt target: the caller's callback address when it
                            // supplied one (a session node team — wake-on-route covers a
                            // cold one), else the caller label as before.
                            const receiptTarget = verifiedHandoff !== undefined
                                ? verifiedHandoff.handoff.receipt_target
                                : callback !== '' ? callback : from;
                            // gh#112 review: only a failed steer is a refusal. Once the
                            // message is in the session, a failure in the bookkeeping that
                            // follows must not record `failed` (a resend would read
                            // "already ran and failed" and invite a second execution).
                            let steered = false;
                            try {
                                // The receipt header carries the task id: the target echoes
                                // it verbatim in "[A2A receipt] task <id> ...", closing the
                                // correlation loop with the caller's own route result.
                                // F1' (consumed-probe prior-running): capture the pre-steer
                                // status first — a target that was already running (its own
                                // turn / a brand-new session's activation window) reads
                                // `running` after the steer whether or not our wake was
                                // latched, so the post-steer read alone would answer a false
                                // consumed:true and strand the message.
                                const runningBeforeSteer = probeConsumption(target, taskId);
                                // #114 S5: the receipt's consumption search starts here, so an
                                // older steer of a reused id in the history never anchors it.
                                const steerFloor = eventCountOf(target);
                                const deliveredReceipt = parseReceipt(message) !== null;
                                // gh#141: a receipt is answered by nobody — its steer asks for no receipt back.
                                const receiptRequest = deliveredReceipt ? '' : `\n\n(When done, route your outcome back with one call — a2a_route { team: "${receiptTarget}", message: "[A2A receipt] task ${taskId} <one-line outcome>" }.)`;
                                if (narrow) {
                                    if (!d.requestRecovery)
                                        throw Error('recovery unavailable');
                                    const fresh = await d.requestRecovery.inspect(body.request_recovery, { caller, hostKey: claim.ok ? claim.card.publicKey : '', home: claim.ok ? originOf(claim.callerUrl) : '', team, message, taskId, contextId, noWait, callback });
                                    if (relayClosed())
                                        return;
                                    if (fresh.binding.requestId !== narrow.binding.requestId || String(target.id) !== fresh.binding.receiverSession)
                                        throw Error('fixed recovery receiver changed');
                                    if (refuseIfQueueFull(caller, message, team, taskId, false, res))
                                        return;
                                    const auth = buildAuthorization(admission, { caller, proof: 'origin-claim', claim: { caller: claim.ok ? claim.caller : '', origin: fresh.binding.senderHome }, carrierUrl: fresh.binding.senderHome, ...(fresh.binding.caller === caller ? { callerKey: fresh.binding.cliKey } : {}), ingress: 'wire', allowlistVersion: admittedAt.version, target: team, receiptTarget, receivedAt: admittedAt.at });
                                    // Receiver debt is reliable before consuming consent or calling Agent.followup.
                                    taskLedger.trackInbound(taskId, team, receiptTarget, contextId, true, briefOf(message), auth, undefined, String(target.id), false);
                                    d.requestRecovery.consume(body.request_recovery, fresh.claim, target);
                                }
                                const relay = () => followupRelay(target, `${directHeader(from)}\n\n${message}${receiptRequest}`, from === 'an unknown node' ? undefined : from, undefined, taskId, claim.ok ? claim.card.publicKey : undefined, !deliveredReceipt);
                                const acceptance = d.keepTaskBody === undefined ? relay() : d.keepTaskBody(taskId, target, from, message, team, callerProof, relay);
                                steered = true;
                                if (deliveredReceipt && !settleDeferred(true, String(target.id)))
                                    return;
                                if (deliveredReceipt && acceptance !== 'inserted' && ['enqueued', 'claimed'].includes(taskLedger.deliveryFor(taskId)?.state ?? ''))
                                    idempotencyStore.recordOutcome(taskId, { status: 'completed', reply: 'receipt delivered', receiptDelivery: refusedSettlement === undefined ? 'delivered' : 'refused' });
                                recordActivity('in', team, caller, true);
                                // v0.5.23 (async-stall): "delivered" only proves the steer call
                                // returned — not that a turn started. An idle-phase steer wakes
                                // the driver, but a maintenance/abort window latches the wake for
                                // replay that may never fire (defect t-mt6nd0sq-hxuhj6: seven
                                // delivered:true routes with zero log growth). Probe the driver
                                // shortly after: running means the message is being consumed;
                                // still-idle means the wake was latched or dropped — surface that
                                // honestly and arm a delayed nudge retry below.
                                // F1': a prior-running target never trusts the single
                                // post-steer read — answer consumed:false conservatively and
                                // arm the nudge (a false negative costs one harmless nudge; a
                                // false positive strands the delivered message).
                                // F2' (receipt-settlement): the delivery is born into the
                                // ledger — an inbound row owes a receipt only this node can
                                // produce, and before this row existed the nudge's isPending
                                // gate no-op'd for exactly the deliveries that stall (08-30:
                                // zero ledger records for latched activations). Arming is
                                // unconditional now; settlement evidence disarms in the
                                // callback.
                                const consumedProbe = acceptance === 'inserted' ? false : taskLedger.deliveryFor(taskId)?.state === 'claimed';
                                // F5 (settlement integrity): the debt gate — a process-label
                                // caller cannot receive receipts, so this delivery is born
                                // fire-and-forget (receiptExpected:false, answered as
                                // receipt:"none") instead of manufacturing a debt nobody can
                                // settle. The row itself stays: stall visibility and the
                                // nudge still apply to the TARGET side.
                                const receiptExpectation = receiptExpectationOf(receiptTarget);
                                // #114 S2: the row is born with its immutable authorization record.
                                const handoffOrigin = verifiedHandoff !== undefined && claim.ok
                                    ? verifiedHandoff.handoff.receipt_origin ?? originOf(claim.callerUrl)
                                    : undefined;
                                const auth = buildAuthorization(admission, {
                                    caller,
                                    proof: callerProof,
                                    ...(claim.ok ? { claim: { caller: claim.caller, origin: handoffOrigin ?? originOf(claim.callerUrl) } } : {}),
                                    ...(handoffOrigin !== undefined ? { carrierUrl: handoffOrigin } : (admission.rule === 'remote-ref-cli' || admission.rule === 'request-recovery') && claim.ok ? { carrierUrl: originOf(claim.callerUrl) } : {}), ...(narrow && narrow.binding.caller === caller ? { callerKey: narrow.binding.cliKey } : CLI_HANDLE_RE.test(caller) && (cliProof?.key || claim.ok && claim.cli === true) ? { callerKey: cliProof?.key ?? (claim.ok ? claim.card.publicKey : '') } : {}),
                                    ingress: 'wire',
                                    allowlistVersion: admittedAt.version,
                                    target: verifiedHandoff !== undefined ? verifiedHandoff.handoff.canvas : team,
                                    receiptTarget,
                                    receivedAt: admittedAt.at,
                                    // Audit only: a cold session's activation window also reads as running.
                                    targetBusy: runningBeforeSteer,
                                });
                                // #139: the member that actually received it answers for a canvas or bare-zone team.
                                const deliveredTo = sessionTeamOf(target);
                                // gh#141: a receipt owes no receipt — it is settlement traffic,
                                // recorded on the row it settled. Booking it would leave a debt
                                // nothing can pay, and a nudge chasing an answer nobody owes.
                                if (!deliveredReceipt) {
                                    if (verifiedHandoff !== undefined) {
                                        const hostBDelegations = Object.freeze(verifiedHandoff.handoff.delegations.map((hop, idx, arr) => idx === arr.length - 1 ? Object.freeze({ ...hop, toSessionId: String(target.id) }) : hop));
                                        taskLedger.trackInbound(taskId, verifiedHandoff.handoff.canvas, receiptTarget, contextId === '' ? undefined : contextId, receiptExpectation !== 'process-label', briefOf(message), auth, verifiedHandoff.handoff.delivered_to, undefined, consumedProbe, hostBDelegations);
                                    }
                                    else {
                                        taskLedger.trackInbound(taskId, team, receiptTarget, contextId === '' ? undefined : contextId, receiptExpectation !== 'process-label', briefOf(message), auth, deliveredTo === team ? undefined : deliveredTo, String(target.id), consumedProbe, undefined, relayGrantId);
                                    }
                                    if (acceptance !== 'inserted')
                                        armReceiptAutosend(target, taskId, receiptTarget, message, steerFloor);
                                    if (acceptance !== 'inserted')
                                        armAsyncNudge(target, team, taskId, config.asyncNudgeDelayMs);
                                }
                                if (narrow) {
                                    const delivery = taskLedger.deliveryFor(taskId);
                                    if (acceptance === 'inserted' || !delivery || !['enqueued', 'claimed'].includes(delivery.state))
                                        throw new FollowupAcceptanceUnknown();
                                    d.requestRecovery.confirm(narrow.binding);
                                }
                                const payload = JSON.stringify({
                                    ...(narrow ? { recovery_delivery: 'accepted' } : {}),
                                    ...(verifiedHandoff !== undefined ? { handoff_accepted: true } : {}),
                                    routed: true,
                                    delivered: true,
                                    team,
                                    session,
                                    task_id: taskId,
                                    context_id: contextId,
                                    task_status: 'TASK_STATE_DELIVERED',
                                    artifacts: [],
                                    ...(acceptance === 'inserted' ? { acceptance, note: ACCEPTANCE_INSERTED_NOTE } : {}),
                                    consumed: consumedProbe,
                                    ...(req.headers['x-a2a-guard'] !== undefined ? { delivered_to: deliveredTo } : {}),
                                    receipt: receiptExpectation === 'process-label' || deliveredReceipt ? 'none' : 'routed',
                                });
                                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                                res.end(payload);
                            }
                            catch (error) {
                                if (error instanceof FollowupAcceptanceUnknown) {
                                    const payload = JSON.stringify({ error: ACCEPTANCE_UNKNOWN_NOTE, acceptance: 'unknown', task_id: taskId, team, task_status: 'TASK_STATE_FAILED', code: -32000 });
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                                    res.end(payload);
                                    return;
                                }
                                if (error instanceof AdmittedBookkeepingError)
                                    steered = true;
                                // #713 A2: reserve refused before enqueue (steered stays false): typed, this occurrence not sent.
                                const refusal = steered ? undefined : capacityRefusalOf(error);
                                if (refusal) {
                                    refuseNoWait(capacityRefusalNote(refusal), true, refusal);
                                    return;
                                }
                                if (!steered) {
                                    refuseNoWait(`The DSH session rejected the message: ${String(error)}`);
                                    return;
                                }
                                if (!(error instanceof AdmittedBookkeepingError))
                                    taskLedger.noteAdmittedBookkeepingFailure(error);
                                logger.warn('a2a: admitted task bookkeeping failed; reconcile original delivery');
                                if (!res.headersSent) {
                                    // The member has it: a hand-over is not taken back for this, or two would hold the task.
                                    const payload = JSON.stringify({ ...(verifiedHandoff !== undefined ? { handoff_accepted: true } : {}), routed: true, delivered: true, team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_DELIVERED', artifacts: [], consumed: false, receipt: 'routed', receiverBookkeeping: 'failed', note: ADMITTED_BOOKKEEPING_NOTE });
                                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                                    res.end(payload);
                                }
                            }
                        };
                        if (agent !== undefined) {
                            await deliver(agent);
                            return;
                        }
                        if (wake?.kind === 'flight') {
                            wakePending = true;
                            await wake.flight.then(deliver, (error) => {
                                journalSlot?.();
                                refuseNoWait(error instanceof WakeBlockedError
                                    ? wakeRefusalText(error.reason, error.message)
                                    : `waking the session for team "${team}" failed: ${String(error)}`);
                            });
                            return;
                        }
                        {
                            const standardMiss = async () => {
                                if (team === config.team) {
                                    const live = liveAgent();
                                    if (live !== undefined) {
                                        // Self-route refusal (mirrors the sync face): a caller
                                        // naming the very agent the fallback resolves to must
                                        // get an honest failure, never its own dispatch echoed
                                        // home plus an auto-receipt for work nobody did.
                                        if (callerIsAgent(live, caller)) {
                                            refuseNoWait(selfRouteText(team));
                                            return;
                                        }
                                        await deliver(live);
                                        return;
                                    }
                                }
                                if (wake?.kind === 'no-match' && verifiedHandoff === undefined) {
                                    await forwardMiss(noColdMatchText(team));
                                    return;
                                }
                                refuseNoWait(wake?.kind === 'blocked' ? wake.detail : wake?.kind === 'no-face' ? noWakeFaceText(team) : wake?.kind === 'archived' ? archivedColdMatchText(team) : noColdMatchText(team), false);
                            };
                            await standardMiss();
                        }
                        return;
                    }
                    let syncTarget;
                    // A forwarded synchronous delivery still owes its automatic receipt after the HTTP waiter expires.
                    const syncSteered = req.headers['x-a2a-guard'] === undefined || parseReceipt(message) !== null ? undefined : (target, floor, acceptance) => {
                        syncTarget = sessionTeamOf(target);
                        const receiptTarget = callback !== '' ? callback : caller;
                        const auth = buildAuthorization(admission, { caller, proof: callerProof, ...(claim.ok ? { claim: { caller: claim.caller, origin: originOf(claim.callerUrl) } } : {}), ...((admission.rule === 'remote-ref-cli' || admission.rule === 'request-recovery') && claim.ok ? { carrierUrl: originOf(claim.callerUrl) } : {}), ...(narrow && narrow.binding.caller === caller ? { callerKey: narrow.binding.cliKey } : CLI_HANDLE_RE.test(caller) && (cliProof?.key || claim.ok && claim.cli === true) ? { callerKey: cliProof?.key ?? (claim.ok ? claim.card.publicKey : '') } : {}), ingress: 'wire', allowlistVersion: admittedAt.version, target: team, receiptTarget, receivedAt: admittedAt.at });
                        try {
                            taskLedger.trackInbound(taskId, team, receiptTarget, contextId, receiptExpectationOf(receiptTarget) !== 'process-label', briefOf(message), auth, syncTarget === team ? undefined : syncTarget, String(target.id), acceptance === 'inserted' ? false : taskLedger.deliveryFor(taskId)?.state === 'claimed');
                        }
                        catch (error) {
                            taskLedger.noteAdmittedBookkeepingFailure(error);
                            throw new AdmittedBookkeepingError(error);
                        }
                        if (acceptance !== 'inserted')
                            armReceiptAutosend(target, taskId, receiptTarget, message, floor);
                    };
                    await routeIntoAgent(team, message, caller, taskId, proofClause, directHeader, undefined, syncSteered, claim.ok ? claim.card.publicKey : undefined, callerProof).then(async (outcome) => {
                        if (outcome.ok && outcome.receiverBookkeeping === 'failed') {
                            const payload = JSON.stringify({ routed: true, delivered: true, team, task_id: taskId, context_id: contextId, task_status: 'TASK_STATE_DELIVERED', receipt: 'routed', receiverBookkeeping: 'failed', note: ADMITTED_BOOKKEEPING_NOTE });
                            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                            res.end(payload);
                            return;
                        }
                        if (!outcome.ok && outcome.localMiss) {
                            await forwardMiss(outcome.error);
                            return;
                        }
                        recordActivity('in', team, caller, outcome.ok);
                        // W7 slice-2 hook 1: record the settled outcome on the claim row.
                        // Ruling: a non-COMPLETED status (TASK_STATE_DELIVERED — the
                        // bridge-round deadline placeholder, ABORTED_WAIT likewise) is
                        // NOT a settled outcome, and neither is a host-authored
                        // placeholder on the reply channel (flush timeout, dead session)
                        // — the row stays pending, because an adopted replay must never
                        // settle a node on placeholder text (the exact hazard W7 gap B
                        // closed, barred from resurrecting through the outcome ledger).
                        if (taskId !== '') {
                            if (!outcome.ok && outcome.acceptance !== 'unknown') {
                                idempotencyStore.recordOutcome(taskId, { status: 'failed', error: outcome.error });
                            }
                            else if (!outcome.ok || outcome.placeholder === true) {
                                // placeholder prose never enters the ledger
                            }
                            else if (outcome.status === undefined || outcome.status === 'TASK_STATE_COMPLETED') {
                                idempotencyStore.recordOutcome(taskId, { status: 'completed', reply: outcome.reply });
                            }
                            else if (outcome.status === 'TASK_STATE_REJECTED') {
                                // Its caller may have stopped waiting by now, and asks for the outcome later.
                                idempotencyStore.recordOutcome(taskId, { status: 'failed', error: outcome.reply });
                            }
                        }
                        const final = outcome.ok && outcome.ownTurn === true && outcome.placeholder !== true && (outcome.status ?? 'TASK_STATE_COMPLETED') === 'TASK_STATE_COMPLETED';
                        if (final)
                            d.answered?.(taskId, outcome.reply);
                        const payload = outcome.ok
                            ? JSON.stringify({
                                routed: true,
                                team,
                                session,
                                ...(outcome.acceptance === 'inserted' ? { acceptance: 'inserted', delivered: true, note: ACCEPTANCE_INSERTED_NOTE, consumed: false } : {}),
                                result: { text: outcome.reply },
                                ...(syncTarget !== undefined ? { delivered_to: syncTarget } : {}),
                                // #298: a positive, cross-host statement that this text is the member's own final reply — the turn
                                // that read this task's steer (`ownTurn`), never a placeholder or another turn (#305 F3/F4).
                                ...(final ? { reply_final: true } : {}),
                                task_id: taskId,
                                context_id: contextId,
                                task_status: outcome.placeholder === true || (outcome.ownTurn !== true && outcome.status === undefined) ? 'TASK_STATE_DELIVERED' : outcome.status ?? 'TASK_STATE_COMPLETED',
                                ...(outcome.placeholder === true || outcome.ownTurn !== true ? { receipt: syncTarget === undefined ? 'none' : 'routed' } : {}),
                                artifacts: [],
                            })
                            : JSON.stringify({ ...(outcome.acceptance === 'unknown' ? { acceptance: 'unknown' } : {}), error: outcome.error, code: -32000, team, task_id: taskId, task_status: 'TASK_STATE_FAILED', ...(outcome.refusal ? { refusal: outcome.refusal } : {}) });
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
                        res.end(payload);
                    });
                })().catch(error => {
                    // EventEmitter ignores promises returned from body-end callbacks. Own this boundary.
                    logger.warn('a2a: direct request callback failed: %s', thrown(error));
                    if (!res.headersSent) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: 'direct request failed before confirmation', code: -32000, task_status: 'TASK_STATE_FAILED', acceptance: 'unknown' }));
                    }
                    else if (!res.writableEnded)
                        res.destroy(); // An answer broken off is not to look like a whole one.
                });
            });
        },
    }), 'a2a: direct route endpoint');
}
