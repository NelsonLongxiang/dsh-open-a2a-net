import { validOwnerScope } from "../superagent/host/owner-delegate-scope.js";
const verified = Symbol('verified user delegate');
function object(raw) { return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined; }
function fail(status, code, error) { return { ok: false, status, code, error }; }
/** Check the exact requested action array, including order and length, on a pairing start or credential response. */
export function checkUserScopeEcho(requested, echoed) {
    return validOwnerScope(requested) && validOwnerScope(echoed) && requested.length === echoed.length && requested.every((action, index) => echoed[index] === action)
        ? { ok: true } : fail(400, 'scope-not-confirmed', 'the node did not echo the exact requested owner scope');
}
/** Accept a scoped issuance or approved pairing response only after verifying its echoed scope. */
export function acceptScopedUserDelegate(requested, response) {
    const fields = object(response);
    if (fields === undefined || (fields.ok !== true && fields.state !== 'approved') || typeof fields.token !== 'string' || fields.token === '') {
        return fail(400, 'delegate-not-issued', 'the node did not return an issued owner delegate');
    }
    const echoed = fields.state === 'approved' ? fields.scope : object(fields.delegate)?.scope;
    const scope = checkUserScopeEcho(requested, echoed);
    if (!scope.ok)
        return scope;
    return { ok: true, delegate: Object.freeze({ [verified]: true, token: fields.token, scope: Object.freeze([...requested]) }) };
}
/** Create a request-only client. Credentials stay in memory and response content is returned directly to the caller. */
export function createUserClient(options) {
    let base;
    try {
        const parsed = new URL(options.baseUrl);
        if (['http:', 'https:'].includes(parsed.protocol) && parsed.username === '' && parsed.password === '' && parsed.search === '' && parsed.hash === '')
            base = parsed;
    }
    catch { /* Invalid configuration is returned as a structured failure. */ }
    const { delegate, controlKey } = options;
    const selected = typeof delegate === 'string'
        ? (typeof controlKey === 'string' && controlKey !== '' && delegate !== '' ? delegate : undefined)
        : delegate?.[verified] === true ? delegate.token : undefined;
    const request = options.fetch ?? globalThis.fetch;
    const attribution = options.onBehalfOf === undefined ? undefined : { id: options.onBehalfOf.id, name: options.onBehalfOf.name };
    async function send(method, path, query, body) {
        if (base === undefined)
            return fail(400, 'base-url', 'set a valid HTTP or HTTPS node URL');
        if (selected === undefined)
            return fail(400, 'scope-not-confirmed', 'use an echo-verified scoped delegate or the legacy control key and delegate');
        const url = new URL(base.href);
        url.pathname = url.pathname.replace(/\/+$/, '') + '/__dsh_a2a/' + path;
        for (const [key, value] of Object.entries(query ?? {}))
            url.searchParams.set(key, value);
        try {
            const headers = { 'x-dsh-owner-delegate': selected };
            if (typeof delegate === 'string' && controlKey !== undefined)
                headers['x-api-key'] = controlKey;
            if (attribution !== undefined)
                headers['x-dsh-on-behalf-of'] = JSON.stringify(attribution).replace(/[^\x20-\x7e]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
            if (body !== undefined)
                headers['content-type'] = 'application/json';
            const reply = await request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', redirect: 'error' });
            let fields;
            try {
                fields = object(await reply.json());
            }
            catch { /* The control gate may return a non-JSON refusal. */ }
            if (!reply.ok || fields?.ok === false) {
                const code = typeof fields?.code === 'string' ? fields.code : 'node-refused';
                const error = typeof fields?.error === 'string' ? fields.error : 'the node refused the request';
                return { ...(fields ?? {}), ...fail(reply.status, code, error) };
            }
            if (fields === undefined)
                return fail(reply.status, 'node-response', 'the node returned an invalid user response');
            return { ...fields, ok: true };
        }
        catch {
            return fail(0, 'node-unavailable', 'the node request did not complete');
        }
    }
    /** A scoped delegate that lacks the action never leaves this process: the node would refuse it, and the refusal is the same. */
    function outOfScope(action) {
        if (typeof delegate === 'string' || delegate?.[verified] !== true || delegate.scope.includes(action))
            return undefined;
        return fail(403, 'owner-delegate-scope', 'the scoped delegate does not carry ' + action);
    }
    function blank(fields) {
        const missing = Object.entries(fields).find(([, value]) => typeof value !== 'string' || value.trim() === '');
        return missing === undefined ? undefined : fail(400, 'invalid-argument', missing[0] + ' is required');
    }
    /**
     * A write that did not complete may or may not have reached the node. The client never resends: the caller reads the
     * thread (or the blueprint, or the inventory) back and decides.
     */
    function writeOutcome(result, readBack = 'thread') {
        return !result.ok && result.status === 0 && result.code === 'node-unavailable'
            ? fail(0, 'outcome-unknown', 'the request did not complete and may or may not have reached the node: read the ' + readBack + ' back before sending again; this client never resends')
            : result;
    }
    const builder = {
        inventory: async () => outOfScope('builder.read') ?? await send('GET', 'superagent/builder', { view: 'inventory' }),
        builders: async () => outOfScope('builder.read') ?? await send('GET', 'superagent/builder', { view: 'builders' }),
        thread: async (id) => outOfScope('builder.read') ?? blank({ id }) ?? await send('GET', 'superagent/builder', { view: 'thread', id: id.trim() }),
        blueprint: async (id) => outOfScope('builder.read') ?? blank({ id }) ?? await send('GET', 'superagent/builder', { view: 'blueprint', id: id.trim() }),
        plan: async (id) => outOfScope('builder.read') ?? blank({ id }) ?? await send('GET', 'superagent/builder', { view: 'plan', id: id.trim() }),
        request: async ({ builder: target, scene, text, plan }) => {
            const refused = outOfScope('builder.request') ?? blank({ builder: target, scene, text });
            if (refused !== undefined)
                return refused;
            return writeOutcome(await send('POST', 'superagent/builder', undefined, { action: 'request', builder: target, scene, text, ...(plan !== undefined ? { plan } : {}) }));
        },
        answer: async ({ id, text }) => {
            const refused = outOfScope('builder.request') ?? blank({ id, text });
            if (refused !== undefined)
                return refused;
            return writeOutcome(await send('POST', 'superagent/builder', undefined, { action: 'answer', id: id.trim(), text }));
        },
        review: async ({ blueprint, sha256, verdict, notes }) => {
            const refused = outOfScope('builder.review') ?? blank({ blueprint, sha256, verdict });
            if (refused !== undefined)
                return refused;
            return writeOutcome(await send('POST', 'superagent/builder', undefined, { action: 'review', blueprint: blueprint.trim(), sha256: sha256.trim(), verdict, ...(notes !== undefined ? { notes } : {}) }), 'blueprint');
        },
        withdraw: async ({ blueprint, reason }) => {
            const refused = outOfScope('builder.withdraw') ?? blank({ blueprint });
            if (refused !== undefined)
                return refused;
            return writeOutcome(await send('POST', 'superagent/builder', undefined, { action: 'withdraw', blueprint: blueprint.trim(), ...(reason !== undefined ? { reason } : {}) }), 'blueprint');
        },
    };
    return {
        builder,
        sessions: ({ team } = {}) => send('GET', 'user/sessions', team === undefined ? undefined : { team }),
        read: (id, page = {}) => {
            const query = { id };
            if (page.before !== undefined)
                query.before = String(page.before);
            if (page.limit !== undefined)
                query.limit = String(page.limit);
            if (page.chars !== undefined)
                query.chars = String(page.chars);
            return send('GET', 'user/session', query);
        },
        prompt: (id, { mode, text, requestId }) => send('POST', 'user/session/prompt', undefined, { id, mode, text, request_id: requestId }),
        stop: (id, { requestId } = {}) => send('POST', 'user/session/stop', undefined, { id, request_id: requestId }),
        team: (teamId, query) => {
            const params = {};
            if (teamId !== undefined)
                params.teamId = teamId;
            if (query?.only !== undefined)
                params.only = query.only.join(',');
            if (query?.openOnly !== undefined)
                params.open = query.openOnly ? '1' : '0';
            if (query?.summaryMax !== undefined)
                params.summaryMax = String(query.summaryMax);
            if (query?.summary !== undefined)
                params.summary = query.summary ? '1' : '0';
            return send('GET', 'superagent', Object.keys(params).length === 0 ? undefined : params);
        },
        teams: () => send('GET', 'superagent/teams'),
        decisions: () => send('GET', 'superagent/decisions'),
        decide: (decision) => { const { id, teamId, how, option, note } = decision; return send('POST', 'superagent/decisions', undefined, { id, teamId, how, option, note }); },
    };
}
// The same limits, wording and row shapes as `a2a-net user builder plan` (cli/user-plan.mjs); tests/unit/sdk-user-builder-plan.spec.ts compares the two.
const INVENTORY_VIEW_LIMIT = 20;
const PLAN_BLUEPRINTS_PER_NODE_MAX = 100;
const PLAN_NOTICE = 'A plan id is a label, not a permission: this lists what each node reports about its own blueprints. It approves nothing and carries no consent between nodes.';
/** Keep the summary fields of one blueprint, whichever view it came from, and nothing else the node sent. */
function planBlueprint(bp, fallbackId, fallbackState) {
    const review = bp.review !== null && typeof bp.review === 'object' ? bp.review : undefined;
    const card = object(bp.card);
    return {
        id: String(bp.id ?? fallbackId ?? ''),
        state: String(bp.state ?? fallbackState ?? '?'),
        sha256: typeof bp.sha256 === 'string' ? bp.sha256.slice(0, 12) : '',
        summary: typeof bp.summary === 'string' ? bp.summary.slice(0, 120) : '',
        at: typeof bp.at === 'string' ? bp.at : '',
        review: review === undefined ? null : { verdict: String(review.verdict ?? '?'), stale: review.stale === true || bp.reviewStale === true },
        valid: typeof bp.valid === 'boolean' ? bp.valid : object(bp.validity)?.valid !== false,
        thread: typeof bp.thread === 'string' ? bp.thread : (typeof bp.threadId === 'string' ? bp.threadId : null),
        ...(typeof card?.card === 'string' ? { card: { card: card.card, state: String(card.state ?? '?') } } : {}),
    };
}
function planThread(thread) {
    const blueprints = Array.isArray(thread.blueprints) ? thread.blueprints.filter((id) => typeof id === 'string') : [];
    const turns = thread.turns;
    return {
        id: String(thread.id ?? ''),
        builder: String(thread.builder ?? ''),
        scene: typeof thread.scene === 'string' ? thread.scene.slice(0, 120) : '',
        createdAt: typeof thread.createdAt === 'string' ? thread.createdAt : '',
        updatedAt: typeof thread.updatedAt === 'string' ? thread.updatedAt : '',
        turns: typeof turns === 'number' && Number.isSafeInteger(turns) && turns >= 0 ? turns : 0,
        blueprints,
        awaitingDraft: typeof thread.awaitingDraft === 'boolean' ? thread.awaitingDraft : blueprints.length === 0,
    };
}
const count = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const objects = (value) => Array.isArray(value) ? value.flatMap(row => row !== null && typeof row === 'object' ? [row] : []) : [];
function planReadNext(res, home) {
    const next = res !== null && typeof res === 'object' ? res.next : undefined;
    if (typeof next === 'string' && next.trim() !== '')
        return next.trim();
    return `Check that ${home} is running and your owner delegate has access (run 'a2a-net user state --home ${home}'), then re-run.`;
}
/** A node without the plan view: its inventory, then each listed blueprint. */
async function planFromInventory(home, client, wanted) {
    const inventory = await client.builder.inventory();
    if (!inventory.ok)
        return { home, ok: false, code: inventory.code, error: inventory.error, next: planReadNext(inventory, home) };
    const listed = objects(inventory.staffing).flatMap(entry => typeof entry.id === 'string' ? [{ id: entry.id, state: entry.state }] : []);
    const scanned = listed.slice(0, PLAN_BLUEPRINTS_PER_NODE_MAX);
    const held = count(inventory.staffingTotal);
    const viewCut = held !== null ? held > listed.length : listed.length >= INVENTORY_VIEW_LIMIT;
    const blueprints = [];
    const unreadable = [];
    for (const entry of scanned) {
        const view = await client.builder.blueprint(entry.id);
        if (!view.ok) {
            unreadable.push({ id: entry.id, code: view.code, error: view.error, next: planReadNext(view, home) });
            continue;
        }
        const bp = object(view.blueprint) ?? {};
        if (bp.plan !== wanted)
            continue;
        blueprints.push(planBlueprint(bp, entry.id, entry.state));
    }
    return { home, ok: true, source: 'inventory-fallback', scanned: scanned.length, held, truncated: viewCut || listed.length > scanned.length, blueprints, threads: [], unreadable };
}
/**
 * #903: a read-only roll-up, per node, of the blueprints and request threads that belong to one plan. Each node is read
 * through its own client only; nothing is written and no credential or consent goes from one node to another. A node that
 * serves the plan view answers in one read, with no inventory cap and with the requests that have no blueprint yet. Only a
 * node that refuses that view (`code: 'view'`) is read the older way, where a node holding more than it lists is marked
 * `truncated`; any other refusal is that node's own failed row.
 */
export async function collectBuilderPlan(sources, planId) {
    const wanted = typeof planId === 'string' ? planId.trim() : '';
    if (wanted === '')
        return fail(400, 'invalid-argument', 'planId is required');
    if (new Set(sources.map(source => source.home)).size !== sources.length)
        return fail(400, 'invalid-argument', 'each node is listed once: home labels must differ');
    const nodes = [];
    for (const { home, client } of sources) {
        const direct = await client.builder.plan(wanted);
        const plan = direct.ok && direct.plan !== null && typeof direct.plan === 'object' ? direct.plan : undefined;
        if (plan !== undefined) {
            const blueprints = objects(plan.blueprints).map(bp => planBlueprint(bp));
            const held = count(plan.totalEntries) ?? blueprints.length;
            nodes.push({ home, ok: true, source: 'plan-view', scanned: held, held, truncated: false, blueprints, threads: objects(plan.threads).map(planThread), unreadable: [] });
        }
        else if (!direct.ok && direct.code === 'view') {
            nodes.push(await planFromInventory(home, client, wanted));
        }
        else {
            nodes.push({ home, ok: false, code: direct.ok ? 'failed' : direct.code, error: direct.ok ? 'the node did not answer' : direct.error, next: planReadNext(direct, home) });
        }
    }
    const answered = nodes.flatMap(node => node.ok ? [node] : []);
    const complete = nodes.length > 0 && answered.length === nodes.length && answered.every(node => node.unreadable.length === 0 && !node.truncated);
    const byState = {};
    for (const node of answered)
        for (const bp of node.blueprints)
            byState[bp.state] = (byState[bp.state] ?? 0) + 1;
    const sum = (of) => answered.reduce((total, node) => total + of(node), 0);
    return { ok: complete, plan: wanted, notice: PLAN_NOTICE, nodes, summary: { nodes: nodes.length, answered: answered.length, failed: nodes.length - answered.length, blueprints: sum(node => node.blueprints.length), threads: sum(node => node.threads.length), awaitingDraft: sum(node => node.threads.filter(thread => thread.awaitingDraft).length), byState } };
}
