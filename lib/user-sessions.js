/**
 * The owner's hand on a seat's session (#951 S1): list the sessions, and put a line into a live one as a steer or a queued
 * follow-up. Pure of HTTP and of the audit file: the user routes (faces/user-sessions.ts) and #931's `a2a_user` both call
 * these, so there is one rule set. A caller first prepares (validation only, nothing written), then commits its audit
 * line, then delivers.
 *
 * What an agent brings is marked twice: the host sets `source.kind = 'a2a-owner-proxy'` (the request body cannot say it),
 * and the text opens with a marker line naming the delegate. The marker is for the eye; a seat must go by the source.
 * The kind joins none of node-self's source sets, so a session that holds one has its `node_update_self` queued for review
 * instead of applied (fail closed: someone with a delegate cannot make the seat rewrite its own node prompt unreviewed).
 * It is not a person's message either (personMessageFrom looks at kind user), so the latest-person-message read ends at it.
 *
 * The owner's own words (`speaker.kind` `owner`) go in as DSH's page would put them in: `source.kind = 'user'` and the text as it
 * was typed. They count wherever words typed in DSH count, for the host's goals and for this plugin, and nowhere else: a consent
 * that is asked for on a page is still given there (consent-gate.ts). Whoever brings them must be allowed to, and is not taken for
 * a proxy when they are not.
 * @module @nelsonlongxiang/dsh-open-a2a-net/user-sessions
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { SESSION_ID_SHAPE } from "./session-log-page.js";
import { sessionEventsView, turnBegan } from "./session-events.js";
import { OWNER_REQUEST_ID, readSpeaker, scopeRefusal } from "./superagent/host/owner-delegate-scope.js";
import { isHeldSession, turnWays } from "./machine-reports.js";
import { rests } from "./goal-pickup.js";
import { imageAuditFields, validateImagesField } from "./session-images.js";
/** The longest prompt, in Unicode code points. */
export const OWNER_PROMPT_TEXT_MAX = 8000;
/** The prompt route's body limit in bytes: 8000 code points written as \uXXXX escapes (a Python client's default) or as emoji still fit. */
export const OWNER_PROMPT_BODY_MAX_BYTES = 100_000;
/** How long and how many request ids the host remembers; in memory only (a restart forgets them). */
export const OWNER_PROMPT_IDEM_TTL_MS = 10 * 60_000;
export const OWNER_PROMPT_IDEM_MAX = 256;
export { OWNER_REQUEST_ID };
/** Optional request-correlation header (#951 S3) for user-session read/prompt/stop routes. */
export const OWNER_REQUEST_ID_HEADER = 'x-dsh-request-id';
/** Generate a host-side audit correlation id when a caller omits request_id (#951 S3). */
export function newOwnerAuditRequestId() {
    return `req_${randomBytes(8).toString('hex')}`;
}
const refuse = (status, code, error, more) => ({ ok: false, status, code, error, ...more });
/** The request ids seen lately: the key a request id was first used with, and what answered it. Only the host's memory. */
export class PromptIdempotency {
    now;
    rows = new Map();
    constructor(now = Date.now) {
        this.now = now;
    }
    /** @returns the earlier answer for this request id, or undefined; a row older than the ttl is gone. */
    lookup(requestId) {
        const row = this.rows.get(requestId);
        if (row === undefined)
            return undefined;
        if (this.now() - row.at > OWNER_PROMPT_IDEM_TTL_MS) {
            this.rows.delete(requestId);
            return undefined;
        }
        this.rows.delete(requestId);
        this.rows.set(requestId, row);
        return row;
    }
    /** Remember a request id (its key and answer) before the line is delivered. */
    register(requestId, key, response) {
        this.rows.delete(requestId);
        this.rows.set(requestId, { key, at: this.now(), response });
        while (this.rows.size > OWNER_PROMPT_IDEM_MAX)
            this.rows.delete(this.rows.keys().next().value);
    }
    /** Forget it again (the delivery threw, so a retry has to be possible). */
    revoke(requestId) { this.rows.delete(requestId); }
}
/** What follows `/goal`, trimmed; undefined for any other text. */
const goalAsked = (text) => /^\/(?:goal|目标)(?=$|\s)(.*)$/s.exec(text.trim())?.[1]?.trim();
/**
 * `/goal …` as the host's own page takes it. A goal that is paused is resumed by a person's command alone: the host refuses it to the
 * model, whoever spoke to it. Of the host's commands only this one, as others give a session more than the owner's word does.
 * @returns what runs it; undefined for any other text, and on a host without the command.
 */
export function goalCommand(commands, agent, text) {
    const asked = goalAsked(text);
    const host = asked === undefined || agent === undefined ? undefined : commands();
    if (host?.find(agent, 'goal') === undefined)
        return undefined;
    return async () => (await host.execute(agent, `/goal ${asked}`, [], new AbortController().signal))?.result ?? { kind: 'error', text: 'this host has no /goal any more' };
}
/** Whether and how busy a live seat is: its status and the messages waiting in its inbox (best effort: undefined when the host hides them). */
export function seatState(agent) {
    const nextTurn = inboxQueue(agent, 'nextTurn');
    const nextStep = inboxQueue(agent, 'nextStep');
    const queued = nextTurn !== undefined && nextStep !== undefined ? nextTurn.length + nextStep.length : undefined;
    const status = readSeatStatus(agent);
    return { ...(status !== undefined ? { status } : {}), ...(queued !== undefined ? { queued } : {}) };
}
/** Whether a loaded session is at work, since when, and when it last did something: `heardAt` is when a piece of an answer last came in. Nothing when the host cannot tell. */
export function atWork(agent, heardAt = 0) {
    const status = readSeatStatus(agent);
    if (status === undefined || status === 'idle')
        return status === undefined ? {} : { state: 'idle' };
    const { session } = agent, since = turnBegan(session), events = sessionEventsView(session);
    const activeAt = Math.max(heardAt, Number(events.at(events.length - 1)?.time) || 0);
    return { state: 'working', ...(since !== undefined ? { since } : {}), ...(activeAt > 0 ? { activeAt } : {}) };
}
/**
 * How a session of this host stands: as `atWork` says, unless its turn stands still until somebody answers on DSH's page (`dialog`), or its last turn broke off
 * and no other has begun (`error`, with `failed` for how).
 */
export function standsNow(works, asks, broke) {
    if (works.state === 'working')
        return asks ? { state: 'stopped', why: 'dialog' } : works;
    const failed = broke();
    return failed === undefined ? works : { state: 'stopped', why: 'error', failed };
}
export function readSeatStatus(agent) {
    try {
        const status = agent?.status;
        return typeof status === 'string' ? status : undefined;
    }
    catch {
        return undefined;
    }
}
/** Read one queue independently so an unavailable field never looks like an empty queue. */
export function inboxQueue(agent, key) {
    try {
        const queue = agent?.inbox?.[key];
        return Array.isArray(queue) ? queue : undefined;
    }
    catch {
        return undefined;
    }
}
/** Project only queue counts and source kinds. Never forward a source object or a message. */
export function ownerSeatState(agent) {
    const status = readSeatStatus(agent);
    const nextTurn = inboxQueue(agent, 'nextTurn');
    const nextStep = inboxQueue(agent, 'nextStep');
    const inbox = {
        ...(nextTurn !== undefined ? { nextTurn: nextTurn.length } : {}),
        ...(nextStep !== undefined ? { nextStep: nextStep.length } : {}),
    };
    const kinds = new Map();
    if (nextTurn === undefined || nextStep === undefined) {
        return { ...(status !== undefined ? { status } : {}), inbox, available: false };
    }
    for (const queue of [nextTurn, nextStep]) {
        for (const message of queue) {
            const kind = message?.source?.kind;
            if (typeof kind === 'string')
                kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        }
    }
    return {
        ...(status !== undefined ? { status } : { available: false }),
        inbox: { ...inbox, total: nextTurn.length + nextStep.length, kinds: Object.fromEntries(kinds) },
    };
}
/** Waiting messages of a seat: queued for its next turn, steered into this one. Undefined unless both queues are readable. */
export function seatQueuesOf(agent) {
    const nextTurn = inboxQueue(agent, 'nextTurn');
    const nextStep = inboxQueue(agent, 'nextStep');
    return nextTurn === undefined || nextStep === undefined ? undefined : { queued: nextTurn.length, steered: nextStep.length };
}
/** The reason kind of the newest finished turn in a session's events. */
export function lastTurnReason(events) {
    for (let i = events.length - 1; i >= 0; i--) {
        const event = events.at(i);
        if (event?.type === 'turn/end')
            return typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : undefined;
    }
    return undefined;
}
const sanitizeMarkerPart = (text) => text.replace(/[\u0000-\u001f\u007f\]\[]/g, ' ').trim().slice(0, 64);
/**
 * The neutral provenance line (#1341): states the verified authorization channel (browser owner login vs owner-authorized
 * ops CLI delegate), the verified identity (and optional onBehalfOf), and the delivery mode. Delegate names are the
 * owner's own words; control characters and brackets are replaced.
 */
export function ownerPromptMarker(name, mode, onBehalfOf, channel = 'delegate') {
    const origin = channel === 'browser' ? '属主浏览器登录' : '属主授权的运维 CLI';
    const who = sanitizeMarkerPart(name);
    const behalf = onBehalfOf === undefined ? '' : `${sanitizeMarkerPart(onBehalfOf.name)} · `;
    return `[来源：${origin} · ${who} · ${behalf}${mode}]`;
}
/** Host-written lead block prepended before a deputy's (`speaker.via`) untouched prompt body. */
export function ownerDeputyLead(name, confirm = []) {
    const who = sanitizeMarkerPart(name);
    const items = confirm.map(item => sanitizeMarkerPart(item)).filter(item => item !== '');
    return `下一段由 ${who} 替属主发出。可以照它开工、建目标、恢复目标${items.length > 0 ? `；${items.join('、')}，要属主本人另外点头。` : '。'}`;
}
/** Validate the target for owner operations on a joined seat, loaded or not. */
export function ownerSeat(deps, id) {
    if (typeof id !== 'string' || !SESSION_ID_SHAPE.test(id))
        return refuse(400, 'id', 'id must be a session id (session-…)');
    const live = deps.live(id);
    const joined = deps.joined(id);
    if (!live && !joined)
        return refuse(404, 'unknown-session', 'no such session on this host');
    if (deps.archived(id))
        return refuse(409, 'archived', 'the session is archived: it takes no turns until it is restored from the workspace archive');
    if (live && !joined)
        return refuse(409, 'not-joined', 'the session is running but has not joined the network; a prompt goes only to joined sessions');
    return { ok: true, id };
}
/** Validate the target for owner operations that require a live, joined seat. */
export function ownerLiveSeat(deps, id) {
    const seat = ownerSeat(deps, id);
    return seat.ok && !deps.live(seat.id) ? refuse(409, 'not-live', 'the session is joined but not running') : seat;
}
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
/** Validate the prompt fields shared by immediate delivery and release scheduling. */
export function validateOwnerPromptFields(input, opts = {}) {
    const { mode, text, requestId } = input;
    if (mode !== 'steer' && mode !== 'queue' && mode !== 'trigger')
        return refuse(400, 'mode', "mode must be 'steer', 'queue' or 'trigger'");
    if (typeof text !== 'string' || (!opts.allowEmptyText && text.trim() === ''))
        return refuse(400, 'text', 'text must be a non-empty string');
    const chars = [...text].length;
    if (chars > OWNER_PROMPT_TEXT_MAX)
        return refuse(400, 'text-too-long', 'text is at most ' + String(OWNER_PROMPT_TEXT_MAX) + ' characters');
    if (requestId !== undefined && (typeof requestId !== 'string' || !OWNER_REQUEST_ID.test(requestId)))
        return refuse(400, 'request-id', 'request_id must be 1 to 64 of letters, digits, . _ : -');
    return { ok: true, mode: mode, text, requestId, chars, digest: sha256(text) };
}
/** A time zone under the one name the host takes: any other would fail the session's next request to a model. Undefined for what is none. */
function hostZone(value) {
    try {
        const zone = typeof value === 'string' ? new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone : '';
        return /^(?:UTC|[A-Za-z][\w+.-]*(?:\/[\w+.-]+)+)$/.test(zone) ? zone : undefined;
    }
    catch {
        return undefined;
    }
}
/** Whether these words may come from whoever brings them. The owner's own never come from a delegate that is not expressly given that right, nor from a session; `speaker.via` comes only from a delegate scoped to `session.owner-deputy`. */
export function speakerRefusal(speaker, { delegate, scope, callerTaint }) {
    const brings = (action) => delegate.id === null || (scope?.includes(action) ?? action === 'session.prompt');
    if (speaker === null)
        return refuse(400, 'speaker', "speaker must be { kind: 'owner' | 'colleague' | 'agent', id, name }, with optional via: { id, name } on 'owner', ids up to 64 and names up to 32 characters");
    if (speaker?.kind === 'colleague')
        return refuse(403, 'speaker-not-open', 'a colleague cannot speak to a session from outside yet; nothing was delivered');
    if (speaker?.kind !== 'owner')
        return brings('session.prompt') ? undefined : scopeRefusal;
    if (speaker.via !== undefined)
        return delegate.id !== null && scope?.includes('session.owner-deputy') === true && callerTaint === '' ? undefined : refuse(403, 'owner-deputy-required', 'only a delegate scoped to session.owner-deputy may send speaker.via; nothing was delivered');
    return brings('session.owner-voice') && callerTaint === '' ? undefined : refuse(403, 'owner-voice-required', "whoever asks may not bring the owner's own words; nothing was delivered");
}
/**
 * Only the owner's own voice: valid `speaker` of kind `'owner'`, no deputy `via`, and a caller allowed to bring it
 * (host browser login or `session.owner-voice` delegate). Shared by DSH `answer`, held `answer`, and held `open`.
 */
export function ownerOnlySpeaker(rawSpeaker, actor) {
    const speaker = readSpeaker(rawSpeaker);
    if (speaker === null)
        return speakerRefusal(speaker, actor);
    if (speaker?.kind !== 'owner' || speaker.via !== undefined)
        return refuse(403, 'owner-voice-required', "whoever asks may not bring the owner's own words; nothing was delivered");
    return speakerRefusal(speaker, actor) ?? { ok: true, speaker };
}
/** What the host's store finds wrong with an image that another image could mend, as the `why` of 400 `images`. */
const ADMISSION_WHY = {
    TOO_MANY_IMAGES: 'number',
    IMAGE_TOO_LARGE: 'size', IMAGES_TOO_LARGE: 'size', IMAGE_TOO_MANY_PIXELS: 'size', IMAGE_DIMENSION_TOO_LARGE: 'size',
    UNSUPPORTED_IMAGE_TYPE: 'type', IMAGE_TYPE_MISMATCH: 'type', INVALID_IMAGE: 'type', INVALID_IMAGE_BASE64: 'type',
};
function attachmentRefusal(error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    const why = code === undefined ? undefined : ADMISSION_WHY[code];
    return why === undefined ? undefined : refuse(400, 'images', error.message || 'image was rejected by this host', { why });
}
/** Words with images go into a session in the order they came: `lines` has the last of each session that has any on their way. */
function inTurn(lines, id, work) {
    const done = (lines.get(id) ?? Promise.resolve()).then(work), over = done.then(() => undefined, () => undefined);
    lines.set(id, over);
    void over.then(() => { if (lines.get(id) === over)
        lines.delete(id); });
    return done;
}
/**
 * Check an owner prompt; write nothing. The cases, one status and code each: words that may not come from whoever brings them
 * ({@link speakerRefusal}), or images without the owner's own voice (403 owner-voice-required); bad `images` 400 images;
 * id spelled wrong 400 id; neither live nor joined 404 unknown-session; archived 409 archived; live but not joined 409 not-joined;
 * joined but not live 409 not-live; mode 400 mode; text empty (unless images are present) or not text 400 text; over 8000 code points
 * 400 text-too-long; request id spelled wrong 400 request-id; a time zone the host does not know 400 time-zone; the request id used
 * before with other content (including different images) 409 request-id-conflict; the same again is a replay; images on a host without
 * attachments 409 no-images; `/goal` with images 422 command; missing uploaded image 409 image-gone.
 * @param deps - the host.
 * @param input - the request and who was verified.
 * @returns a refusal, a replay of the earlier answer, or the audit fields and the delivery to run after the audit is written.
 */
export function prepareOwnerPrompt(deps, input) {
    const speaker = readSpeaker(input.speaker), notTheirs = speakerRefusal(speaker, input);
    if (notTheirs !== undefined)
        return notTheirs;
    if (input.images !== undefined && (speaker?.kind !== 'owner' || speaker.via !== undefined)) {
        return refuse(403, 'owner-voice-required', "only the owner's own words may bring images; nothing was delivered");
    }
    const pictures = validateImagesField(input.images);
    if (!pictures.ok)
        return refuse(400, 'images', pictures.error, { why: pictures.why });
    const target = ownerLiveSeat(deps, input.id);
    if (!target.ok)
        return target;
    const { id } = target;
    const validated = validateOwnerPromptFields(input, { allowEmptyText: pictures.ids !== undefined });
    if (!validated.ok)
        return validated;
    const { mode, text, requestId, chars, digest } = validated;
    const zone = hostZone(input.timeZone), said = speaker ? { speaker } : {};
    if (input.timeZone !== undefined && zone === undefined)
        return refuse(400, 'time-zone', 'time_zone must be UTC or an IANA name such as Asia/Shanghai');
    const key = sha256(JSON.stringify([input.delegate.id ?? 'browser-owner', id, mode, digest, input.onBehalfOf, speaker, zone, ...(pictures.ids === undefined ? [] : [pictures.ids])]));
    const replayOrConflict = () => {
        if (typeof requestId !== 'string')
            return undefined;
        const earlier = deps.idem.lookup(requestId);
        if (earlier === undefined)
            return undefined;
        return earlier.key === key ? { ok: true, response: { ...earlier.response, replayed: true } } : refuse(409, 'request-id-conflict', 'this request_id was used for different content');
    };
    const seen = replayOrConflict();
    if (seen !== undefined)
        return seen.ok ? { ok: true, replay: seen.response } : seen;
    if (pictures.ids !== undefined && deps.promptImages === undefined)
        return refuse(409, 'no-images', 'this host does not accept images on its sessions');
    const seat = seatState(deps.agent(id)), command = speaker?.kind === 'owner' ? deps.command?.(id, text) : undefined;
    if (pictures.ids !== undefined && (command !== undefined || goalAsked(text) !== undefined)) {
        return refuse(422, 'command', 'commands cannot be sent with images; nothing was delivered');
    }
    // A goal is read out at each of its rounds as the owner's own, without the line that names the deputy.
    if (command !== undefined && speaker?.via !== undefined && !['', 'resume', 'pause'].includes(goalAsked(text) ?? ''))
        return refuse(422, 'deputy-goal', 'a deputy can look at a goal, pause and resume it, not write or clear one; nothing was delivered');
    const notIdle = (status = readSeatStatus(deps.agent(id))) => mode !== 'trigger' || command !== undefined || status === 'idle' ? undefined
        : status === 'running' ? refuse(409, 'busy', 'trigger requires an idle session') : refuse(409, 'no-idle-signal', 'this host cannot confirm that the session is idle');
    const busy = notIdle();
    if (busy !== undefined)
        return busy;
    // Held again when it is their turn: whatever comes in between needs nothing to let go of.
    let auditImages = {};
    if (pictures.ids !== undefined) {
        const checked = deps.promptImages.images.pin(pictures.ids);
        if (!checked.ok)
            return refuse(409, 'image-gone', 'one or more images are no longer on this host', { images: checked.missing });
        auditImages = imageAuditFields(checked.items);
        checked.release();
    }
    const delivered = command !== undefined ? 'command' : mode === 'queue' ? 'queued' : 'steered';
    const auditRequestId = typeof requestId === 'string' ? requestId : newOwnerAuditRequestId();
    const response = {
        ok: true, id, mode, delivered, role: deps.role(id),
        ...said, ...seat, ...(typeof requestId === 'string' ? { request_id: requestId } : {}),
    };
    const audit = { action: `prompt-${mode}`, target: id, phase: 'accepted', outcome: delivered, chars, bytes: Buffer.byteLength(text, 'utf8'), sha256: digest, ...said, ...auditImages, request_id: auditRequestId };
    const undelivered = (error) => refuse(500, 'deliver-failed', `delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    const failed = (error) => {
        if (typeof requestId === 'string')
            deps.idem.revoke(requestId);
        return undelivered(error);
    };
    const put = (admitted) => {
        const agent = deps.agent(id);
        if (agent === undefined)
            return refuse(409, 'not-live', 'the session stopped before the line was delivered');
        const own = speaker?.kind === 'owner', by = { delegateName: input.delegate.name, ...(input.delegate.id !== null ? { delegateId: input.delegate.id } : {}), ...(typeof requestId === 'string' ? { requestId } : {}) };
        // A notice that cannot be made never stops the owner's line.
        let notice;
        if (!own)
            try {
                notice = deps.ticketNotice?.(id, text);
            }
            catch { /* delivered without it */ }
        const channel = input.delegate.id === null ? 'browser' : 'delegate';
        const lead = speaker?.via === undefined ? undefined : `${ownerDeputyLead(speaker.via.name, deps.deputyConfirm?.())}\n\n`;
        const message = own ? {
            id: MessageId(`a2a-owner-voice-${randomUUID()}`), role: 'user',
            content: admitted ?? (lead === undefined ? [{ type: 'text', text }] : [{ type: 'text', text: lead }, { type: 'text', text }]),
            source: { kind: 'user', ...(zone === undefined ? {} : { clientTimeZone: zone }), speaker, ...by },
        } : {
            id: MessageId(`a2a-owner-proxy-${randomUUID()}`), role: 'user',
            content: [{ type: 'text', text: `${ownerPromptMarker(input.delegate.name, mode, input.onBehalfOf, channel)}\n${notice === undefined ? '' : `${notice}\n`}${text}` }],
            source: { kind: 'a2a-owner-proxy', ...by, mode, ...(input.onBehalfOf === undefined ? {} : { onBehalfOf: input.onBehalfOf }), ...said },
        };
        // Registered after the audit line and before the delivery, in one synchronous stretch: a concurrent retry sees it, a throw below undoes it.
        if (typeof requestId === 'string')
            deps.idem.register(requestId, key, response);
        try {
            if (typeof input.callerTaint !== 'string' || input.callerTaint !== '')
                deps.taint(id);
            if (mode === 'queue')
                agent.followup(message);
            else
                agent.steer(message);
            if (mode === 'trigger')
                response.woken = readSeatStatus(deps.agent(id)) === 'running';
            if (!own)
                try {
                    deps.prompted?.(id, text);
                }
                catch { /* the line is delivered; only the later question is lost */ }
        }
        catch (error) {
            return failed(error);
        }
        return { ok: true, response };
    };
    const run = command !== undefined ? async () => {
        if (typeof requestId === 'string')
            deps.idem.register(requestId, key, response);
        try {
            response.result = await command();
            return { ok: true, response };
        }
        catch (error) {
            return failed(error);
        }
    } : pictures.ids === undefined ? undefined : () => inTurn(deps.promptImages.lines, id, async () => {
        const before = replayOrConflict(), { images, store } = deps.promptImages;
        if (before !== undefined)
            return before;
        const held = images.pin(pictures.ids);
        if (!held.ok)
            return refuse(409, 'image-gone', 'one or more images are no longer on this host', { images: held.missing });
        let content;
        try {
            content = await store.admitPromptContent([
                ...(text.trim() === '' ? [] : [{ type: 'text', text }]),
                ...held.items.map(({ image, type }) => ({ type: 'image', mediaType: type, data: images.dataOf(image).toString('base64') })),
            ]);
        }
        catch (error) {
            return attachmentRefusal(error) ?? undelivered(error);
        }
        finally {
            held.release();
        }
        // The store took its time: what was asked before is asked again, and from here on nothing waits.
        const still = ownerLiveSeat(deps, id);
        return replayOrConflict() ?? (still.ok ? notIdle() : still) ?? put(content);
    });
    return { ok: true, audit, deliver: () => put(), ...(run === undefined ? {} : { run }) };
}
/** Normalize either a live `GoalView` or a stored `GoalProjection` into a row's `goal` summary (never includes objective or blocker text). */
export function sessionGoalFrom(raw, live) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return undefined;
    const rec = raw;
    const snap = rec.goal !== null && typeof rec.goal === 'object' && !Array.isArray(rec.goal) ? rec.goal : rec;
    const phase = snap.phase, rounds = rec.roundsStarted, maxRounds = snap.maxGoalRounds;
    if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 0)
        return undefined;
    if (typeof maxRounds !== 'number' || !Number.isSafeInteger(maxRounds) || maxRounds < 1)
        return undefined;
    const id = typeof snap.id === 'string' && snap.id !== '' ? snap.id : undefined;
    const blocked = snap.blockedReason !== null && typeof snap.blockedReason === 'object' ? snap.blockedReason.code : undefined;
    const base = { ...(id !== undefined ? { id } : {}), rounds, maxRounds };
    if (phase === 'active')
        return live && rec.activation !== 'disarmed' ? { ...base, state: 'active' } : { ...base, state: 'stopped', why: rounds >= maxRounds ? 'round-limit' : 'disarmed' };
    if (phase === 'paused')
        return { ...base, state: 'stopped', why: 'paused' };
    if (phase === 'blocked')
        return { ...base, state: 'stopped', why: blocked === 'round-limit' ? 'round-limit' : 'blocked' };
    if (phase === 'complete')
        return { ...base, state: 'stopped', why: 'complete' };
    return undefined;
}
/** What such a goal is, in the words it was set with. They are for the page of the session that the owner opens, and for no row. */
export function objectiveFrom(raw) {
    const { goal = raw } = (raw ?? {}), { objective } = (goal ?? {});
    return typeof objective === 'string' ? objective : undefined;
}
/** A goal with what is known of its being taken up again. One that rests has not stopped: its next round is only not due yet. */
export function goalWithPickup(goal, pickup) {
    if (pickup === undefined)
        return goal;
    const { why, ...rest } = goal;
    return rests(pickup.why) && pickup.next !== undefined && why === 'disarmed' ? { ...rest, state: 'active', pickup } : { ...goal, pickup };
}
/** The most rows of this host's own sessions a list returns, and the most of those others tell of. */
export const USER_SESSIONS_MAX = 200;
/**
 * The sessions of this host the owner may read or prompt, and those other machines tell of, newest first. Whatever others tell, it
 * takes none of this host's own off the list. Where those told of have to be cut, the ones that wait for the owner or have stopped
 * stay before all others: nobody has moved them for longest. Those whose window is closed go first.
 * @param deps - the host.
 * @param filter - keep only one canvas team's sessions.
 * @returns the rows and whether the list was cut.
 */
export function listUserSessions(deps, filter = {}) {
    const rows = [];
    for (const id of deps.ids()) {
        const team = deps.team(id);
        if (filter.team !== undefined && team !== filter.team)
            continue;
        const live = deps.live(id);
        const mtimeMs = deps.mtimeMs(id), said = deps.said?.(id), asked = deps.asked?.(id) ?? [], unanswered = deps.unanswered?.(id), goal = deps.goal?.(id), wake = deps.wake?.(id), memory = live ? deps.memory?.(id) : undefined;
        const seat = live ? seatState(deps.agent(id)) : {}, queued = live ? 0 : deps.waiting?.(id) ?? 0, joined = deps.joined(id), archived = deps.archived(id), hears = joined && !archived;
        rows.push({
            id, name: deps.name(id), team, joined, live, archived, role: deps.role(id), harness: 'dsh', ...(deps.machine === undefined ? {} : { machine: deps.machine }),
            can: [...(mtimeMs !== undefined ? ['read', 'files'] : []), ...(hears ? ['say'] : []), ...(hears && deps.images === true ? ['image'] : []), ...(hears && deps.deputy === true ? ['via'] : []), ...(hears && live ? ['stop'] : []), ...(hears && deps.chooses === true ? ['model'] : []), ...(hears && deps.renames === true ? ['rename'] : []), ...(hears && deps.recalls === true ? ['recall'] : [])],
            ...(hears && deps.recalls === false ? { cannot: { recall: 'no-entry' } } : {}),
            ...standsNow(live ? atWork(deps.agent(id), deps.heardAt?.(id)) : { state: 'idle' }, asked.length > 0, () => deps.failed?.(id)), ...(asked.length > 0 ? { waiting: asked } : {}), ...(unanswered !== undefined ? { unanswered } : {}), ...(goal !== undefined ? { goal } : deps.goalUnread?.(id) === true ? { goalUnread: true } : {}), ...(wake !== undefined ? { wake } : {}), ...(memory !== undefined ? { memory } : {}),
            ...(deps.accepting?.(id) !== undefined ? { accepting: deps.accepting(id) } : {}),
            ...(live ? seat : queued > 0 ? { queued } : {}), ...(said !== undefined ? { said } : {}), ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        });
    }
    const told = (filter.team === undefined ? deps.reported?.() ?? [] : []).map((all) => {
        const { reporter, say, images, nativeImages, files, rename, renames: _, goals, ways: __, lets: ___, ...row } = all, says = deps.says?.(reporter) === true, does = deps.does?.(reporter) === true, canSay = !row.ambiguous && row.state !== 'lost' && say === true && says;
        const canRename = !row.ambiguous && row.state !== 'lost' && rename === true && !isHeldSession(all) && does;
        const canImage = row.delivery === 'native' ? nativeImages === true : images === true;
        const ways = Object.entries(turnWays(all, says, does)), cannot = ways.filter(([way, can]) => way !== 'queue' && can !== true);
        return {
            ...row, team: null, joined: false, live: row.state !== 'lost', archived: false, role: null,
            can: [...(!row.ambiguous && deps.reads?.(reporter) === true ? ['read'] : []), ...(!row.ambiguous && files === true && deps.files?.(reporter) === true ? ['files'] : []), ...(canSay ? ['say'] : []), ...(canSay && canImage ? ['image'] : []), ...(canRename ? ['rename'] : []), ...(canSay && goals === true ? ['goal'] : []), ...ways.flatMap(([way, can]) => can === true ? [way] : [])],
            ...(cannot.length > 0 ? { cannot: Object.fromEntries(cannot) } : {}),
        };
    });
    const newest = (a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const first = (row) => row.mute === 'exited' ? 2 : row.waiting !== undefined || row.state === 'stopped' ? 0 : 1;
    const kept = [...rows.sort(newest).slice(0, USER_SESSIONS_MAX), ...told.sort((a, b) => first(a) - first(b) || newest(a, b)).slice(0, USER_SESSIONS_MAX)];
    return { sessions: kept.sort(newest), truncated: kept.length < rows.length + told.length };
}
