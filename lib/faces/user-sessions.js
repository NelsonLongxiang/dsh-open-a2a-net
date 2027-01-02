/**
 * The user scope's session routes (#951 S1/S3).
 * Each route needs the control key AND the owner: an owner delegate (X-DSH-Owner-Delegate) or the browser login. A caller with
 * only the control key is refused 401, a bad, revoked or expired delegate 403. For read, prompt, and stop (#951 S3), both
 * accepted calls and content/runtime refusals (4xx/5xx) write a structured audit line (who, target when valid, server-generated
 * or validated request_id, outcome/code, never transcript text or prompt body or credentials); an accepted call commits its
 * audit line before serving or delivering and refuses 503 if the audit cannot be written.
 * @module @nelsonlongxiang/dsh-open-a2a-net/faces/user-sessions
 */
import { closeSync } from 'node:fs';
import { browserOwnerProof, keepNoLine } from "../superagent/host/owner-proof.js";
import { findSessionLogPath, readSessionPage, SESSION_ID_SHAPE, TranscriptCache, WINDOW_EXCEEDED_NEXT } from "../session-log-page.js";
import { sessionEventsView } from "../session-events.js";
import { dshEventsPage, dshLast, dshShift, readEventsPage, readsOn, standing } from "../session-events-page.js";
import { ANSWER_BODY_MAX_BYTES, askedFor, MachineAsks } from "../machine-asks.js";
import { AWAY_BYTES_MOST, lookAway, openAway } from "../machine-files.js";
import { dshOpenInfo } from "../dsh-open.js";
import { heldAnswer, heldAsks, heldLets, heldModel, heldModels, heldOpen, heldRecall, heldRename, heldStop } from "../held-session-control.js";
import { sayInWindow, SayFlights } from "../machine-say.js";
import { IMAGE_MAX_BYTES, SessionImages } from "../session-images.js";
import { OwnerReleases, releaseFile, RELEASE_POLL_MS } from "../user-session-release.js";
import { bindOwnerCancel, stopOwnerSession } from "../user-session-stop.js";
import { ownerQueue, ownerQueued, recallOwnerWords, takeOwnerWordsBack, wordsFor } from "../user-session-queue.js";
import { chooseModel, choiceIn, hostModels, modelNow, ownerModels } from "../user-session-model.js";
import { cleanSessionName, hostSessionTitle, renameOwnerSession } from "../user-session-rename.js";
import { isTranscriptBufferCapError, TRANSCRIPT_DEFAULT_LIMIT, TRANSCRIPT_ENTRY_TEXT_CAP, TRANSCRIPT_MAX_LIMIT, TRANSCRIPT_PAGE_CHARS_MAX } from "../session-transcript.js";
import { atWork, goalWithPickup, listUserSessions, newOwnerAuditRequestId, ownerOnlySpeaker, objectiveFrom, sessionGoalFrom, standsNow, OWNER_PROMPT_BODY_MAX_BYTES, OWNER_REQUEST_ID, OWNER_REQUEST_ID_HEADER, PromptIdempotency, ownerSeat, ownerLiveSeat, ownerSeatState, goalCommand, prepareOwnerPrompt } from "../user-sessions.js";
import { answerOwnerAsk } from "../user-session-answer.js";
import { askOwnHost } from "../own-request.js";
import { sessionTemplates } from "../session-templates.js";
import { scheduleRow, USER_SCHEDULES_MAX } from "../user-schedules.js";
import { thrown } from "../unattended.js";
import { registerFace } from "./route-policy.js";
import { registerTeamSayFaces } from "./team-say.js";
import { readMachineReport, REPORT_BODY_MAX_BYTES, REPORTED_ID_SHAPE, reporterOf, SAID_MAX } from "../machine-reports.js";
import { mergeMachineStats } from "../machine-stats.js";
import { BYTES_MOST, FileRefusal, handsOver, lookInto, ofSession, openFile, partAsked, sendPart } from "../workspace-files.js";
/** How long one list may spend on reading logs for the last words in them before it begins another, and how long on one log. */
const LISTEN_MS = 100, LOG_MS = 250;
/** Goes with every hint that may have somebody open a large session there. */
const PAGE_LOADS_ANY = 'The host\'s own page loads a session whatever room there is for it, and a host that runs out of memory ends, with every session on it';
/**
 * #282 S1: map a user-session control-face refusal code to one concrete next step the caller can take.
 * Never leaks tokens, credentials, or internal file paths.
 */
export function userSessionRefusalNext(code, why) {
    switch (code) {
        case 'method':
            return 'use the HTTP method that error names: at these addresses GET reads and POST does something';
        case 'report':
            return 'send { machine: { id, name }, home, sessions: [...] } as a2a-net user report does, with the named field put right';
        case 'machines-full':
            return 'stop the report of a machine that is no longer needed; it is forgotten after seven days';
        case 'machine':
            return 'report the sessions of this machine first (POST /__dsh_a2a/user/sessions), as a2a-net user report --interval does';
        case 'not-readable':
            return 'keep `a2a-net user report --interval 60` of this version running on the machine of the session; GET /__dsh_a2a/user/sessions names the machine, and `can` says when its sessions can be read';
        case 'machine-silent':
            return 'try again; if it stays so, look at `a2a-net user report` on the machine of the session';
        case 'owner-auth-unavailable':
            return 'restore or upgrade the host DSH browser owner auth service, then retry';
        case 'owner-delegate':
            return 'pass a valid X-DSH-Owner-Delegate token (or retry as the logged-in DSH browser owner) and ensure delegate audit storage is writable';
        case 'owner-delegate-scope':
            return 'use an owner-delegate token whose scope includes this user-session action, or retry from a logged-in DSH browser owner session';
        case 'on-behalf-of':
            return 'pass a valid on-behalf-of header containing both id and name, then retry';
        case 'owner-proof':
            return 'retry with an authorized X-DSH-Owner-Delegate token or from a logged-in DSH browser owner session';
        case 'audit':
            return 'check host owner-delegate audit storage permissions and disk space, then retry';
        case 'member-accept':
            return 'check the host member acceptance store permissions and readability, then retry';
        case 'id':
            return 'pass a valid session id (session-…) from GET /__dsh_a2a/user/sessions and retry; a session of another machine is read with format=events';
        case 'before':
            return 'pass before as a non-negative integer within range (or omit before) and retry';
        case 'at':
            return 'pass at as the seq of the answer the file is named in, as the page of the session gave it, or leave it out for what lies in the folder of the session';
        case 'after':
            return 'pass after with format=events and without before, as the seq of the newest event you have, or leave it out for a whole page';
        case 'limit':
            return `pass limit as an integer between 1 and ${String(TRANSCRIPT_MAX_LIMIT)} and retry`;
        case 'chars':
            return `pass chars as an integer between 1 and ${String(TRANSCRIPT_PAGE_CHARS_MAX)} and retry`;
        case 'skip':
            return 'to read on in one text pass format=events&before=<its seq + 1>&limit=1&skip=<how many characters of it to pass over>';
        case 'no-log':
            return 'verify the session id with GET /__dsh_a2a/user/sessions or check live state via GET /__dsh_a2a/user/session/state?id=<id>';
        case 'too-large':
            return 'use GET /__dsh_a2a/user/session/state?id=<id> (or narrow limit/chars) instead of pulling the oversized log';
        case 'window-exceeded':
            return WINDOW_EXCEEDED_NEXT;
        case 'unreadable':
            return 'check session state via GET /__dsh_a2a/user/session/state?id=<id> and inspect host log readability before retrying';
        case 'unknown-session':
            return 'run GET /__dsh_a2a/user/sessions to list live or joined session ids on this host, then retry';
        case 'ambiguous-session':
            return 'more than one machine reports this session id; stop the duplicate reporter and wait for one report before retrying';
        case 'archived':
            return 'restore the session from the workspace archive and send again, or target an active (unarchived) joined session from GET /__dsh_a2a/user/sessions';
        case 'not-joined':
            return 'have the session join the A2A network before sending an owner prompt or stop';
        case 'not-live':
            switch (why) {
                case 'memory':
                    return `retry when sessions at work on the host have gone to sleep; one whose log alone is over the limit named in error needs a higher wakeMemoryBudgetMiB or a larger heap for the host. ${PAGE_LOADS_ANY}`;
                case 'excluded':
                    return `the host is set never to load this session by itself (wakeExcludeSessions): open it there when there is room for it, then retry. ${PAGE_LOADS_ANY}`;
                case 'loading':
                    return 'retry in a little while, with the same request_id if it had one: the host goes on loading the session';
                case 'reset':
                    return 'have the owner look in the host whether its last reset is over: one that is not is ended in the dialog of the reset plugin there; else retry. GET /__dsh_a2a/user/session/reset?id=<id> says it too, to a delegate that may reset (session.reset)';
                case 'failed':
                    return 'open the session in the host, where what kept it from being loaded shows too, then retry';
                default:
                    return 'open the session in the host, then retry';
            }
        case 'no-model-api':
            return 'choose the model in the DSH host UI: this host does not let its plugins do it';
        case 'model':
            return 'pass provider and model as GET /__dsh_a2a/user/session/model?id=<id> lists them: the provider and the id of one row';
        case 'effort':
            return 'pass effort as the id of one of the efforts of that row, or leave it out for what the model does by itself';
        case 'models':
            return 'look at the providers in the settings of the DSH host UI, then read GET /__dsh_a2a/user/session/model?id=<id> again';
        case 'model-unavailable':
            return 'read GET /__dsh_a2a/user/session/model?id=<id> for the models there are now and the efforts each has, then choose again';
        case 'model-unconfirmed':
            return 'read GET /__dsh_a2a/user/session/model?id=<id> after a while: current says which model the session has. At work it may say so only with its next answer';
        case 'no-model':
            return why === 'older' ? 'install this release of a2a-net on that machine and start its a2a-net user report again; until then choose the model in the window of the session itself'
                : 'choose the model where the session itself runs';
        case 'model-failed':
            return 'choose again, the same request_id will do: that waits for a reset under way. After it GET /__dsh_a2a/user/session/model?id=<id> says in current which model the session has';
        case 'not-saved':
            return 'configure and check write permissions for the host release store, then retry';
        case 'action':
            return 'pass action: "arm" or "withdraw" in the POST /__dsh_a2a/user/session/release JSON body; POST /__dsh_a2a/user/session/queue knows "withdraw" alone';
        case 'key':
            return 'pass the key of one of the items of GET /__dsh_a2a/user/session/queue?id=<id>';
        case 'ticket':
            return 'say on the team page what becomes of the ticket, or under the request what to do with it; what is said to the member of a ticket goes along with the ticket';
        case 'taken':
            return 'read GET /__dsh_a2a/user/session/queue?id=<id> for what still waits; POST /__dsh_a2a/user/session/stop ends the turn under way';
        case 'no-queue-api':
            return 'look at the session in the DSH host UI; this host does not show its plugins what waits for a session';
        case 'withdraw-failed':
            return 'read GET /__dsh_a2a/user/session/queue?id=<id> to see whether the words still wait, then retry with a fresh request_id';
        case 'queue':
            return 'pass queue: "keep" or "drop" in the POST /__dsh_a2a/user/session/reset JSON body, or leave it out when nothing waits';
        case 'queued':
            return 'read GET /__dsh_a2a/user/session/queue?id=<id> for what waits, then send the reset again with queue: "keep" or "drop"';
        case 'resetting':
            return 'read GET /__dsh_a2a/user/session/reset?id=<id>: last says how far it is';
        case 'unfinished':
            return 'end the earlier reset with the reset plugin in the DSH host UI (it lists what it did not finish), then look again';
        case 'not-resettable':
            return 'this session is not reset here: error has the reason';
        case 'no-reset-plugin':
            return 'install or upgrade the plugin dsh-session-inplace-reset on this host; until then start a new session in the DSH host UI';
        case 'then':
            return 'pass then: "steer", "queue", or "trigger" when arming a release';
        case 'expires':
            return 'pass expires_hours > 0 and <= 168 when arming a release';
        case 'when':
            return 'pass when as idle:10..1440 or an ISO at: timestamp 5 minutes to 7 days ahead and before expiry';
        case 'full':
            return 'withdraw an armed release via POST /__dsh_a2a/user/session/release { action: "withdraw", release } before arming another';
        case 'no-release':
            return 'run GET /__dsh_a2a/user/session/releases to list existing release ids, then retry';
        case 'not-armed':
            return 'inspect GET /__dsh_a2a/user/session/releases — only armed releases can be withdrawn';
        case 'mode':
            return 'pass mode: "steer", "queue", or "trigger" in the prompt body and retry';
        case 'text':
            return 'pass a non-empty text string in the JSON body and retry';
        case 'text-too-long':
            return 'shorten text to stay within the owner prompt character cap and retry';
        case 'time-zone':
            return 'pass time_zone as the browser has it (Intl.DateTimeFormat().resolvedOptions().timeZone), or leave it out, and retry';
        case 'speaker':
            return 'leave speaker out; or, with words sent now (POST /__dsh_a2a/user/session/prompt), pass speaker: { kind: "owner" or "agent", id, name } (with optional via: { id, name } on "owner")';
        case 'queue-full':
            return 'send it again once some of them have gone in, or take one back (POST /__dsh_a2a/user/session/recall)';
        case 'speaker-not-open':
            return 'have an agent say it for the colleague (speaker.kind "agent", or no speaker); the seat then sees that an agent speaks. To a session on another machine an agent speaks once the owner has opened it to that one (POST /__dsh_a2a/user/session/lets), with the same delegate';
        case 'owner-voice-required':
            return 'leave speaker out unless the owner typed these words on your page; such a page sends them with a delegate for that alone (a2a-net user pair --scope session.owner-voice, which the owner allows in the workbench) or from the owner\'s own browser login';
        case 'owner-delegate-required':
            return 'open it with a delegate whose scope names session.owner-voice (a2a-net user pair --scope session.owner-voice, which the owner allows in the workbench); closing it needs none';
        case 'on':
            return 'pass on: true to open the session to this agent, or on: false to close it';
        case 'agent':
            return 'pass agent: { id, name }: the number the agent has where its words come from, and the name its words are led by';
        case 'owner-deputy-required':
            return 'send speaker.via only with a delegate whose scope names session.owner-deputy (a2a-net user pair --scope session.owner-deputy, which the owner allows in the workbench)';
        case 'owner-deputy-not-open':
            return 'speaker.via is for sessions on this host only; a window on another machine takes only the owner\'s own words without via';
        case 'deputy-goal':
            return 'say it in words: the session then sees who speaks for the owner, and sets the goal itself';
        case 'request-id':
            return 'pass request_id matching 1..64 characters of letters, digits, or . _ : - (or omit request_id)';
        case 'request-id-conflict':
            return 'generate a fresh request_id for new payload content (or resend the identical request to replay)';
        case 'busy':
            return 'wait for the session to become idle (check GET /__dsh_a2a/user/session/state?id=<id>) or end its turn with POST /__dsh_a2a/user/session/stop; a prompt may go in meanwhile with mode "steer"/"queue"';
        case 'no-idle-signal':
            return 'check GET /__dsh_a2a/user/session/state?id=<id> or use mode "steer"/"queue" instead of "trigger"';
        case 'state-unavailable':
            return 'wait briefly and inspect GET /__dsh_a2a/user/session/state?id=<id> before retrying stop';
        case 'no-cancel-api':
            return 'stop the running session directly in the DSH host UI (this host does not expose per-session cancellation)';
        case 'stop-unconfirmed':
            return 'check GET /__dsh_a2a/user/session/state?id=<id> (for a session on another machine its state in GET /__dsh_a2a/user/sessions, or its window) to verify whether the session stopped before retrying with a new request_id';
        case 'no-stop':
            return why === 'older' ? 'install this release of a2a-net on that machine and start its a2a-net user report again; until then press Escape in the window of the session itself'
                : why === 'no-server' ? 'press Escape in its window; to end its turns from here, open Codex there in a terminal that does not run as administrator, and without --no-daemon'
                    : 'press Escape in the window of the session itself';
        case 'no-recall':
            return why === 'older' ? 'install this release of a2a-net on that machine and start its a2a-net user report again'
                : why === 'no-server' ? 'check that Codex is reachable on that machine and retry'
                    : 'this session does not support recalling queued messages from here';
        case 'no-lets':
            return why === 'older' ? 'install this release of a2a-net on that machine and start its a2a-net user report again' : 'this session takes no words from here, so there is nothing to open';
        case 'recall-unconfirmed':
            return 'read GET /__dsh_a2a/user/session?id=<id>&format=events to check whether the message is still in queued before deciding';
        case 'said':
            return 'pass said as the request_id of one of the queued owner messages on GET /__dsh_a2a/user/session';
        case 'deliver-failed':
            return 'inspect GET /__dsh_a2a/user/session/state?id=<id> and retry with a fresh request_id once the session is healthy';
        case 'path':
            return 'pass path as it stands in GET /__dsh_a2a/user/session/files?id=<id>, from the session\'s folder on with / between the names';
        case 'no-folder':
            return 'see on the host whether the folder the session works in is still there';
        case 'not-found':
            return 'see what there is with GET /__dsh_a2a/user/session/files?id=<id>&path=<folder>, then retry';
        case 'outside':
            return 'only what lies in the folder the session works in is shown, without following links; a file elsewhere only when at= names the answer in which the session handed it over, for a delegate whose scope has session.handed as well. Else have the session put a copy into its folder';
        case 'sealed':
            return 'look at it on the machine itself: files named like keys or passwords do not leave it this way';
        case 'not-a-file':
            return 'for a folder ask GET /__dsh_a2a/user/session/files?id=<id>&path=<folder>, which lists its names';
        case 'range':
            return 'ask for one part within the size of the file, which is in bytes';
        case 'no-template-plugin':
            return 'install the plugin dsh-prompt-templates on this host; prompt templates are kept there';
        case 'browser':
            return 'pass browser: { id, name }: a random id that this one browser keeps, and a name its owner knows it by';
        case 'browser-asks':
            return 'the owner presses 「允许」 in the box on that machine when the code in it is the one in confirm; send the same again every few seconds meanwhile';
        case 'browser-refused':
            return 'use a browser the owner has let in at that machine; this one may ask again ten minutes after it was refused';
        case 'command':
            return 'type a command in the window of the session itself';
        case 'window':
            return 'look at the window of the session on its machine (why says what stands in the way), then ask again';
        case 'answers':
            return 'send answers matching every question id of the waiting ask, with selected option labels from its options and optional custom text';
        case 'not-held': return 'this session was not opened by a2a-net and is read-only here; speak to it in its own window or open a session with a2a-net user report --open';
        case 'option': return 'pass one of the option keys listed in asks[].options on GET /__dsh_a2a/user/sessions and retry';
        case 'unknown-machine': return 'choose an online machine listed in machines on GET /__dsh_a2a/user/session/open (running a2a-net user report --open) and retry';
        case 'harness': return 'choose a harness installed on that machine as listed in machines[].opens on GET /__dsh_a2a/user/session/open';
        case 'not-signed-in': return 'sign in to that harness CLI on the target machine first, then retry opening a session';
        case 'folder': return 'choose one of the allowed directories listed in machines[].folders on GET /__dsh_a2a/user/session/open; together with session leave folder out: that one keeps its own';
        case 'session': return 'pass the id of one of machines[].closed on GET /__dsh_a2a/user/session/open, with the machine and home it stands under';
        case 'name': return 'pass a single-line name without control characters (up to 100 characters for rename; up to 200 for open, matching machines[].closed when resuming)';
        case 'older': return 'install this release of a2a-net on that machine and start its a2a-net user report again';
        case 'no-rename-api': return 'rename the session in the DSH host UI: this host does not expose the session-title service';
        case 'rename-failed': return 'check a2a/plugin.log on this host and retry renaming with a fresh request_id';
        case 'rename-unconfirmed': return 'check GET /__dsh_a2a/user/sessions (or the session window on that machine) to see whether the name changed before retrying with a new request_id';
        case 'in-window': return 'speak to it in that window, or close the window first; GET /__dsh_a2a/user/sessions says in can whether words can be sent there';
        case 'workspace': return 'choose one of the existing DSH workspaces listed in here.workspaces on GET /__dsh_a2a/user/session/open';
        case 'preset': return 'choose one of the installed presets listed in here.presets on GET /__dsh_a2a/user/session/open, or omit preset';
        case 'open-failed': return 'check a2a/plugin.log on this DSH host for why the session could not be opened, then retry';
        case 'no-open-api': return 'upgrade DSH on this host to a release that exposes sessionController.create and workspaceRegistry';
        case 'failed': return 'check the reporting machine log (a2a-net user report --open) and retry';
        case 'gone':
            return 'check GET /__dsh_a2a/user/sessions for what this session is asking now';
        case 'images':
            switch (why) {
                case 'type': return 'upload a PNG, JPEG, or WebP image (detected by file header) as the raw request body';
                case 'size': return `keep each image within ${String(IMAGE_MAX_BYTES)} bytes (5 MiB) and retry`;
                case 'number': return 'pass between 1 and 4 image ids in images, or omit images';
                default: return 'pass images as an array of 1 to 4 32-character hex image ids returned by POST /__dsh_a2a/user/session/image';
            }
        case 'no-images':
            return why === 'model'
                ? 'switch this session to a model that supports image input (POST /__dsh_a2a/user/session/model), then upload again'
                : 'check GET /__dsh_a2a/user/sessions: only sessions whose can includes "image" accept images';
        case 'image-gone':
            return 're-upload the missing image ids in images via POST /__dsh_a2a/user/session/image, then resend the prompt with the same request_id';
        case 'image-sending':
            return 'wait a few seconds and send the same prompt again with the same request_id; sent/total reports transfer progress';
        case 'image-lost':
            return 'nothing was typed; resend the prompt (with the same request_id if you like) to try the transfer again';
        case 'no-schedules':
            return why === 'version'
                ? 'upgrade the host schedule plugin (@deepseek-ai/dsh-schedule) to a release that exposes catalog(), then retry'
                : 'install or enable the host schedule plugin (@deepseek-ai/dsh-schedule) on this host to view schedules here';
        case 'schedules-failed':
            return 'check a2a/plugin.log on this host for why the schedule catalog could not be read, then retry';
        default:
            return 'inspect the error above and retry with valid user-session parameters';
    }
}
function withRefusalNext(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return value;
    const record = value;
    if (record.ok !== false)
        return value;
    if (typeof record.next === 'string' && record.next.trim() !== '')
        return value;
    const code = typeof record.code === 'string' ? record.code : '';
    return { ...record, next: userSessionRefusalNext(code, record.why) };
}
const sendJson = (res, status, value, extraHeaders) => {
    const payload = JSON.stringify(withRefusalNext(value));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...extraHeaders });
    res.end(payload);
};
/** A body as it is; undefined when it is longer than `most`, with the rest of it still to come. */
async function rawBody(req, most) {
    const pieces = [];
    let size = 0;
    for await (const piece of req.iterator({ destroyOnReturn: false })) {
        if ((size += piece.length) > most)
            return undefined;
        pieces.push(piece);
    }
    return Buffer.concat(pieces, size);
}
/** Resolve an optional caller-provided request_id from explicit field or X-DSH-Request-Id header (#951 S3). */
function resolveHeaderRequestId(rawHeader) {
    if (rawHeader === undefined)
        return { ok: true, value: undefined };
    if (typeof rawHeader !== 'string' || !OWNER_REQUEST_ID.test(rawHeader))
        return { ok: false };
    return { ok: true, value: rawHeader };
}
function resolveRequestIdForAction(explicitRaw, headerRaw) {
    if (explicitRaw !== undefined && explicitRaw !== null) {
        if (typeof explicitRaw === 'string' && OWNER_REQUEST_ID.test(explicitRaw)) {
            return { ok: true, auditRequestId: explicitRaw, clientRequestId: explicitRaw };
        }
        return { ok: false, auditRequestId: newOwnerAuditRequestId() };
    }
    const hdr = resolveHeaderRequestId(headerRaw);
    if (!hdr.ok)
        return { ok: false, auditRequestId: newOwnerAuditRequestId() };
    return { ok: true, auditRequestId: hdr.value ?? newOwnerAuditRequestId(), ...(hdr.value !== undefined ? { clientRequestId: hdr.value } : {}) };
}
function auditRefusal(proof, action, target, requestId, code) {
    proof.commit({
        action,
        ...(isReported(target) || (typeof target === 'string' && SESSION_ID_SHAPE.test(target)) ? { target } : {}),
        request_id: requestId,
        outcome: 'refused',
        code,
    });
}
/** Answer a request. One that was refused before anything was done leaves a line too. */
function answer(res, proof, action, target, { status, response }, requestId, begun) {
    if (status >= 400 && !begun)
        auditRefusal(proof, action, target, requestId, String(response.code));
    sendJson(res, status, response, { 'X-DSH-Request-Id': requestId });
}
/** What a request with a broken body leaves in the audit: that one came. @returns to be called once the body was read. */
function unlessRead(req, res, proof, action) {
    const given = resolveHeaderRequestId(req.headers[OWNER_REQUEST_ID_HEADER]), requestId = given.ok && given.value !== undefined ? given.value : newOwnerAuditRequestId();
    let read = false;
    res.once('finish', () => { if (!read)
        auditRefusal(proof, action, undefined, requestId, res.statusCode === 413 ? 'body-too-large' : res.statusCode === 500 ? 'deliver-failed' : [401, 403, 503].includes(res.statusCode) ? 'owner-proof' : 'bad-body'); });
    return () => { read = true; };
}
/** What was said under `fields` stands under in the audit. */
const promptAction = ({ id, mode }) => isReported(id) ? 'prompt-window' : mode === 'queue' || mode === 'steer' || mode === 'trigger' ? `prompt-${mode}` : 'prompt';
const NO_REQUEST_ID = { status: 400, response: { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' } };
/** @param asleep - why the session is not loaded. */
const seatRefusal = ({ status, code, error }, asleep) => ({ status, response: { ok: false, code, error, ...(code === 'not-live' ? asleep : {}) } });
/** Whether an id is that of a session another machine tells of. */
const isReported = (id) => typeof id === 'string' && REPORTED_ID_SHAPE.test(id);
/** A whole number in range from a query value; undefined when absent, null when present but wrong. */
function intParam(value, min, max) {
    if (value === null)
        return undefined;
    if (!/^\d{1,16}$/.test(value))
        return null;
    const n = Number(value);
    return n >= min && n <= max ? n : null;
}
/**
 * Register the owner session routes.
 * @param webServer - the host's web server.
 * @param d - what they need from the host.
 * @returns whether an owner release is armed for a session.
 */
export function registerUserSessionFaces(webServer, d) {
    const cache = d.transcriptCache ?? new TranscriptCache();
    const idem = d.idem ?? new PromptIdempotency();
    const hostDeps = {
        live: (id) => d.liveSessions.has(id),
        joined: (id) => d.joinedSessions.has(id),
        archived: d.archived,
        agent: (id) => d.liveSessions.get(id),
        role: d.roleOf,
        taint: d.taint,
        ticketNotice: (id, text) => d.ticketNotice?.(id, text),
        prompted: (id, text) => { d.prompted?.(id, text); },
        command: (id, text) => goalCommand(() => d.ctx.get('commands'), d.liveSessions.get(id), text),
        deputyConfirm: () => d.deputyConfirm?.() ?? [],
        idem,
    };
    /** A turn is stopped wherever the host runs it: also in a session that a reset left so that nothing is said to it. */
    const atWorkHere = (id) => hostDeps.agent(id) ?? loaded(id);
    const stopDeps = { ...hostDeps, live: (id) => atWorkHere(id) !== undefined, agent: atWorkHere, idem: new PromptIdempotency() };
    const answerIdem = new PromptIdempotency(), openIdem = new PromptIdempotency(), renameIdem = new PromptIdempotency(), recallIdem = new PromptIdempotency(), letsIdem = new PromptIdempotency(), asksIdem = new PromptIdempotency();
    const queue = d.queue === undefined ? undefined : { ...d.queue, agent: hostDeps.agent, joined: hostDeps.joined }, takenBack = new PromptIdempotency();
    /** One of the host's services; undefined also while its provider is inactive. */
    const service = (name) => { try {
        return d.ctx.get(name);
    }
    catch {
        return undefined;
    } };
    /** The host's store for images in its own sessions' prompts, where it has one. */
    const attachments = () => {
        const svc = service('attachments');
        return typeof svc?.admitPromptContent === 'function' ? svc : undefined;
    };
    const models = () => hostModels(service), chosen = new PromptIdempotency();
    const releases = d.releasePath === undefined ? undefined : new OwnerReleases(releaseFile(d.releasePath), {
        deps: hostDeps,
        delegateActive: id => d.ownerDelegates?.scheduledDelegateActive(id) === true,
        wake: d.wake,
        auditTimer: fields => d.ownerDelegates?.auditReleaseTimer(fields) === true,
        warn: message => d.warn?.(message),
    });
    if (releases !== undefined) {
        d.ctx.on('agent/status', ({ agent }) => releases.noteStatus(String(agent.id)));
        d.ctx.on('agent/disposed', ({ agent }) => releases.noteStatus(String(agent.id)));
        d.ctx.effect(() => {
            const timer = setInterval(() => releases.tick(), RELEASE_POLL_MS);
            return () => clearInterval(timer);
        }, 'a2a: user session release timer');
    }
    const prove = (req, res) => {
        const proof = browserOwnerProof(service('connection'), req, { deferAudit: true });
        if (!proof.ok) {
            sendJson(res, proof.status, proof);
            return undefined;
        }
        return proof;
    };
    /** Read the body of a request that says something to one seat; a seat that sleeps is loaded before `use` runs, and as that may take half a minute, the owner is proved again. */
    const readSeatBody = (req, res, use, maxBytes, loads = () => true) => d.readJsonBody(req, res, body => {
        if (typeof body.id !== 'string' || !SESSION_ID_SHAPE.test(body.id) || d.awaken === undefined || !loads(body))
            return use(body);
        return d.awaken(body.id).then(asleep => prove(req, res) === undefined ? undefined : use(body, asleep)).catch((error) => {
            d.warn?.(`a2a: a session request failed: ${String(error)}`);
            if (!res.headersSent)
                sendJson(res, 500, { ok: false, code: 'deliver-failed', error: 'the request failed on this host' });
        });
    }, maxBytes);
    /** The answer to that request: of a seat that is not loaded it says why. */
    const withWhy = (answer, asleep) => answer.code === 'not-live' ? { ...answer, ...asleep } : answer;
    const auditRefused = (res) => sendJson(res, 503, { ok: false, code: 'audit', error: '审计记录写不进去，未执行操作。' });
    const asks = new MachineAsks(undefined, message => d.warn?.(message));
    const sessionImages = new SessionImages(), imageLines = new Map();
    const sayFlights = new SayFlights();
    let schedulesStoredAt = -Infinity;
    d.ctx.effect(() => () => { asks.end(); sessionImages.clear(); }, 'a2a: questions for the sessions of other machines');
    /** What the host says when it is asked; nothing when it cannot. */
    const hostSays = (asked) => { try {
        return asked();
    }
    catch {
        return undefined;
    } };
    /** A session as the host has it in memory, whether this plugin may speak to it now or not. */
    const loaded = (id) => service('agents')?.get?.(id);
    /** The model a session of this host has: a loaded one says it, of any other the host's list. */
    const choiceOf = (id) => { const agent = loaded(id); return agent === undefined ? d.asleepRow?.(id)?.choice : hostSays(() => agent.model?.current?.()); };
    /** The refusal when the host knows that the model a session runs on takes no images; undefined also when it cannot say. */
    const modelImageRefusal = async (id) => {
        if (loaded(id) === undefined && choiceOf(id) === undefined)
            await d.readStored?.();
        const choice = choiceOf(id);
        if (choice == null)
            return undefined;
        const llm = service('llm');
        try {
            const info = await llm?.resolveModelInfo?.(choice.provider, choice.model);
            if (info?.inputModalities === undefined || info.inputModalities.includes('image'))
                return undefined;
            return { ok: false, status: 409, code: 'no-images', why: 'model', error: `model "${choice.model}" does not accept images; switch to a model that supports images` };
        }
        catch {
            return undefined;
        }
    };
    /** The goal of a session of this host, how it stands and in its own words: a loaded one is asked, of any other the host's list says it. */
    const goalHere = (id) => {
        const agent = loaded(id), told = agent === undefined ? undefined : hostSays(() => service('goals')?.get?.(agent));
        return agent === undefined ? d.asleepRow?.(id) ?? {} : { goal: sessionGoalFrom(told, true), objective: objectiveFrom(told) };
    };
    /** The host's list says `null` of a session without a goal. One it says nothing of may have one. */
    const goalUnread = (id) => service('goals') !== undefined && loaded(id) === undefined && d.asleepRow?.(id)?.goalRead !== true;
    const goalOf = (id) => { const { goal } = goalHere(id), pickup = d.pickup?.(id); return goal === undefined ? undefined : goalWithPickup(goal, pickup); };
    /**
     * How a session of this host stands: as a loaded one holds it, or as the log of one that rests says, and the host's list where the newest page of it
     * names no model. A page is read of any session here, so this asks the host for the session too, not the network: one that has not joined is loaded as well.
     */
    const standsHere = (id, path, told = {}) => {
        const agent = loaded(id), choice = agent !== undefined || told.model === undefined ? choiceOf(id) : undefined;
        const works = agent === undefined ? { state: 'idle' } : atWork(agent, d.heardAt?.(id)), from = agent === undefined ? path : sessionEventsView(agent.session), { goal, objective } = goalHere(id);
        const stands = { ...told, ...(goal === undefined ? {} : { goal: { id: goal.id, objective } }), ...standsNow(works, (d.asked?.(id) ?? []).length > 0, () => dshLast(from, 0, LOG_MS).failed), ...(choice ? { model: choice.model, effort: choice.reasoningEffort } : {}) };
        const host = service('sessionProjections');
        const held = agent === undefined ? undefined : hostSays(() => host?.snapshot?.(agent.session, ['contextPressure', 'todos']).values);
        if (held === undefined)
            return standing(stands);
        const { pressureTokens, projectedTokens = pressureTokens, contextWindow } = (held.contextPressure ?? {});
        return standing({ ...stands, context: { used: projectedTokens, window: contextWindow }, todos: held.todos });
    };
    const dshOpen = d.dshOpen === undefined ? undefined : {
        service,
        ...d.dshOpen,
        joined: id => d.joinedSessions.has(id),
        mtimes: () => new Map(d.scanSessionLogList().map(row => [row.id, row.mtimeMs])),
        has: id => loaded(id) !== undefined || d.scanSessionLogList().some(row => row.id === id),
        warn: message => d.warn?.(message),
    };
    const heldDeps = { reports: d.machineReports, asks, stopIdem: stopDeps.idem, answerIdem, openIdem, renameIdem, recallIdem, modelIdem: chosen, letsIdem, asksIdem, ...(dshOpen !== undefined ? { dshOpen } : {}), warn: message => d.warn?.(message), auditRefusal };
    const sendHeld = (res, out, reqId) => { if (out.auditRefused)
        auditRefused(res);
    else
        sendJson(res, out.status, out.response, { 'X-DSH-Request-Id': reqId }); };
    /** A page of what a session did: from its log here, or from the machine that tells of it. The newest says how it stands. */
    const eventsOf = async (id, asked) => {
        if (SESSION_ID_SHAPE.test(id)) {
            try {
                const path = findSessionLogPath(d.sessionLogRoots(), id);
                if (path === undefined)
                    return { status: 404, code: 'no-log', error: 'no log artifact for this session' };
                const page = dshEventsPage(path, asked);
                const queued = asked.before === undefined && queue !== undefined ? ownerQueued(queue, id, asked) : undefined;
                return asked.before === undefined ? { ...page, ...(queued !== undefined ? { queued } : {}), now: standsHere(id, path, page.now) } : page;
            }
            catch (error) {
                return isTranscriptBufferCapError(error) ? { status: 413, code: 'too-large', error: 'the session log is too large to read' } : { status: 500, code: 'unreadable', error: 'the session log could not be read' };
            }
        }
        const { machine, reporter, state, why, since, activeAt, ambiguous } = d.machineReports?.sessions().find(row => row.id === id) ?? {};
        if (machine === undefined || reporter === undefined)
            return { status: 404, code: 'unknown-session', error: 'no machine tells of this session here' };
        if (ambiguous)
            return { status: 404, code: 'not-readable', error: 'more than one report has this session id' };
        const brought = asks.hears(reporter) ? await asks.ask(reporter, id, asked) : {}, page = brought === undefined ? undefined : readEventsPage(brought.page) ?? null;
        if (page && asked.skip !== undefined && !readsOn(page))
            return { status: 404, code: 'not-readable', error: `the a2a-net on ${machine.name} is too old to read on in a text: upgrade it there` };
        // An older program brings the page alone: how the session stood at its last report has to do.
        if (page)
            return asked.before === undefined ? { ...page, now: page.now?.state === undefined ? { ...standing({ state, why, since, activeAt }), ...page.now } : page.now } : page;
        return page === null ? { status: 404, code: 'not-readable', error: `${machine.name} cannot read this session for you now` } : { status: 504, code: 'machine-silent', error: `${machine.name} did not answer in time` };
    };
    let heard = new Map();
    /** What a loaded session says, with the place it names as the pages have it. */
    const onPages = (id, said) => {
        const { failed } = said, path = failed?.after === undefined ? undefined : hostSays(() => findSessionLogPath(d.sessionLogRoots(), id)), shift = path === undefined ? 0 : hostSays(() => dshShift(path)) ?? 0;
        return shift === 0 ? said : { ...said, failed: { ...failed, after: failed.after + shift } };
    };
    /** Read again what has changed, the newest first. What one list has no time for, a later one reads. */
    const lastWords = (ids, mtimes) => {
        const until = Date.now() + LISTEN_MS, last = (id) => mtimes.get(id) ?? 0;
        return heard = new Map([...ids].sort((a, b) => last(b) - last(a)).map((id) => {
            const agent = (d.liveSessions.get(id) ?? loaded(id)), before = heard.get(id), at = mtimes.get(id);
            if (agent !== undefined)
                return [id, onPages(id, dshLast(sessionEventsView(agent.session), SAID_MAX))];
            if (at === undefined || at === before?.at || Date.now() > until)
                return [id, before ?? {}];
            try {
                const path = findSessionLogPath(d.sessionLogRoots(), id);
                return [id, { at, ...(path === undefined ? {} : dshLast(path, SAID_MAX, LOG_MS)) }];
            }
            catch {
                return [id, { at }];
            }
        }));
    };
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/sessions',
        handler: d.controlRoute((req, res) => {
            const reports = d.machineReports;
            if (req.method === 'POST' && reports !== undefined) {
                const proof = prove(req, res);
                if (proof === undefined)
                    return;
                d.readJsonBody(req, res, body => {
                    const read = readMachineReport(body);
                    if (typeof read === 'string') {
                        sendJson(res, 400, { ok: false, code: 'report', error: `${read} is missing or not as it should be` });
                        return;
                    }
                    const { report, left } = read, by = proof.delegate?.id ?? '';
                    // A machine reports every minute: the audit keeps when it began to and when another delegate went on with it, not each time.
                    if (reports.hears(reporterOf(report.machine.id, report.home), by))
                        keepNoLine(req);
                    else if (!proof.commit({ action: 'session.report', machine: report.machine.id })) {
                        auditRefused(res);
                        return;
                    }
                    if (!reports.take(report, by)) {
                        sendJson(res, 409, { ok: false, code: 'machines-full', error: 'too many machines report here' });
                        return;
                    }
                    // What the owner has closed to an agent while the machine was away, and what was opened with a delegate that has ended since.
                    const close = reports.closes(reporterOf(report.machine.id, report.home));
                    sendJson(res, 200, { ok: true, machine: report.machine, count: report.sessions.length, ...(left.length > 0 ? { left } : {}), ...(close.length > 0 ? { close } : {}) });
                }, REPORT_BODY_MAX_BYTES, true);
                return;
            }
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const team = new URL(req.url ?? '/', 'http://x').searchParams.get('team') ?? undefined;
            const logs = d.scanSessionLogList(), mtimes = new Map(logs.map(row => [row.id, row.mtimeMs])), sizes = new Map(logs.map(row => [row.id, row.sizeBytes])), ids = [...new Set([...d.liveSessions.keys(), ...d.joinedSessions.list()])];
            const words = lastWords(ids, mtimes), machine = d.machine?.(), wake = d.wakes?.();
            const listed = listUserSessions({
                ...hostDeps,
                accepting: id => d.memberAccept?.get(id),
                ids: () => ids,
                said: id => words.get(id)?.said, failed: id => words.get(id)?.failed, unanswered: id => words.get(id)?.unanswered, goal: goalOf, goalUnread, wake: id => wake?.(id, sizes.get(id)), memory: id => d.sessionMemory?.(id, sizes.get(id)), asked: id => d.asked?.(id) ?? [],
                machine,
                name: id => { const agent = d.liveSessions.get(id); return agent === undefined ? d.asleepRow?.(id)?.name ?? id : d.nameOf(agent); },
                team: id => { const agent = d.liveSessions.get(id); return agent === undefined ? d.asleepRow?.(id)?.team ?? null : d.teamOf(agent); },
                mtimeMs: id => mtimes.get(id), heardAt: id => d.heardAt?.(id),
                chooses: models().select !== undefined,
                renames: hostSessionTitle(service) !== undefined,
                recalls: queue !== undefined,
                images: attachments() !== undefined,
                deputy: proof.scope?.includes('session.owner-deputy') === true,
                waiting: id => queue === undefined ? 0 : wordsFor(queue, id)?.length ?? 0,
                reported: () => reports?.sessions() ?? [],
                reads: reporter => asks.hears(reporter), says: reporter => asks.hears(reporter, 'say'), does: reporter => asks.hears(reporter, 'does'), files: reporter => asks.hears(reporter, 'file'),
            }, team === undefined ? {} : { team });
            if (!proof.commit({ action: 'sessions', ...(team !== undefined ? { target: team } : {}) })) {
                auditRefused(res);
                return;
            }
            // What a session said, what it asks of its owner, to which agents it is open, which sessions stand outside the network, and what waits for the owner's press is for whoever may read them. Who may only list sees which have joined and how they stand.
            const reads = proof.scope?.includes('session.read') !== false;
            const outside = reads && team === undefined ? d.outside?.() : undefined;
            const localStats = reads && team === undefined ? d.localMachineStats?.() : undefined;
            const machineStats = reads && team === undefined ? mergeMachineStats([...(localStats !== undefined ? [localStats] : []), ...(reports?.statsEntries?.() ?? [])]) : [];
            sendJson(res, 200, { ok: true, ...(machine === undefined ? {} : { machine }), count: listed.sessions.length, truncated: listed.truncated, ...(outside !== undefined ? { outside } : {}), ...(reads && team === undefined && d.clicks !== undefined ? { clicks: d.clicks.flatMap(ask => ask()) } : {}), ...(machineStats.length > 0 ? { machineStats } : {}), sessions: reads ? listed.sessions : listed.sessions.map(({ said, waiting, unanswered, asks: _asks, folder: _folder, memory: _memory, opened: _opened, ...row }) => row) });
        }),
    }), 'a2a: user sessions route');
    // A machine that opens no port waits here for the next question about its sessions (GET), and brings the answer (POST).
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/sessions/asked',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET' && req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            if (req.method === 'POST') {
                d.readJsonBody(req, res, body => {
                    // The audit keeps who read the session or spoke to it, not each answer a machine brings for it.
                    keepNoLine(req);
                    sendJson(res, 200, { ok: true, taken: asks.answer(String(body.ask), body) });
                }, ANSWER_BODY_MAX_BYTES, true);
                return;
            }
            const { searchParams: of } = new URL(req.url ?? '/', 'http://x'), reporter = reporterOf(of.get('machine') ?? '', of.get('home') ?? '');
            if (d.machineReports?.hears(reporter, proof.delegate?.id ?? '') !== true) {
                sendJson(res, 409, { ok: false, code: 'machine', error: 'this machine has not reported its sessions here' });
                return;
            }
            const imageId = of.get('image');
            if (imageId !== null) {
                keepNoLine(req);
                const piece = sessionImages.piece(reporter, imageId, intParam(of.get('from'), 0, IMAGE_MAX_BYTES) ?? 0);
                if (piece === undefined) {
                    sendJson(res, 404, { ok: false, code: 'image-gone', error: 'this image is not available for this machine' });
                    return;
                }
                // Over a slow line a piece arrives later than the server closes a quiet connection: the next one would be asked for on a closed one, in vain.
                res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': piece.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
                res.end(piece);
                return;
            }
            const gone = new AbortController();
            const alive = () => !gone.signal.aborted && !res.destroyed && !res.writableEnded && res.socket?.destroyed !== true && res.socket?.writable !== false;
            res.once('close', () => { gone.abort(); });
            if (!alive())
                gone.abort();
            return asks.next(reporter, gone.signal, askedFor(of.get('for')), undefined, alive).then(ask => {
                if (alive())
                    sendJson(res, 200, { ok: true, ...(ask === undefined ? {} : { ask }) });
            });
        }),
    }), 'a2a: questions for the sessions of other machines route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/member/accept',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            d.readJsonBody(req, res, body => {
                const id = body.id;
                const action = body.action;
                if (typeof id !== 'string' || !SESSION_ID_SHAPE.test(id) || (action !== 'on' && action !== 'off')) {
                    sendJson(res, 400, { ok: false, code: 'id', error: 'specify a session id and action on or off' });
                    return;
                }
                if (d.memberAccept?.get(id) === undefined || d.archived(id)) {
                    sendJson(res, 404, { ok: false, code: 'unknown-session', error: 'select a local superagent member' });
                    return;
                }
                if (!proof.commit({ action: 'member.accept', target: id, accepting: action === 'on' })) {
                    auditRefused(res);
                    return;
                }
                try {
                    d.memberAccept.set(id, action === 'on');
                }
                catch {
                    sendJson(res, 503, { ok: false, code: 'member-accept', error: 'member acceptance state could not be saved' });
                    return;
                }
                sendJson(res, 200, { ok: true, id, accepting: action === 'on' });
            });
        }),
    }), 'a2a: user member accept route');
    const warnedLargeLogs = new Set();
    const onLargeLog = (notice) => {
        const key = `${notice.id}|${notice.mode}`;
        if (warnedLargeLogs.has(key))
            return;
        if (warnedLargeLogs.size >= 128)
            warnedLargeLogs.clear();
        warnedLargeLogs.add(key);
        d.warn?.(`superagent: session log ${notice.id} is ${String(notice.sizeBytes)} bytes (> ${String(notice.thresholdBytes)} threshold); served via ${notice.mode}`);
    };
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const params = new URL(req.url ?? '/', 'http://x').searchParams;
            const id = params.get('id') ?? '';
            const reqId = resolveRequestIdForAction(params.get('request_id'), req.headers[OWNER_REQUEST_ID_HEADER]);
            if (!reqId.ok) {
                auditRefusal(proof, 'read', id, reqId.auditRequestId, 'request-id');
                sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId });
                return;
            }
            const auditRequestId = reqId.auditRequestId, asEvents = params.get('format') === 'events';
            if (!SESSION_ID_SHAPE.test(id) && !(asEvents && REPORTED_ID_SHAPE.test(id))) {
                auditRefusal(proof, 'read', undefined, auditRequestId, 'id');
                sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' }, { 'X-DSH-Request-Id': auditRequestId });
                return;
            }
            // The place of an event is where it stands in a log, which may be far.
            const before = intParam(params.get('before'), 0, asEvents ? Number.MAX_SAFE_INTEGER : 999_999_999);
            const after = intParam(params.get('after'), 0, Number.MAX_SAFE_INTEGER);
            const limit = intParam(params.get('limit'), 1, TRANSCRIPT_MAX_LIMIT);
            const chars = intParam(params.get('chars'), 1, TRANSCRIPT_PAGE_CHARS_MAX);
            const skip = intParam(params.get('skip'), 0, Number.MAX_SAFE_INTEGER);
            const wrong = before === null ? 'before' : after === null || (after !== undefined && (!asEvents || before !== undefined)) ? 'after' : limit === null ? 'limit' : chars === null ? 'chars' : skip === null || (skip !== undefined && !asEvents) ? 'skip' : undefined;
            if (wrong !== undefined) {
                auditRefusal(proof, 'read', id, auditRequestId, wrong);
                sendJson(res, 400, { ok: false, code: wrong, error: `${wrong} is out of range` }, { 'X-DSH-Request-Id': auditRequestId });
                return;
            }
            if (asEvents) {
                const asked = { ...(before !== undefined && before !== null ? { before } : {}), ...(after !== undefined && after !== null ? { after } : {}), limit: limit ?? TRANSCRIPT_DEFAULT_LIMIT, chars: chars ?? TRANSCRIPT_ENTRY_TEXT_CAP, ...(skip !== undefined && skip !== null ? { skip } : {}), ...(params.get('steps') === 'none' ? { said: true } : {}) };
                return eventsOf(id, asked).then(page => {
                    if ('code' in page) {
                        auditRefusal(proof, 'read', id, auditRequestId, page.code);
                        sendJson(res, page.status, { ok: false, code: page.code, error: page.error }, { 'X-DSH-Request-Id': auditRequestId });
                        return;
                    }
                    const { events } = page;
                    if (!proof.commit({ action: 'read', target: id, request_id: auditRequestId, outcome: 'ok', format: 'events', entries: events.length, from: events[0]?.seq, to: events.at(-1)?.seq })) {
                        auditRefused(res);
                        return;
                    }
                    sendJson(res, 200, { ok: true, id, format: 'events', ...page }, { 'X-DSH-Request-Id': auditRequestId });
                });
            }
            const lines = params.get('lines') === 'keep' ? { lines: 'keep' } : {};
            const page = readSessionPage({ roots: d.sessionLogRoots, cache, onLargeLog }, id, { ...(before !== undefined && before !== null ? { before } : {}), limit: limit ?? TRANSCRIPT_DEFAULT_LIMIT, entryCap: chars ?? TRANSCRIPT_ENTRY_TEXT_CAP, ...lines });
            if (!page.ok) {
                const status = page.code === 'no-log' ? 404
                    : page.code === 'too-large' ? 413
                        : page.code === 'window-exceeded' ? 416
                            : 500;
                auditRefusal(proof, 'read', id, auditRequestId, page.code);
                sendJson(res, status, page, { 'X-DSH-Request-Id': auditRequestId });
                return;
            }
            if (!proof.commit({ action: 'read', target: id, request_id: auditRequestId, outcome: 'ok', entries: page.entries.length, from: page.from, to: page.to, total: page.total, stale: page.stale })) {
                auditRefused(res);
                return;
            }
            const queued = before === undefined && queue !== undefined ? ownerQueued(queue, id) : undefined;
            // The page says that its texts keep their line breaks: a host of an older version does not know `lines`.
            sendJson(res, 200, { ...page, ...lines, ...(queued !== undefined ? { queued } : {}) }, { 'X-DSH-Request-Id': auditRequestId });
        }),
    }), 'a2a: user session read route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/state',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? '';
            if (!SESSION_ID_SHAPE.test(id)) {
                sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' });
                return;
            }
            const live = hostDeps.live(id);
            if (!live && !hostDeps.joined(id)) {
                sendJson(res, 404, { ok: false, code: 'unknown-session', error: 'no such session on this host' });
                return;
            }
            const state = ownerSeatState(live ? d.liveSessions.get(id) : undefined);
            if (!proof.commit({ action: 'state', target: id })) {
                auditRefused(res);
                return;
            }
            sendJson(res, 200, { ok: true, id, live, ...state });
        }),
    }), 'a2a: user session state route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/model',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET' && req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            if (req.method === 'GET') {
                const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id');
                if (isReported(id)) {
                    const requestId = newOwnerAuditRequestId();
                    // What a window offers is its user's: only whoever may bring the owner's own words sees it.
                    if (proof.delegate !== undefined && proof.scope?.includes('session.owner-voice') !== true) {
                        auditRefusal(proof, 'model-look', id, requestId, 'owner-voice-required');
                        sendJson(res, 403, { ok: false, code: 'owner-voice-required', error: "only the owner, or whoever may bring the owner's own words, may read this" });
                        return;
                    }
                    return heldModels(heldDeps, proof, id, requestId).then(out => { sendHeld(res, out, requestId); });
                }
                const seat = ownerSeat(hostDeps, id);
                if (!seat.ok) {
                    answer(res, proof, 'model-look', id, seatRefusal(seat), newOwnerAuditRequestId(), false);
                    return;
                }
                if (!proof.commit({ action: 'model-look', target: seat.id })) {
                    auditRefused(res);
                    return;
                }
                // One that rests may have been given another since the host's list was read.
                const now = async () => { if (d.liveSessions.get(seat.id) === undefined)
                    await d.readStored?.(); return modelNow(choiceOf(seat.id)); };
                return ownerModels(models(), seat.id, now).then(({ status, response }) => { sendJson(res, status, response); });
            }
            const read = unlessRead(req, res, proof, 'model');
            // One that sleeps is loaded for it, unless the request says nothing that can be chosen; a reset under way is waited for.
            readSeatBody(req, res, async (body, asleep) => {
                read();
                const { id, request_id, ...fields } = body, asked = resolveRequestIdForAction(request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (asked.ok && isReported(id)) {
                    sendHeld(res, await heldModel(heldDeps, proof, { id, ...fields }, asked), asked.auditRequestId);
                    return;
                }
                const choice = choiceIn(fields), seat = ownerLiveSeat(hostDeps, id), agent = seat.ok ? loaded(seat.id) : undefined;
                let begun = false;
                const done = !asked.ok ? NO_REQUEST_ID : 'status' in choice ? choice : !seat.ok ? seatRefusal(seat, asleep)
                    : await chooseModel(models(), chosen, { id: seat.id, choice, requestId: asked.clientRequestId, auditRequestId: asked.auditRequestId, delegateId: proof.delegate?.id ?? null, onBehalfOf: proof.onBehalfOf }, { now: () => modelNow(choiceOf(seat.id)), same: () => hostDeps.live(seat.id) && loaded(seat.id) === agent, commit: fields => { begun = true; return proof.commit(fields); }, warn: message => { d.warn?.(message); } });
                answer(res, proof, 'model', id, done, asked.auditRequestId, begun);
            }, 10_000, body => { const { request_id, ...fields } = body; return resolveRequestIdForAction(request_id, req.headers[OWNER_REQUEST_ID_HEADER]).ok && !('status' in choiceIn(fields)); });
        }),
    }), 'a2a: user session model route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/releases',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? undefined;
            if (id !== undefined && !SESSION_ID_SHAPE.test(id)) {
                sendJson(res, 400, { ok: false, code: 'id', error: 'id must be a session id (session-…)' });
                return;
            }
            const result = releases?.list(id);
            if (result === undefined) {
                sendJson(res, 503, { ok: false, code: 'not-saved', error: 'release store is unavailable' });
                return;
            }
            if (!result.ok) {
                sendJson(res, result.status, result);
                return;
            }
            if (!proof.commit({ action: 'release-list', ...(id === undefined ? {} : { target: id }) })) {
                auditRefused(res);
                return;
            }
            sendJson(res, 200, result);
        }),
    }), 'a2a: user session releases route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/release',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            if (releases === undefined) {
                sendJson(res, 503, { ok: false, code: 'not-saved', error: 'release store is unavailable' });
                return;
            }
            readSeatBody(req, res, (body, asleep) => {
                const fields = body;
                const actor = proof.delegate ?? { id: null, name: 'browser-owner' };
                const result = fields.action === 'arm' ? releases.arm(fields, actor, '', proof.commit)
                    : fields.action === 'withdraw' ? releases.withdraw(fields.release, actor, proof.commit) : undefined;
                if (result === undefined) {
                    sendJson(res, 400, { ok: false, code: 'action', error: 'use arm or withdraw' });
                    return;
                }
                sendJson(res, result.ok ? 200 : result.status, withWhy(result, asleep));
            }, OWNER_PROMPT_BODY_MAX_BYTES);
        }),
    }), 'a2a: user session release route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/rename',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'rename');
            const delegate = proof.delegate ?? { id: null, name: 'browser-owner' };
            readSeatBody(req, res, async (body, asleep) => {
                read();
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!asked.ok) {
                    answer(res, proof, 'rename', f.id, NO_REQUEST_ID, asked.auditRequestId, false);
                    return;
                }
                if (isReported(f.id)) {
                    sendHeld(res, await heldRename(heldDeps, proof, f, asked), asked.auditRequestId);
                    return;
                }
                let begun = false;
                const done = renameOwnerSession({
                    ...hostDeps,
                    sessionOf: id => (loaded(id) ?? d.liveSessions.get(id))?.session,
                    titleService: () => hostSessionTitle(service),
                    clearSeatName: d.clearSeatName,
                    warn: message => { d.warn?.(message); },
                }, renameIdem, {
                    id: f.id, name: f.name, speaker: f.speaker, requestId: asked.clientRequestId, auditRequestId: asked.auditRequestId,
                    delegate, scope: proof.scope, onBehalfOf: proof.onBehalfOf,
                }, fields => { begun = true; return proof.commit(fields); });
                const out = done.response.code === 'not-live' && asleep !== undefined ? { status: done.status, response: { ...done.response, ...asleep } } : done;
                answer(res, proof, 'rename', f.id, out, asked.auditRequestId, begun);
            }, 10_000, body => {
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                return typeof f.id === 'string' && !d.liveSessions.has(f.id) && asked.ok && (asked.clientRequestId === undefined || renameIdem.lookup(asked.clientRequestId) === undefined)
                    && cleanSessionName(f.name) !== undefined && ownerOnlySpeaker(f.speaker, { delegate, scope: proof.scope, callerTaint: '' }).ok;
            });
        }),
    }), 'a2a: user session rename route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/lets',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'lets');
            d.readJsonBody(req, res, async (body) => {
                read();
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!asked.ok) {
                    answer(res, proof, 'lets', f.id, NO_REQUEST_ID, asked.auditRequestId, false);
                    return;
                }
                sendHeld(res, await heldLets(heldDeps, proof, f, asked), asked.auditRequestId);
            }, 10_000);
        }),
    }), 'a2a: user session lets route');
    const recallHere = (waits, proof, { id, said, speaker }, asked, commit) => recallOwnerWords(waits, recallIdem, {
        id, said, speaker, requestId: asked.clientRequestId, auditRequestId: asked.auditRequestId,
        delegate: proof.delegate ?? { id: null, name: 'browser-owner' }, scope: proof.scope, onBehalfOf: proof.onBehalfOf,
        archived: d.archived,
        logPath: id => findSessionLogPath(d.sessionLogRoots(), id),
    }, commit);
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/asks',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'asks');
            d.readJsonBody(req, res, async (body) => {
                read();
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!asked.ok) {
                    answer(res, proof, 'asks', f.session, NO_REQUEST_ID, asked.auditRequestId, false);
                    return;
                }
                sendHeld(res, await heldAsks(heldDeps, proof, f, asked), asked.auditRequestId);
            }, 10_000);
        }),
    }), 'a2a: user session asks route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/recall',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'recall');
            d.readJsonBody(req, res, async (body) => {
                read();
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!asked.ok) {
                    answer(res, proof, 'recall', f.id, NO_REQUEST_ID, asked.auditRequestId, false);
                    return;
                }
                if (isReported(f.id)) {
                    sendHeld(res, await heldRecall(heldDeps, proof, f, asked), asked.auditRequestId);
                    return;
                }
                await d.resets?.over(String(f.id));
                let begun = false;
                const done = queue === undefined
                    ? { status: 409, response: { ok: false, code: 'no-recall', why: 'no-entry', error: 'this host does not show what waits for a session' } }
                    : await recallHere(queue, proof, f, asked, fields => { begun = true; return proof.commit(fields); });
                answer(res, proof, 'recall', f.id, done, asked.auditRequestId, begun);
            }, 10_000);
        }),
    }), 'a2a: user session recall route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/stop',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'stop');
            d.readJsonBody(req, res, async (body) => {
                read();
                const fields = body;
                const reqId = resolveRequestIdForAction(fields.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!reqId.ok) {
                    auditRefusal(proof, 'stop', fields.id, reqId.auditRequestId, 'request-id');
                    sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId });
                    return;
                }
                if (typeof fields.id === 'string' && REPORTED_ID_SHAPE.test(fields.id)) {
                    sendHeld(res, await heldStop(heldDeps, proof, fields.id, reqId), reqId.auditRequestId);
                    return;
                }
                const cancel = bindOwnerCancel(service('sessionController'));
                let auditedRequestId;
                let stopCommitted = false;
                const commitStop = (auditFields) => {
                    if (typeof auditFields.request_id === 'string')
                        auditedRequestId = auditFields.request_id;
                    stopCommitted = true;
                    return proof.commit(auditFields);
                };
                const result = stopOwnerSession(stopDeps, { id: fields.id, requestId: reqId.clientRequestId, delegateId: proof.delegate?.id ?? null, onBehalfOf: proof.onBehalfOf }, cancel, commitStop);
                if (result.status >= 400 && !stopCommitted && result.response.code !== 'audit') {
                    auditRefusal(proof, 'stop', fields.id, reqId.auditRequestId, String(result.response.code ?? 'error'));
                    auditedRequestId = reqId.auditRequestId;
                }
                sendJson(res, result.status, result.response, { 'X-DSH-Request-Id': auditedRequestId ?? reqId.auditRequestId });
            });
        }),
    }), 'a2a: user session stop route');
    if (queue !== undefined)
        d.ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/user/session/queue',
            // A reset under way holds in its hands what waits: both see how it is after that.
            handler: d.controlRoute(async (req, res) => {
                if (req.method !== 'GET' && req.method !== 'POST') {
                    sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                    return;
                }
                const proof = prove(req, res);
                if (proof === undefined)
                    return;
                if (req.method === 'GET') {
                    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? '';
                    await d.resets?.over(id);
                    const { items, ...found } = ownerQueue(queue, id);
                    if (items !== undefined && !proof.commit({ action: 'queue', target: id, entries: items.length })) {
                        auditRefused(res);
                        return;
                    }
                    answer(res, proof, 'queue', id, found, newOwnerAuditRequestId(), items !== undefined);
                    return;
                }
                const read = unlessRead(req, res, proof, 'queue-withdraw');
                d.readJsonBody(req, res, async (body) => {
                    read();
                    const { id, key, action, request_id } = body, asked = resolveRequestIdForAction(request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                    await d.resets?.over(String(id));
                    let begun = false;
                    const done = !asked.ok ? NO_REQUEST_ID
                        : action !== 'withdraw' ? { status: 400, response: { ok: false, code: 'action', error: 'use withdraw' } }
                            : await takeOwnerWordsBack(queue, takenBack, { id, key, requestId: asked.clientRequestId, auditRequestId: asked.auditRequestId, delegateId: proof.delegate?.id ?? null, onBehalfOf: proof.onBehalfOf }, fields => { begun = true; return proof.commit(fields); });
                    answer(res, proof, 'queue-withdraw', id, done, asked.auditRequestId, begun);
                });
            }),
        }), 'a2a: user session queue route');
    const { resets } = d, begun = new PromptIdempotency();
    if (resets !== undefined)
        d.ctx.effect(() => registerFace(webServer, {
            kind: 'exact',
            path: '/__dsh_a2a/user/session/reset',
            handler: d.controlRoute((req, res) => {
                if (req.method !== 'GET' && req.method !== 'POST') {
                    sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                    return;
                }
                const proof = prove(req, res);
                if (proof === undefined)
                    return;
                if (req.method === 'GET') {
                    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id'), seat = ownerSeat(hostDeps, id);
                    if (!seat.ok) {
                        answer(res, proof, 'reset-look', id, seatRefusal(seat), newOwnerAuditRequestId(), false);
                        return;
                    }
                    if (!proof.commit({ action: 'reset-look', target: seat.id })) {
                        auditRefused(res);
                        return;
                    }
                    return resets.look(seat.id).then(look => { sendJson(res, 200, { ok: true, id: seat.id, ...look, ...(look.code !== undefined ? { next: userSessionRefusalNext(look.code, look.why) } : {}) }); });
                }
                const read = unlessRead(req, res, proof, 'reset');
                d.readJsonBody(req, res, body => {
                    read();
                    const { id, queue: words, request_id } = body, asked = resolveRequestIdForAction(request_id, req.headers[OWNER_REQUEST_ID_HEADER]), seat = ownerSeat(hostDeps, id);
                    const done = !asked.ok ? NO_REQUEST_ID
                        : !seat.ok ? seatRefusal(seat)
                            : words !== undefined && words !== 'keep' && words !== 'drop' ? { status: 400, response: { ok: false, code: 'queue', error: 'queue must be keep or drop' } }
                                : beginReset(resets, seat.id, words, asked, proof);
                    answer(res, proof, 'reset', id, done, asked.auditRequestId, false);
                });
            }),
        }), 'a2a: user session reset route');
    /** Begin a reset, once for a request_id. */
    const beginReset = (from, id, words, asked, proof) => {
        const use = JSON.stringify([id, words, proof.delegate?.id, proof.onBehalfOf?.id, proof.onBehalfOf?.name]), before = asked.clientRequestId === undefined ? undefined : begun.lookup(asked.clientRequestId);
        if (before !== undefined)
            return before.key === use ? { status: 202, response: { ...before.response, replayed: true } } : { status: 409, response: { ok: false, code: 'request-id-conflict', error: 'this request_id was used for another reset' } };
        const reset = from.begin(id, words, operation => proof.commit({ action: 'reset', target: id, request_id: asked.auditRequestId, operation, ...(words !== undefined ? { queue: words } : {}), phase: 'accepted', outcome: 'started' }));
        if ('status' in reset) {
            const { status, ...refused } = reset;
            return { status, response: { ok: false, ...refused } };
        }
        const response = { ok: true, id, operation: reset.operation };
        if (asked.clientRequestId !== undefined)
            begun.register(asked.clientRequestId, use, response);
        return { status: 202, response };
    };
    const answered = new PromptIdempotency();
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact', path: '/__dsh_a2a/user/session/answer',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'answer');
            d.readJsonBody(req, res, async (body) => {
                read();
                const f = body, asked = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!asked.ok) {
                    answer(res, proof, 'answer', f.id, NO_REQUEST_ID, asked.auditRequestId, false);
                    return;
                }
                const hasOption = f.option !== undefined, hasAnswers = f.answers !== undefined;
                if (hasOption && hasAnswers) {
                    answer(res, proof, 'answer', f.id, { status: 400, response: { ok: false, code: 'answers', error: 'pass either answers or option, not both' } }, asked.auditRequestId, false);
                    return;
                }
                if (hasOption || (hasAnswers && typeof f.id === 'string' && REPORTED_ID_SHAPE.test(f.id))) {
                    sendHeld(res, await heldAnswer(heldDeps, proof, f, asked), asked.auditRequestId);
                    return;
                }
                let begun = false;
                const done = answerOwnerAsk({ ...hostDeps, asked: sid => d.asked?.(sid) ?? [], deliver: (sid, k, list) => d.answerAsk?.(sid, k, list) }, answered, { id: f.id, key: f.key, answers: f.answers, speaker: f.speaker, requestId: asked.clientRequestId, auditRequestId: asked.auditRequestId, delegate: proof.delegate ?? { id: null, name: 'browser-owner' }, scope: proof.scope, onBehalfOf: proof.onBehalfOf }, fields => { begun = true; return proof.commit(fields); });
                answer(res, proof, 'answer', f.id, done, asked.auditRequestId, begun);
            }, OWNER_PROMPT_BODY_MAX_BYTES);
        }),
    }), 'a2a: user session answer route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/open',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'GET' && req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET or POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            if (req.method === 'GET') {
                if (proof.delegate !== undefined && proof.scope?.includes('session.owner-voice') !== true) {
                    auditRefusal(proof, 'open', undefined, newOwnerAuditRequestId(), 'owner-voice-required');
                    sendJson(res, 403, { ok: false, code: 'owner-voice-required', error: "only the owner, or whoever may bring the owner's own words, may read this" });
                    return;
                }
                // What this host cannot say of itself does not hide the other machines.
                const own = dshOpen === undefined ? Promise.resolve(undefined) : dshOpenInfo(dshOpen).catch((error) => { d.warn?.(`a2a: what can be opened on this host could not be read: ${thrown(error)}`); return undefined; });
                return own.then(here => {
                    if (!proof.commit({ action: 'open-list' })) {
                        auditRefused(res);
                        return;
                    }
                    const machines = (d.machineReports?.openers(reporter => asks.hears(reporter, 'does')) ?? []).map(({ reporter: _r, ...o }) => o);
                    sendJson(res, 200, { ok: true, ...(here !== undefined ? { here } : {}), machines });
                });
            }
            const read = unlessRead(req, res, proof, 'open');
            d.readJsonBody(req, res, async (body) => {
                read();
                const f = body, reqId = resolveRequestIdForAction(f.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!reqId.ok) {
                    auditRefusal(proof, 'open', undefined, reqId.auditRequestId, 'request-id');
                    sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId });
                    return;
                }
                sendHeld(res, await heldOpen(heldDeps, proof, f, reqId), reqId.auditRequestId);
            }, OWNER_PROMPT_BODY_MAX_BYTES);
        }),
    }), 'a2a: user session open route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/image',
        handler: d.controlRoute(async (req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const params = new URL(req.url ?? '/', 'http://x').searchParams;
            const id = params.get('id') ?? '';
            const reqId = resolveRequestIdForAction(params.get('request_id'), req.headers[OWNER_REQUEST_ID_HEADER]);
            const auditRequestId = reqId.auditRequestId, hdrs = { 'X-DSH-Request-Id': auditRequestId };
            const deny = (status, code, error, more = {}) => {
                auditRefusal(proof, 'image', id, auditRequestId, code);
                sendJson(res, status, { ok: false, code, error, ...more }, hdrs);
            };
            if (!reqId.ok) {
                deny(400, 'request-id', 'request_id must be 1 to 64 of letters, digits, . _ : -');
                return;
            }
            if (proof.delegate !== undefined && proof.scope?.includes('session.owner-voice') !== true) {
                deny(403, 'owner-voice-required', "only the owner's own words may bring images; nothing was kept");
                return;
            }
            let cap = IMAGE_MAX_BYTES;
            if (SESSION_ID_SHAPE.test(id)) {
                const seat = ownerSeat(hostDeps, id);
                if (!seat.ok) {
                    deny(seat.status, seat.code, seat.error);
                    return;
                }
                const att = attachments();
                if (att === undefined) {
                    deny(409, 'no-images', 'this host does not accept images on its sessions');
                    return;
                }
                const noVision = await modelImageRefusal(seat.id);
                if (noVision !== undefined) {
                    deny(noVision.status, noVision.code, noVision.error, { why: noVision.why });
                    return;
                }
                if (typeof att.imageLimits?.maxImageBytes === 'number' && att.imageLimits.maxImageBytes > 0) {
                    cap = Math.min(IMAGE_MAX_BYTES, att.imageLimits.maxImageBytes);
                }
            }
            else {
                if (!REPORTED_ID_SHAPE.test(id)) {
                    deny(400, 'id', 'id must be a session id from GET /__dsh_a2a/user/sessions');
                    return;
                }
                const row = d.machineReports?.sessions().find(r => r.id === id);
                if (row === undefined) {
                    deny(404, 'unknown-session', 'no machine tells of this session here');
                    return;
                }
                if (row.ambiguous) {
                    deny(409, 'ambiguous-session', 'several machines report that session; nothing was kept');
                    return;
                }
                const acceptsImages = row.delivery === 'native' ? row.nativeImages === true : row.images === true;
                if (!acceptsImages || row.say !== true || row.state === 'lost') {
                    deny(409, 'no-images', row.harness === 'codex' ? 'Codex 收不了图' : `${row.machine.name} does not accept images on this session`);
                    return;
                }
            }
            const data = Number(req.headers['content-length']) > cap ? undefined : await rawBody(req, cap);
            if (data === undefined) {
                deny(400, 'images', `image exceeds ${String(cap)} bytes`, { why: 'size' });
                req.resume();
                return;
            }
            const stored = sessionImages.put(data, meta => proof.commit({ action: 'image', target: id, image: meta.image, type: meta.type, bytes: meta.bytes, sha256: meta.sha256, request_id: auditRequestId, outcome: 'ok' }));
            if (stored.ok)
                sendJson(res, 200, { ok: true, image: stored.image, bytes: stored.bytes }, hdrs);
            else if (stored.code === 'audit')
                auditRefused(res);
            else
                deny(stored.code === 'images' ? 400 : 409, stored.code, stored.error, 'why' in stored ? { why: stored.why } : {});
        }),
    }), 'a2a: user session image upload route');
    /** Says one thing to one session, of this host or of another machine, for whoever `proof` proves: the owner's page does, and so does what is said to several of a team. */
    const sayOne = async (proof, fields, reqId, asleep) => {
        const window = isReported(fields.id), action = promptAction(fields), auditId = reqId.auditRequestId;
        const refused = (out, response = out) => { auditRefusal(proof, action, fields.id, auditId, out.code); return { status: out.status, response, auditId }; };
        const words = {
            id: fields.id, mode: fields.mode, text: fields.text, images: fields.images, requestId: reqId.clientRequestId, speaker: fields.speaker, timeZone: fields.time_zone,
            callerTaint: '', delegate: proof.delegate ?? { id: null, name: 'browser-owner' }, scope: proof.scope, onBehalfOf: proof.onBehalfOf,
        };
        if (window) {
            let begun = false;
            const done = await sayInWindow({
                row: id => d.machineReports?.sessions().find(row => row.id === id), hears: reporter => asks.hears(reporter, 'say'), ask: (reporter, id, said, ms) => asks.ask(reporter, id, said, 'say', ms),
                commit: line => { begun = true; return proof.commit(line); },
                images: sessionImages, flights: sayFlights,
            }, { ...words, id: fields.id, browser: fields.browser });
            if (!begun && done.status >= 400)
                auditRefusal(proof, action, fields.id, auditId, String(done.response.code));
            return { ...done, auditId };
        }
        const store = attachments(), prepared = prepareOwnerPrompt(store === undefined ? hostDeps : { ...hostDeps, promptImages: { images: sessionImages, store, lines: imageLines } }, words);
        if (!prepared.ok)
            return refused(prepared, withWhy(prepared, asleep));
        if (prepared.replay !== undefined)
            return { status: 200, response: prepared.replay, auditId };
        if (fields.images !== undefined) {
            const noVision = await modelImageRefusal(fields.id);
            if (noVision !== undefined)
                return refused(noVision);
        }
        if (!proof.commit(prepared.audit))
            return { status: 503, response: {}, auditId, auditRefused: true };
        const done = prepared.run === undefined ? prepared.deliver() : await prepared.run(), sentId = String(prepared.audit.request_id);
        if (done.ok)
            return { status: 200, response: done.response, auditId: sentId };
        proof.commit({ ...prepared.audit, phase: 'delivery-failed', outcome: 'delivery-failed', code: done.code });
        return { status: done.status, response: done, auditId: sentId, ...(done.status >= 500 ? { unsure: true } : {}) };
    };
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/prompt',
        handler: d.controlRoute((req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' });
                return;
            }
            // The owner is proved before the body is read: nothing is buffered for a caller that is not the owner.
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const read = unlessRead(req, res, proof, 'prompt');
            readSeatBody(req, res, async (body, asleep) => {
                read();
                const fields = body;
                const reqId = resolveRequestIdForAction(fields.request_id, req.headers[OWNER_REQUEST_ID_HEADER]);
                if (!reqId.ok) {
                    auditRefusal(proof, promptAction(fields), fields.id, reqId.auditRequestId, 'request-id');
                    sendJson(res, 400, { ok: false, code: 'request-id', error: 'request_id must be 1 to 64 of letters, digits, . _ : -' }, { 'X-DSH-Request-Id': reqId.auditRequestId });
                    return;
                }
                const said = await sayOne(proof, fields, reqId, asleep);
                if (said.auditRefused === true)
                    auditRefused(res);
                else
                    sendJson(res, said.status, said.response, { 'X-DSH-Request-Id': said.auditId });
            }, OWNER_PROMPT_BODY_MAX_BYTES, body => !isReported(body.id));
        }),
    }), 'a2a: user session prompt route');
    if (d.teamSay !== undefined)
        registerTeamSayFaces(webServer, {
            ...d.teamSay, ctx: d.ctx, controlRoute: d.controlRoute, readJsonBody: d.readJsonBody,
            speaks: id => { const row = d.machineReports?.sessions().find(one => one.id === id); return row !== undefined && !row.ambiguous && row.mute === undefined; },
            say: async (proof, fields, asked, still) => {
                const id = String(fields.id), asleep = isReported(id) ? undefined : await d.awaken?.(id);
                // That may take half a minute: whoever asked is proved again, as for a single session.
                return still() ? await sayOne(proof, fields, asked, asleep) : { status: 403, response: { code: 'owner-proof', error: 'the right to speak ended before this one was told' } };
            },
            page: async (id, before) => { const page = await eventsOf(id, { limit: TRANSCRIPT_MAX_LIMIT, chars: 1, ...(before === undefined ? {} : { before }) }); return 'code' in page ? undefined : page; },
            recall: async (proof, fields, asked) => {
                if (isReported(fields.id))
                    return await heldRecall(heldDeps, proof, fields, asked);
                await d.resets?.over(String(fields.id));
                return queue === undefined ? { status: 409, response: { ok: false, code: 'no-recall' } } : await recallHere(queue, proof, fields, asked, line => proof.commit(line));
            },
        });
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/schedules',
        handler: d.controlRoute(async (req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            if (proof.delegate !== undefined && proof.scope?.includes('session.owner-voice') !== true) {
                auditRefusal(proof, 'schedules', undefined, newOwnerAuditRequestId(), 'owner-voice-required');
                sendJson(res, 403, { ok: false, code: 'owner-voice-required', error: "only the owner, or whoever may bring the owner's own words, may read this" });
                return;
            }
            const svc = service('schedule');
            if (svc === undefined || svc === null || typeof svc !== 'object') {
                auditRefusal(proof, 'schedules', undefined, newOwnerAuditRequestId(), 'no-schedules');
                sendJson(res, 501, { ok: false, code: 'no-schedules', why: 'absent', error: 'this host has no schedule service' });
                return;
            }
            if (typeof svc.catalog !== 'function') {
                auditRefusal(proof, 'schedules', undefined, newOwnerAuditRequestId(), 'no-schedules');
                sendJson(res, 501, { ok: false, code: 'no-schedules', why: 'version', error: 'this host schedule service does not expose catalog()' });
                return;
            }
            let raw;
            try {
                raw = await svc.catalog();
            }
            catch (error) {
                d.warn?.(`a2a: host schedules could not be read: ${thrown(error)}`);
                auditRefusal(proof, 'schedules', undefined, newOwnerAuditRequestId(), 'schedules-failed');
                sendJson(res, 502, { ok: false, code: 'schedules-failed', error: 'this host could not read its schedules' });
                return;
            }
            if (!Array.isArray(raw)) {
                d.warn?.('a2a: host schedule catalog returned a non-array value');
                auditRefusal(proof, 'schedules', undefined, newOwnerAuditRequestId(), 'schedules-failed');
                sendJson(res, 502, { ok: false, code: 'schedules-failed', error: 'this host could not read its schedules' });
                return;
            }
            const nameOf = (id) => d.sessionName?.(id);
            const nowMs = Date.now();
            if (nowMs - schedulesStoredAt >= 60_000 && raw.some(item => {
                const t = item !== null && typeof item === 'object' ? item.target : undefined;
                return (t?.kind === 'session' || t?.kind === 'new_once') && typeof t.sessionId === 'string' && nameOf(t.sessionId) === undefined;
            })) {
                schedulesStoredAt = nowMs;
                await d.readStored?.().catch(() => { });
            }
            const all = [];
            let unread = 0;
            for (const item of raw) {
                const row = scheduleRow(item, { name: nameOf, archived: d.archived });
                if (row === undefined)
                    unread += 1;
                else
                    all.push(row);
            }
            if (!proof.commit({ action: 'schedules' })) {
                auditRefused(res);
                return;
            }
            sendJson(res, 200, { ok: true, now: new Date().toISOString(), total: all.length, ...(unread > 0 ? { unread } : {}), schedules: all.slice(0, USER_SCHEDULES_MAX) });
        }),
    }), 'a2a: user schedules route');
    d.ctx.effect(() => registerFace(webServer, {
        kind: 'exact',
        path: '/__dsh_a2a/user/session/templates',
        handler: d.controlRoute(async (req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
                return;
            }
            const proof = prove(req, res);
            if (proof === undefined)
                return;
            const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id'), seat = ownerSeat(hostDeps, id);
            if (!seat.ok) {
                answer(res, proof, 'templates', id, seatRefusal(seat), newOwnerAuditRequestId(), false);
                return;
            }
            if (!proof.commit({ action: 'templates', target: seat.id })) {
                auditRefused(res);
                return;
            }
            // Not where the request came in: that may be the port for other hosts, where nothing but this plugin answers.
            const { status, response } = await sessionTemplates(path => askOwnHost(d.ctx, webServer.port ?? req.socket.localPort ?? 0, path), seat.id);
            sendJson(res, status, response);
        }),
    }), 'a2a: user session templates route');
    /** Whether the session handed this file over in the event at that place of its log. */
    const handed = async (id, at, path) => {
        const page = await eventsOf(id, { before: at + 1, limit: 1, chars: Infinity });
        if ('status' in page)
            throw new FileRefusal(page.status, page.code, page.error);
        const event = page.events.at(-1);
        return event?.seq === at && handsOver(event, path);
    };
    /** The files of a session's working folder, and what it handed over from elsewhere: what there is (`files`), and the bytes of one (`file`). Those of another machine come from its report program. */
    const filesRoute = (action) => d.controlRoute(async (req, res) => {
        if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' });
            return;
        }
        const proof = prove(req, res);
        if (proof === undefined)
            return;
        const params = new URL(req.url ?? '/', 'http://x').searchParams, id = params.get('id') ?? '', path = params.get('path') ?? '', given = resolveRequestIdForAction(params.get('request_id'), req.headers[OWNER_REQUEST_ID_HEADER]);
        const requestId = given.auditRequestId, told = { 'X-DSH-Request-Id': requestId }, here = SESSION_ID_SHAPE.test(id), elsewhere = !here && REPORTED_ID_SHAPE.test(id);
        const refuse = (status, code, error, more = {}, headers = {}) => { auditRefusal(proof, action, here || elsewhere ? id : undefined, requestId, code); sendJson(res, status, { ok: false, code, error, ...more }, { ...told, ...headers }); };
        if (!given.ok) {
            refuse(400, 'request-id', 'request_id must be 1 to 64 of letters, digits, . _ : -');
            return;
        }
        if (!here && !elsewhere) {
            refuse(400, 'id', 'id must be a session of the list (session-… here, <harness>:… on another machine)');
            return;
        }
        const place = intParam(params.get('at'), 0, Number.MAX_SAFE_INTEGER - 1), at = place ?? undefined;
        if (place === null) {
            refuse(400, 'at', 'at must be the seq of an event on a page of this session');
            return;
        }
        // What lies outside the folder is only for a delegate whose scope says so, a login at this host alone does not do, and only by the event in which the session handed it over.
        const may = proof.scope?.includes('session.handed') === true, begun = (file) => proof.commit({ action, target: id, file, request_id: requestId, outcome: 'ok' }) || (auditRefused(res), false);
        let away, close;
        try {
            if (elsewhere) {
                if (proof.scope === undefined) {
                    refuse(403, 'owner-delegate-scope', 'a login at this host does not open the files of another machine', { next: 'use an owner delegate whose scope names session.files' });
                    return;
                }
                const row = d.machineReports?.sessions().find(one => one.id === id);
                if (row === undefined) {
                    refuse(404, 'unknown-session', 'no machine tells of this session here');
                    return;
                }
                if (row.ambiguous) {
                    refuse(404, 'not-readable', 'more than one report has this session id');
                    return;
                }
                if (row.files !== true) {
                    refuse(404, 'not-readable', `${row.machine.name} gives no files of its sessions`, { next: 'start a2a-net user report on that machine with --files' });
                    return;
                }
                away = { asks, reporter: row.reporter, machine: row.machine.name, session: id, file: { path, ...(at !== undefined ? { at } : {}), beyond: may }, gone: () => res.destroyed };
            }
            const folder = away === undefined ? await d.folderOf?.(id) : '';
            if (folder === undefined) {
                refuse(404, 'unknown-session', 'this host has no such session');
                return;
            }
            const asked = { folders: [folder], may, handed: at === undefined ? undefined : () => handed(id, at, path) };
            if (action === 'files') {
                const seen = away === undefined ? await ofSession(lookInto, path, asked) : await lookAway(away);
                if (seen === undefined)
                    return;
                const { got, beyond } = seen;
                if (begun(beyond && got.kind === 'file' ? got.absolutePath : got.path))
                    sendJson(res, 200, { ok: true, id, ...got }, told);
                return;
            }
            const range = req.headers.range, had = req.headers['if-range']?.toString(), most = away === undefined ? BYTES_MOST : AWAY_BYTES_MOST;
            const open = async () => {
                const { got, beyond } = await ofSession(openFile, path, asked);
                close = () => { closeSync(got.fd); };
                return { file: got, beyond, send: (part, to) => { close = undefined; sendPart(got.fd, part, to); } };
            };
            const opened = away === undefined ? await open() : await openAway(away, range, had);
            if (opened === undefined)
                return;
            const { file, beyond, send } = opened, { bytes, mtimeMs, name, type } = file, part = partAsked(range, had, file);
            if (part === undefined) {
                refuse(416, 'range', 'the file has none of these bytes', { bytes }, { 'Content-Range': `bytes */${String(bytes)}` });
                return;
            }
            if (part.to - part.from > most) {
                refuse(413, 'too-large', 'this is more than goes out at a time', { bytes, most, next: 'ask for a part of it with a header Range: bytes=<first>-<last>, and for the next one after that' });
                return;
            }
            if (!begun(beyond ? file.absolutePath : file.path))
                return;
            res.writeHead(part.part ? 206 : 200, {
                ...told, 'Content-Type': type, 'Content-Length': part.to - part.from, 'Last-Modified': new Date(mtimeMs).toUTCString(), ETag: `"${file.version}"`, 'Accept-Ranges': 'bytes', ...(part.part ? { 'Content-Range': `bytes ${String(part.from)}-${String(part.to - 1)}/${String(bytes)}` } : {}),
                // It is what a session wrote: opened here it runs nothing, and it is kept nowhere.
                'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, sign => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`)}`,
            });
            send(part, res);
        }
        catch (error) {
            if (error instanceof FileRefusal)
                refuse(error.status, error.code, error.message, error.more);
            else
                refuse(500, 'unreadable', `${away === undefined ? 'the host' : away.machine} could not read it`, { next: `try again; if it stays so, see on ${away === undefined ? 'the host' : 'that machine'} whether the program it runs as may read this file or folder` });
        }
        finally {
            close?.();
        }
    });
    d.ctx.effect(() => registerFace(webServer, { kind: 'exact', path: '/__dsh_a2a/user/session/files', handler: filesRoute('files') }), 'a2a: user session files route');
    d.ctx.effect(() => registerFace(webServer, { kind: 'exact', path: '/__dsh_a2a/user/session/file', handler: filesRoute('file') }), 'a2a: user session file route');
    return id => releases?.armed(id) === true;
}
