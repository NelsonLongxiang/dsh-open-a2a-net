import { browserOwnerProof, keepControlRefusal } from "../superagent/host/owner-proof.js";
import { builderBodyAction, scopeRefusal } from "../superagent/host/owner-delegate-scope.js";
import { builderSessions, orgInventory } from "../superagent/host/builder-tools.js";
import { buildBlueprintView, buildBuilderDelegateMessage, buildThreadView, evaluateBlueprintValidity, validateBlueprintReviewInput, validateBlueprintWithdrawInput, validateBuilderAnswerInput, validateBuilderRequestInput, } from "../superagent/host/builder-requests.js";
import { buildPlanView, isValidBuilderPlanId } from "../superagent/host/builder-plan.js";
import { parseHypotheticalAuthorization, previewStandingAuthorization } from "../superagent/host/standing-preview.js";
import { registerFace } from "./route-policy.js";
const BUILDER_BODY_MAX_BYTES = 100_000;
/**
 * #282 S1: map a builder-face refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export function builderRefusalNext(code) {
    switch (code) {
        case 'method':
            return 'send GET /__dsh_a2a/superagent/builder?view=inventory|builders|thread|blueprint|plan or POST with action request|answer|review|withdraw';
        case 'read-only':
            return 'use GET /__dsh_a2a/superagent/builder?view=inventory or ?view=builders (or enable builder request handling on this host)';
        case 'owner-auth-unavailable':
            return 'restore or upgrade the host DSH browser owner auth service, then retry';
        case 'owner-delegate':
            return 'pass a valid owner delegate token (or retry as the logged-in DSH browser owner) and ensure delegate audit storage is writable';
        case 'owner-delegate-scope':
            return 'use an owner-delegate token whose scope allows this builder action, or retry from a logged-in DSH browser owner session';
        case 'on-behalf-of':
            return 'pass a valid on-behalf-of header containing both id and name, then retry';
        case 'owner-proof':
            return 'retry from a logged-in DSH browser owner session (or configure an authorized owner delegate token)';
        case 'view':
            return 'pass view=inventory, view=builders, view=thread, view=blueprint, or view=plan';
        case 'id':
            return 'pass a non-empty id parameter and retry';
        case 'unavailable':
            return 'ensure builder request threads, blueprint review, and the host staffing executor are enabled and ready, then retry';
        case 'no-thread':
            return 'check the thread id or start a new thread via POST { action: "request", builder, scene, text }';
        case 'no-blueprint':
            return 'run GET /__dsh_a2a/superagent/builder?view=inventory to list current blueprint ids and retry';
        case 'action':
            return 'pass action: "request", "answer", "review", or "withdraw" in the JSON body';
        case 'builder':
            return 'run GET /__dsh_a2a/superagent/builder?view=builders and pass a live builder session id';
        case 'scene':
            return 'pass a non-empty scene summary within the allowed character limit and retry';
        case 'text':
            return 'pass non-empty request or answer text within the allowed character limit and retry';
        case 'plan':
            return 'pass plan matching /^[A-Za-z0-9._:-]{1,64}$/ (or omit plan) and retry';
        case 'blueprint':
            return 'run GET /__dsh_a2a/superagent/builder?view=inventory and pass a valid blueprint id';
        case 'sha256':
            return 'fetch GET /__dsh_a2a/superagent/builder?view=blueprint&id=<id> and pass its 64-character lowercase hex sha256';
        case 'verdict':
            return 'pass verdict: "pass", "changes", or "reject" and retry';
        case 'notes':
            return 'pass notes as a string within the allowed character limit (or omit notes) and retry';
        case 'reason':
            return 'pass reason as a string within the allowed character limit (or omit reason) and retry';
        case 'not-builder':
            return 'run GET /__dsh_a2a/superagent/builder?view=builders and target a live team builder session';
        case 'audit-unavailable':
            return 'check host delegate audit storage permissions and disk space, then retry';
        case 'not-awaiting':
            return 'inspect GET /__dsh_a2a/superagent/builder?view=blueprint&id=<id> — only blueprints in state "awaiting" can be reviewed or withdrawn';
        case 'hash-mismatch':
            return 'fetch GET /__dsh_a2a/superagent/builder?view=blueprint&id=<id> and retry with the returned currentSha256';
        case 'expired':
            return 'ask the team builder to draft a fresh blueprint via POST { action: "request" | "answer" }';
        case 'stale-rules':
            return 'ask the team builder to re-draft the blueprint against the current team rules';
        case 'not-requester':
            return 'have the original requester delegate (or the DSH browser owner) withdraw this blueprint';
        case 'unknown':
            return 'run GET /__dsh_a2a/superagent/builder?view=inventory to verify the blueprint id still exists on this host, then retry';
        case 'not-live':
            return 'run GET /__dsh_a2a/superagent/builder?view=builders to confirm the builder session is loaded and live, then retry';
        case 'deliver-failed':
            return 'check builder session health via GET /__dsh_a2a/superagent/builder?view=builders and retry delivery';
        case 'internal-error':
            return "read why in the host log ('control route failed'), then retry";
        default:
            return 'inspect the error above and retry with valid builder face parameters';
    }
}
/**
 * Register the builder face.
 * @param server - the host's web server.
 * @param d - what the face needs.
 */
export function registerBuilderFace(server, d) {
    d.ctx.effect(() => registerFace(server, {
        kind: 'exact',
        path: '/__dsh_a2a/superagent/builder',
        handler: d.controlRoute((req, res) => {
            const send = (status, value) => { const payload = JSON.stringify(value); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }); res.end(payload); };
            const refuse = (status, code, error, extra) => {
                send(status, { ok: false, code, error, next: builderRefusalNext(code), ...(extra ?? {}) });
            };
            // What throws once a builder was waited for is past the control route's own guard: it is logged and answered as there.
            const failed = (error) => { d.ctx.logger('a2a').warn('control route failed: %s', String(error)); if (!res.headersSent)
                refuse(500, 'internal-error', 'internal error'); };
            if (req.method !== 'GET' && req.method !== 'POST') {
                refuse(405, 'method', 'method must be GET or POST');
                return;
            }
            let connection;
            try {
                connection = d.ctx.get('connection');
            }
            catch { /* refused below */ }
            if (req.method === 'GET') {
                const proof = browserOwnerProof(connection, req);
                if (!proof.ok) {
                    send(proof.status, { ...proof, next: builderRefusalNext(proof.code) });
                    return;
                }
                const params = new URL(req.url ?? '/', 'http://x').searchParams;
                const view = params.get('view') ?? 'inventory';
                if (view === 'inventory') {
                    send(200, { ok: true, ...orgInventory(d.inventory()) });
                    return;
                }
                if (view === 'builders') {
                    const inventory = d.inventory();
                    const roster = d.roster();
                    const seen = new Map(roster.map(row => [row.id, row.seenAt]));
                    send(200, { ok: true, builders: builderSessions({ sessions: roster, isBuilder: () => true, nameOf: inventory.nameOf, staffing: inventory.staffing }).map(row => ({ ...row, ...(seen.get(row.session) !== undefined ? { seenAt: seen.get(row.session) } : {}) })) });
                    return;
                }
                if (view === 'thread') {
                    if (d.requests === undefined) {
                        refuse(404, 'unavailable', 'builder request threads are not enabled on this host');
                        return;
                    }
                    const id = (params.get('id') ?? '').trim();
                    if (id === '') {
                        refuse(400, 'id', 'id is required');
                        return;
                    }
                    const thread = d.requests.store.get(id);
                    if (thread === undefined) {
                        refuse(404, 'no-thread', `no builder request thread ${id}`);
                        return;
                    }
                    const { awaken, eventsOf, statusOf } = d.requests;
                    const answer = () => {
                        const inventory = d.inventory();
                        send(200, {
                            ok: true,
                            thread: buildThreadView(thread, eventsOf(thread.builder), inventory.staffing, statusOf(thread.builder)),
                        });
                    };
                    Promise.resolve(awaken?.(thread.builder)).then(answer).catch(failed);
                    return;
                }
                if (view === 'blueprint') {
                    if (d.blueprints === undefined) {
                        refuse(404, 'unavailable', 'blueprint review view is not enabled on this host');
                        return;
                    }
                    const id = (params.get('id') ?? '').trim();
                    if (id === '') {
                        refuse(400, 'id', 'id is required');
                        return;
                    }
                    const entry = d.blueprints.getEntry(id);
                    if (entry === undefined) {
                        refuse(404, 'no-blueprint', `no blueprint ${id}`);
                        return;
                    }
                    const nowMs = d.blueprints.now?.() ?? Date.now();
                    const p0Card = d.blueprints.cardOf?.(entry.id);
                    send(200, {
                        ok: true,
                        blueprint: buildBlueprintView(entry, {
                            teamRules: d.blueprints.teamRules,
                            ...(d.blueprints.diffContext !== undefined ? { diffContext: d.blueprints.diffContext() } : {}),
                            ruleRevision: d.blueprints.ruleRevision,
                            review: d.requests?.store.reviewOf(entry.id),
                            thread: d.requests?.store.boundThreadForBlueprint(entry.id, entry.by.session),
                            nowMs,
                        }),
                        ...(p0Card !== undefined ? { p0Card } : {}),
                    });
                    return;
                }
                if (view === 'plan') {
                    if (d.requests === undefined || d.blueprints?.listEntries === undefined) {
                        refuse(404, 'unavailable', 'builder plan view is not enabled on this host');
                        return;
                    }
                    const id = (params.get('id') ?? '').trim();
                    if (id === '') {
                        refuse(400, 'id', 'id is required');
                        return;
                    }
                    if (!isValidBuilderPlanId(id)) {
                        refuse(400, 'plan', 'plan must match /^[A-Za-z0-9._:-]{1,64}$/');
                        return;
                    }
                    const store = d.requests.store;
                    const nowMs = d.blueprints.now?.() ?? Date.now();
                    send(200, {
                        ok: true,
                        plan: buildPlanView({
                            planId: id,
                            threads: store.list(),
                            entries: d.blueprints.listEntries(),
                            boundThreadForBlueprint: (bpId, session) => store.boundThreadForBlueprint(bpId, session),
                            reviewOf: bpId => store.reviewOf(bpId),
                            ruleRevision: d.blueprints.ruleRevision,
                            cardOf: d.blueprints.cardOf,
                            nowMs,
                        }),
                    });
                    return;
                }
                if (view === 'standing-preview') {
                    // #852 B0: same visibility as the blueprint view; reads only, so it writes no record, takes no quota and runs nothing.
                    if (d.blueprints === undefined) {
                        refuse(404, 'unavailable', 'blueprint review view is not enabled on this host');
                        return;
                    }
                    const id = (params.get('id') ?? '').trim();
                    if (id === '') {
                        refuse(400, 'id', 'id is required');
                        return;
                    }
                    const entry = d.blueprints.getEntry(id);
                    if (entry === undefined) {
                        refuse(404, 'no-blueprint', `no blueprint ${id}`);
                        return;
                    }
                    const authorization = parseHypotheticalAuthorization(params.get('authorization'));
                    const identity = d.blueprints.hostIdentity?.();
                    send(200, {
                        ok: true,
                        preview: previewStandingAuthorization({
                            authorization,
                            blueprint: { id: entry.id, hash: entry.hash, state: entry.state, by: entry.by, ops: entry.ops },
                            host: identity !== undefined ? { id: identity.id, ...(identity.generation !== undefined ? { generation: identity.generation } : {}) } : {},
                            nowMs: d.blueprints.now?.() ?? Date.now(),
                        }),
                    });
                    return;
                }
                refuse(400, 'view', 'view must be inventory, builders, thread, blueprint, plan, or standing-preview');
                return;
            }
            const prove = () => { const proof = browserOwnerProof(connection, req, { deferAudit: true }); if (!proof.ok)
                send(proof.status, { ...proof, next: builderRefusalNext(proof.code) }); return proof; };
            const proof = prove();
            if (!proof.ok)
                return;
            if (d.requests === undefined || d.readJsonBody === undefined) {
                refuse(405, 'read-only', 'S1 is read-only: GET ?view=inventory or ?view=builders');
                return;
            }
            const requester = proof.delegate !== undefined ? { id: proof.delegate.id, name: proof.delegate.name } : { id: null, name: 'browser-owner' };
            const requests = d.requests;
            /** @param awake - the builder this speaks to was loaded for it. */
            const act = (body, awake = requests.awaken === undefined) => {
                const wake = (builder) => {
                    requests.awaken(builder).then(() => {
                        if (!prove().ok)
                            return; // the wait may have been half a minute
                        // Said before the audit line: that is for what was accepted.
                        if (requests.isBuilder(builder) && requests.statusOf(builder) === 'offline')
                            refuse(409, 'not-live', 'builder session is not loaded');
                        else
                            act(body, true);
                    }).catch(failed);
                };
                const fields = (body ?? {});
                // #903 (903-1a): the door admits a scoped delegate holding any builder write; the body says which write this is, and the
                // scope must carry exactly that one. An action the face does not serve ends at the 400 below. An unscoped legacy delegate
                // and the browser owner carry no scope and are unchanged.
                const needed = builderBodyAction(fields.action);
                if (proof.scope !== undefined && needed !== undefined && !proof.scope.includes(needed)) {
                    keepControlRefusal(req, 403, scopeRefusal.code); // #1213: this is the refusal the control route could not make (builder.request passed it)
                    send(403, { ...scopeRefusal, next: builderRefusalNext(scopeRefusal.code) });
                    return;
                }
                if (fields.action === 'request') {
                    const checked = validateBuilderRequestInput({ builder: fields.builder, scene: fields.scene, text: fields.text, plan: fields.plan });
                    if (!checked.ok) {
                        send(400, { ...checked, next: builderRefusalNext(checked.code) });
                        return;
                    }
                    if (!requests.isBuilder(checked.builder)) {
                        refuse(409, 'not-builder', 'target session is not a live team builder session');
                        return;
                    }
                    if (!awake) {
                        wake(checked.builder);
                        return;
                    }
                    const { thread, entry } = requests.store.prepareRequest({
                        builder: checked.builder,
                        scene: checked.scene,
                        text: checked.text,
                        ...(checked.plan !== undefined ? { plan: checked.plan } : {}),
                        requester,
                    });
                    if (!proof.commit({ action: 'builder.request', target: thread.builder, requestId: thread.id, scene: thread.scene, ...(thread.plan !== undefined ? { plan: thread.plan } : {}) })) {
                        refuse(503, 'audit-unavailable', 'could not write delegate audit record; nothing delivered');
                        return;
                    }
                    const delivered = requests.deliver(checked.builder, buildBuilderDelegateMessage(thread, entry));
                    if (!delivered.ok) {
                        refuse(delivered.status, delivered.code, delivered.error);
                        return;
                    }
                    requests.store.commitRequest(thread);
                    send(200, {
                        ok: true,
                        id: thread.id,
                        builder: thread.builder,
                        scene: thread.scene,
                        ...(thread.plan !== undefined ? { plan: thread.plan } : {}),
                        delivered: true,
                        at: entry.at,
                    });
                    return;
                }
                if (fields.action === 'answer') {
                    const checked = validateBuilderAnswerInput({ id: fields.id, text: fields.text });
                    if (!checked.ok) {
                        send(400, { ...checked, next: builderRefusalNext(checked.code) });
                        return;
                    }
                    const asked = requests.store.get(checked.id);
                    if (!awake && asked !== undefined) {
                        wake(asked.builder);
                        return;
                    }
                    const prepared = requests.store.prepareAnswer(checked.id, { text: checked.text, requester });
                    if (prepared === undefined) {
                        refuse(404, 'no-thread', `no builder request thread ${checked.id}`);
                        return;
                    }
                    if (!requests.isBuilder(prepared.thread.builder)) {
                        refuse(409, 'not-builder', 'target session is no longer a live team builder session');
                        return;
                    }
                    if (!proof.commit({ action: 'builder.answer', target: prepared.thread.builder, requestId: prepared.thread.id })) {
                        refuse(503, 'audit-unavailable', 'could not write delegate audit record; nothing delivered');
                        return;
                    }
                    const delivered = requests.deliver(prepared.thread.builder, buildBuilderDelegateMessage(prepared.thread, prepared.entry));
                    if (!delivered.ok) {
                        refuse(delivered.status, delivered.code, delivered.error);
                        return;
                    }
                    requests.store.commitAnswer(prepared.thread);
                    send(200, {
                        ok: true,
                        id: prepared.thread.id,
                        builder: prepared.thread.builder,
                        delivered: true,
                        at: prepared.entry.at,
                    });
                    return;
                }
                if (fields.action === 'review') {
                    if (d.blueprints === undefined) {
                        refuse(404, 'unavailable', 'blueprint review is not enabled on this host');
                        return;
                    }
                    const checked = validateBlueprintReviewInput({ blueprint: fields.blueprint, sha256: fields.sha256, verdict: fields.verdict, notes: fields.notes });
                    if (!checked.ok) {
                        send(400, { ...checked, next: builderRefusalNext(checked.code) });
                        return;
                    }
                    const entry = d.blueprints.getEntry(checked.blueprint);
                    if (entry === undefined) {
                        refuse(404, 'no-blueprint', `no blueprint ${checked.blueprint}`);
                        return;
                    }
                    if (entry.state !== 'awaiting') {
                        refuse(409, 'not-awaiting', `blueprint ${entry.id} is ${entry.state}`);
                        return;
                    }
                    if (checked.sha256 !== entry.hash) {
                        refuse(409, 'hash-mismatch', `blueprint ${entry.id} hash mismatch (current ${entry.hash})`, { currentSha256: entry.hash });
                        return;
                    }
                    const validity = evaluateBlueprintValidity(entry, d.blueprints.ruleRevision, d.blueprints.now?.() ?? Date.now());
                    if (!validity.valid) {
                        refuse(409, validity.expired ? 'expired' : 'stale-rules', validity.reasons.join('; '), { validity });
                        return;
                    }
                    if (!proof.commit({ action: 'builder.review', target: entry.id, verdict: checked.verdict, sha256: checked.sha256 })) {
                        refuse(503, 'audit-unavailable', 'could not write delegate audit record; review not recorded');
                        return;
                    }
                    const review = requests.store.recordReview({
                        blueprint: entry.id,
                        sha256: checked.sha256,
                        verdict: checked.verdict,
                        notes: checked.notes,
                        reviewer: requester,
                    });
                    // #903 P0 card: a pass review is what lets the node raise the card for the browser owner; any other verdict raises none.
                    const raised = checked.verdict === 'pass' ? d.blueprints.raiseCard?.(entry.id) : undefined;
                    send(200, { ok: true, review, blueprint: { id: entry.id, state: entry.state, sha256: entry.hash },
                        ...(raised !== undefined ? { p0Card: raised.ok ? { ok: true, card: raised.card, ...(raised.reused === true ? { reused: true } : {}), ...(raised.superseded !== undefined ? { superseded: raised.superseded } : {}) } : { ok: false, code: raised.code, error: raised.error } } : {}) });
                    return;
                }
                if (fields.action === 'withdraw') {
                    if (d.blueprints === undefined) {
                        refuse(404, 'unavailable', 'blueprint withdraw is not enabled on this host');
                        return;
                    }
                    const checked = validateBlueprintWithdrawInput({ blueprint: fields.blueprint, reason: fields.reason });
                    if (!checked.ok) {
                        send(400, { ...checked, next: builderRefusalNext(checked.code) });
                        return;
                    }
                    const entry = d.blueprints.getEntry(checked.blueprint);
                    if (entry === undefined) {
                        refuse(404, 'no-blueprint', `no blueprint ${checked.blueprint}`);
                        return;
                    }
                    if (entry.state !== 'awaiting') {
                        refuse(409, 'not-awaiting', `blueprint ${entry.id} is ${entry.state}`);
                        return;
                    }
                    if (proof.delegate !== undefined) {
                        const thread = requests.store.boundThreadForBlueprint(entry.id, entry.by.session);
                        if (thread === undefined || thread.requester.id === null || thread.requester.id !== proof.delegate.id) {
                            keepControlRefusal(req, 403, 'not-requester');
                            refuse(403, 'not-requester', `delegate ${proof.delegate.name} did not request blueprint ${entry.id}`);
                            return;
                        }
                    }
                    if (!proof.commit({ action: 'builder.withdraw', target: entry.id, ...(checked.reason !== undefined ? { reason: checked.reason } : {}) })) {
                        refuse(503, 'audit-unavailable', 'could not write delegate audit record; blueprint not withdrawn');
                        return;
                    }
                    const withdrawn = d.blueprints.withdraw(entry.id, checked.reason);
                    if (!withdrawn.ok) {
                        send(409, { ...withdrawn, next: builderRefusalNext(withdrawn.code) });
                        return;
                    }
                    send(200, { ok: true, id: entry.id, state: withdrawn.entry.state, ...(withdrawn.entry.reason !== undefined ? { reason: withdrawn.entry.reason } : {}) });
                    return;
                }
                refuse(400, 'action', 'action must be request, answer, review, or withdraw');
            };
            d.readJsonBody(req, res, body => { act(body); }, BUILDER_BODY_MAX_BYTES);
        }),
    }), 'a2a: owner user scope — team builders');
}
