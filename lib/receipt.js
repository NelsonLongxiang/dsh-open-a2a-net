/**
 * Receipt text codec — single home for the correlation pattern and the v2
 * structured envelope (receipt-envelope-v2.md). The header line
 * `[A2A receipt] task <id> …` stays byte-identical to the network's original
 * contract; the machine payload rides EXACTLY ONE following line that must be
 * a complete JSON object containing at least one known key. Everything after
 * it is human continuation and every consumer ignores unknown keys.
 *
 * Discriminator over a bare `{`: an object qualifies as an envelope only when
 * one of the known keys is present, so legacy prose summaries that happen to
 * open with a brace can never be mistaken for machine payloads.
 * @module @nelsonlongxiang/dsh-open-a2a-net/receipt
 */
/**
 * #114 S5: what a task id may not contain. The id is spliced into the
 * `[A2A direct] (task <id>)` steer header and the `[A2A receipt] task <id>`
 * correlation header; a `)` would let one id's header start with another's
 * (`foo) x` → `(task foo) x)`), and whitespace or control characters break
 * the `\S+` correlation and the header's one-line shape.
 */
const TASK_ID_FORBIDDEN = /[\s)\u0000-\u001f\u007f]/;
/**
 * Refusal text for an unusable task id, or undefined when the id is fine.
 * Both delivery paths (wire face, local candidate) refuse at intake.
 */
export function taskIdRefusal(taskId) {
    return TASK_ID_FORBIDDEN.test(taskId)
        ? 'task_id must not contain whitespace, ")" or control characters — it is spliced into the [A2A direct] (task <id>) and [A2A receipt] task <id> headers'
        : undefined;
}
/** The network's fixed, case-sensitive correlation template. */
export const RECEIPT_PATTERN = /^\[A2A receipt\] task (\S+)\s*([\s\S]*)$/;
/**
 * Controlled outcome vocabulary — how the work ended. One of the envelope's two
 * branchable fields; {@link RECEIPT_DISPOSITIONS} is the other.
 */
export const RECEIPT_OUTCOMES = [
    'completed',
    'failed',
    'abandoned',
    'expired',
    'rejected',
    'sync_completed',
    'unknown',
];
/**
 * superagent p1-receipt-cmd (S14): what the receipt hands back — the work's
 * result, or a question that needs the caller's attention. A closed set; any
 * other value is dropped. An attention receipt settles the task like any
 * receipt but is not a completion (it carries no outcome); the answer comes
 * back as a new task in the same context.
 *
 * `acknowledged` (superagent v4, requester acknowledgement): the target took the task up and will answer later — the
 * caller's row stays owed (the result receipt settles it) but no longer counts against the queue cap or expires at the
 * 24-hour TTL. It rides the receipt form so every hop treats it as settlement traffic (no debt of its own, never refused
 * by a queue). A host that predates it drops the unknown value and settles the row on it; the result then arrives as a
 * late receipt that updates the settled row's summary and outcome.
 */
export const RECEIPT_DISPOSITIONS = ['result', 'attention', 'acknowledged', 'progress'];
const KNOWN_ENVELOPE_KEYS = ['outcome', 'idempotencyKey', 'sessionKey', 'elapsedMs', 'artifacts', 'onBehalfOf', 'authRef', 'disposition', 'by', 'question', 'progress', 'tickets'];
void KNOWN_ENVELOPE_KEYS;
/** Where a request stands between its acknowledgement and its result. */
export const PROGRESS_STATES = ['queued', 'working', 'waiting', 'blocked'];
export const TICKET_STATES = ['queued', 'working', 'waiting', 'blocked', 'ended'];
/** Bounds on the added fields: what a parser keeps, and what a sender may claim. */
export const RECEIPT_FIELD_LIMITS = { text: 2000, short: 200, artifacts: 16, options: 6, questionId: 24, tickets: 16 };
/** The roles a seat can have in its team: the router decides and hands out, a member or an observer does the work. */
export const SEAT_ROLES = ['router', 'member', 'observer'];
/** A seat's stable id (superagent's `seat-<8 hex>`, the roster's `seatId`): it outlives the session behind the seat. */
export const SEAT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
/** A question id: what may follow `attention-<task>-` in a task id. */
export const QUESTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,23}$/;
/** Whether a receipt marks the caller's row instead of settling it: an acknowledgement, or an attention carrying a question. */
export function holdsRow(envelope) {
    return envelope?.disposition === 'acknowledged' || envelope?.disposition === 'progress' || (envelope?.disposition === 'attention' && envelope.question !== undefined);
}
const shortText = (value, cap = RECEIPT_FIELD_LIMITS.short) => typeof value === 'string' && value.trim() !== '' && value.length <= cap ? value : undefined;
/** The `by` field, or undefined when it is not a well-formed one. */
export function parseBy(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const r = value;
    const seat = shortText(r['seat']);
    if (seat === undefined)
        return undefined;
    const name = shortText(r['name']), team = shortText(r['team']);
    const seatId = typeof r['seatId'] === 'string' && SEAT_ID_PATTERN.test(r['seatId']) ? r['seatId'] : undefined;
    const role = typeof r['role'] === 'string' && SEAT_ROLES.includes(r['role']) ? r['role'] : undefined;
    return { seat, ...(seatId !== undefined ? { seatId } : {}), ...(name !== undefined ? { name } : {}), ...(team !== undefined ? { team } : {}), ...(role !== undefined ? { role } : {}) };
}
/** The `artifacts` field, or undefined when it holds no well-formed item; malformed items are dropped. */
export function parseArtifacts(value) {
    if (!Array.isArray(value))
        return undefined;
    const items = [];
    for (const item of value.slice(0, RECEIPT_FIELD_LIMITS.artifacts)) {
        if (item === null || typeof item !== 'object' || Array.isArray(item))
            continue;
        const kind = shortText(item['kind']), id = shortText(item['id']);
        const title = shortText(item['title']);
        if (kind !== undefined && id !== undefined)
            items.push({ kind, id, ...(title !== undefined ? { title } : {}) });
    }
    return items.length > 0 ? items : undefined;
}
/** The `progress` field, or undefined when it is not a well-formed one. */
export function parseProgress(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const r = value;
    const n = r['n'], state = r['state'], at = shortText(r['at']);
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || typeof state !== 'string' || !PROGRESS_STATES.includes(state) || at === undefined)
        return undefined;
    const summary = shortText(r['summary'], RECEIPT_FIELD_LIMITS.text);
    const ahead = typeof r['ahead'] === 'number' && Number.isSafeInteger(r['ahead']) && r['ahead'] >= 0 ? r['ahead'] : undefined;
    return { n, state: state, ...(summary !== undefined ? { summary } : {}), at, ...(ahead !== undefined ? { ahead } : {}) };
}
/** The `tickets` field, or undefined when it holds no well-formed item; malformed items are dropped. */
export function parseTickets(value) {
    if (!Array.isArray(value))
        return undefined;
    const items = [];
    for (const item of value.slice(0, RECEIPT_FIELD_LIMITS.tickets)) {
        if (item === null || typeof item !== 'object' || Array.isArray(item))
            continue;
        const r = item;
        const id = shortText(r['id']), state = r['state'];
        if (id === undefined || typeof state !== 'string' || !TICKET_STATES.includes(state))
            continue;
        const title = shortText(r['title']), seat = shortText(r['seat']), outcome = shortText(r['outcome']);
        items.push({ id, ...(title !== undefined ? { title } : {}), ...(seat !== undefined ? { seat } : {}), state: state, ...(outcome !== undefined ? { outcome } : {}) });
    }
    return items.length > 0 ? items : undefined;
}
/** The `question` field, or undefined when it is not a well-formed one (an id the task-id grammar takes, and a text). */
export function parseQuestion(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const r = value;
    const id = typeof r['id'] === 'string' && QUESTION_ID_PATTERN.test(r['id']) ? r['id'] : undefined;
    const text = shortText(r['text'], RECEIPT_FIELD_LIMITS.text);
    if (id === undefined || text === undefined)
        return undefined;
    const options = Array.isArray(r['options']) ? r['options'].map(o => shortText(o)).filter((o) => o !== undefined).slice(0, RECEIPT_FIELD_LIMITS.options) : [];
    const fallback = shortText(r['default']);
    return { id, text, ...(options.length > 0 ? { options } : {}), ...(fallback !== undefined ? { default: fallback } : {}) };
}
function tryEnvelopeLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{'))
        return undefined;
    try {
        const value = JSON.parse(trimmed);
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            return undefined;
        const record = value;
        // Discriminator: a known key must EXTRACT at least one valid field —
        // an object carrying only garbage values stays human prose (v1).
        const fields = {};
        if (typeof record['outcome'] === 'string' && RECEIPT_OUTCOMES.includes(record['outcome'])) {
            fields.outcome = record['outcome'];
        }
        if (typeof record['idempotencyKey'] === 'string')
            fields.idempotencyKey = record['idempotencyKey'];
        if (typeof record['sessionKey'] === 'string')
            fields.sessionKey = record['sessionKey'];
        if (typeof record['elapsedMs'] === 'number' && Number.isFinite(record['elapsedMs']))
            fields.elapsedMs = record['elapsedMs'];
        if (typeof record['onBehalfOf'] === 'string' && record['onBehalfOf'] !== '')
            fields.onBehalfOf = record['onBehalfOf'];
        if (typeof record['authRef'] === 'string' && /^[0-9a-f]{16}$/.test(record['authRef']))
            fields.authRef = record['authRef'];
        if (typeof record['disposition'] === 'string' && RECEIPT_DISPOSITIONS.includes(record['disposition'])) {
            fields.disposition = record['disposition'];
        }
        const by = parseBy(record['by']);
        if (by !== undefined)
            fields.by = by;
        const artifacts = parseArtifacts(record['artifacts']);
        if (artifacts !== undefined)
            fields.artifacts = artifacts;
        // A question means something only on an attention receipt; on any other it is dropped.
        const question = fields.disposition === 'attention' ? parseQuestion(record['question']) : undefined;
        if (question !== undefined)
            fields.question = question;
        const progress = fields.disposition === 'progress' ? parseProgress(record['progress']) : undefined;
        if (progress !== undefined)
            fields.progress = progress;
        const tickets = parseTickets(record['tickets']);
        if (tickets !== undefined)
            fields.tickets = tickets;
        if (Object.keys(fields).length === 0)
            return undefined;
        return fields;
    }
    catch {
        return undefined;
    }
}
/**
 * Parse one inbound message against the receipt contract.
 * @returns `null` when the message is not a receipt at all; otherwise the
 * correlation key with its summary and, when present, the v2 envelope.
 */
export function parseReceipt(message) {
    const match = RECEIPT_PATTERN.exec(message);
    if (match === null)
        return null;
    const taskId = match[1] ?? '';
    const rest = match[2] ?? '';
    const newlineAt = rest.indexOf('\n');
    const firstRestLine = newlineAt === -1 ? '' : rest.slice(0, newlineAt);
    const envelope = newlineAt !== -1
        ? tryEnvelopeLine(rest.slice(newlineAt + 1).split('\n', 1)[0] ?? '')
        : undefined;
    // Without a machine line the legacy remainder flows through untouched so
    // multi-line human summaries keep their exact historical shape.
    const summary = envelope !== undefined ? firstRestLine : rest;
    return { taskId, summary, ...(envelope !== undefined ? { envelope } : {}) };
}
/**
 * Compose a receipt text: the immutable header (+ human summary) followed,
 * when any envelope field is supplied, by exactly one complete JSON line.
 * @param taskId - correlation key echoed in the header.
 * @param summary - human-readable outcome tail on the header line.
 * @param fields - structured projection; omit entirely for a pure v1 receipt.
 */
export function formatReceipt(taskId, summary, fields) {
    const header = `[A2A receipt] task ${taskId}${summary !== '' ? ` ${summary}` : ''}`;
    if (fields === undefined)
        return header;
    const ordered = {};
    if (fields.outcome !== undefined)
        ordered['outcome'] = fields.outcome;
    if (fields.idempotencyKey !== undefined)
        ordered['idempotencyKey'] = fields.idempotencyKey;
    if (fields.sessionKey !== undefined)
        ordered['sessionKey'] = fields.sessionKey;
    if (fields.elapsedMs !== undefined)
        ordered['elapsedMs'] = fields.elapsedMs;
    if (fields.onBehalfOf !== undefined)
        ordered['onBehalfOf'] = fields.onBehalfOf;
    if (fields.authRef !== undefined)
        ordered['authRef'] = fields.authRef;
    if (fields.disposition !== undefined)
        ordered['disposition'] = fields.disposition;
    if (fields.by !== undefined)
        ordered['by'] = fields.by;
    if (fields.artifacts !== undefined && fields.artifacts.length > 0)
        ordered['artifacts'] = fields.artifacts;
    if (fields.question !== undefined)
        ordered['question'] = fields.question;
    if (fields.progress !== undefined)
        ordered['progress'] = fields.progress;
    if (fields.tickets !== undefined && fields.tickets.length > 0)
        ordered['tickets'] = fields.tickets;
    const keys = Object.keys(ordered);
    if (keys.length === 0)
        return header;
    return `${header}\n${JSON.stringify(ordered)}`;
}
/**
 * market N1c/N1d: the receipt switches that add fields (`a2a-net receipt` and the host's team face read the same ones):
 * `--by SEAT [--by-name NAME] [--by-team TEAM]`, `--artifacts KIND:ID[,KIND:ID…]`, and with `--attention`
 * `--question-id ID [--options A|B|…] [--default X]` (the receipt's one line is the question's text). Returns the fields,
 * or the usage error that sends nothing. cli/a2a.mjs keeps a copy of these rules (it runs without the plugin's sources).
 */
export function receiptExtras(flag, attention, text, now = () => new Date().toISOString()) {
    const fields = {};
    // market N2a/N2b: --progress N --state S [--ahead K] [--tickets JSON] (the one line is the step's summary).
    const step = flag('--progress');
    if (step !== undefined) {
        if (attention)
            return { error: '--progress does not go with --attention' };
        const ahead = flag('--ahead');
        const progress = parseProgress({ n: Number(step), state: flag('--state'), summary: text, at: now(), ...(ahead !== undefined ? { ahead: Number(ahead) } : {}) });
        if (progress === undefined || (ahead !== undefined && progress.ahead === undefined))
            return { error: `--progress takes a step number from 1 with --state ${PROGRESS_STATES.join('|')} [--ahead K]` };
        fields.progress = progress;
    }
    else if (flag('--state') !== undefined || flag('--ahead') !== undefined)
        return { error: '--state and --ahead go with --progress' };
    const ticketsJson = flag('--tickets');
    if (ticketsJson !== undefined) {
        let tickets;
        try {
            tickets = parseTickets(JSON.parse(ticketsJson));
        }
        catch {
            tickets = undefined;
        }
        if (tickets === undefined)
            return { error: `--tickets takes a JSON array of up to ${String(RECEIPT_FIELD_LIMITS.tickets)} {id, state, title?, seat?, outcome?}` };
        fields.tickets = tickets;
    }
    const seat = flag('--by');
    if (seat !== undefined) {
        const role = flag('--by-role');
        if (role !== undefined && !SEAT_ROLES.includes(role))
            return { error: `--by-role takes ${SEAT_ROLES.join(', ')}` };
        const seatId = flag('--by-seat-id');
        if (seatId !== undefined && !SEAT_ID_PATTERN.test(seatId))
            return { error: '--by-seat-id takes 1 to 64 of A-Z a-z 0-9 . _ : -' };
        const by = parseBy({ seat, seatId, name: flag('--by-name'), team: flag('--by-team'), role });
        if (by === undefined)
            return { error: `--by takes a seat id of at most ${String(RECEIPT_FIELD_LIMITS.short)} characters` };
        fields.by = by;
    }
    else if (flag('--by-name') !== undefined || flag('--by-team') !== undefined || flag('--by-role') !== undefined || flag('--by-seat-id') !== undefined)
        return { error: '--by-name, --by-team, --by-role and --by-seat-id go with --by' };
    const artifacts = flag('--artifacts');
    if (artifacts !== undefined) {
        // KIND:ID[,KIND:ID…], or a JSON array [{kind, id, title?}] when titles are wanted (a title may hold commas and colons).
        let parsed;
        if (artifacts.trim().startsWith('[')) {
            let list;
            try {
                list = JSON.parse(artifacts);
            }
            catch {
                list = undefined;
            }
            parsed = Array.isArray(list) ? list.map(item => { const one = parseArtifacts([item]); return one?.[0]; }) : [undefined];
        }
        else {
            const items = artifacts.split(',').map(item => item.trim()).filter(item => item !== '');
            parsed = items.map(item => { const at = item.indexOf(':'); return at > 0 ? { kind: item.slice(0, at), id: item.slice(at + 1) } : undefined; });
        }
        if (parsed.length === 0 || parsed.length > RECEIPT_FIELD_LIMITS.artifacts || parsed.some(item => item === undefined || parseArtifacts([item]) === undefined)) {
            return { error: `--artifacts takes up to ${String(RECEIPT_FIELD_LIMITS.artifacts)} KIND:ID items, comma-separated, or a JSON array of {kind, id, title?}` };
        }
        fields.artifacts = parsed;
    }
    const id = flag('--question-id');
    if (id !== undefined) {
        if (!attention)
            return { error: '--question-id goes with --attention' };
        const options = flag('--options')?.split('|').map(o => o.trim()).filter(o => o !== '');
        const question = parseQuestion({ id, text, ...(options !== undefined ? { options } : {}), default: flag('--default') });
        if (question === undefined)
            return { error: `--question-id takes letters, digits, . _ : - (at most ${String(RECEIPT_FIELD_LIMITS.questionId)} characters)` };
        if (options !== undefined && question.options?.length !== options.length)
            return { error: `--options takes up to ${String(RECEIPT_FIELD_LIMITS.options)} answers of at most ${String(RECEIPT_FIELD_LIMITS.short)} characters, separated by |` };
        fields.question = question;
    }
    else if (flag('--options') !== undefined || flag('--default') !== undefined)
        return { error: '--options and --default go with --question-id' };
    return { fields };
}
/** The task id a receipt rides: `ack-<task>`, `attention-<task>-<question id>` for a question, else `receipt-<task>`. */
export function receiptTaskId(task, disposition, question, progress) {
    if (disposition === 'progress' && progress !== undefined)
        return `progress-${task}-${String(progress.n)}`;
    return disposition === 'acknowledged' ? `ack-${task}` : disposition === 'attention' && question !== undefined ? `attention-${task}-${question.id}` : `receipt-${task}`;
}
