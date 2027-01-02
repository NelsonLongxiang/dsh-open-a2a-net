/** Shared Bash terminals. The wire carries actions, never an identity or a DSH tool/session id. */
import { CLI_HANDLE_RE } from "../cli-deposit.js";
export const MAX_BODY = 64 * 1024;
export const MAX_TEXT = 16 * 1024;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Never distinguish a missing address from a team or membership the caller cannot see. */
export function terminalRefusalNext(code) {
    switch (code) {
        case 'not-found': return 'Check the address and your current team membership with the owner.';
        case 'off': return 'Ask the host owner to enable this team. Existing terminals can still be read and stopped.';
        case 'not-trusted': return 'Ask the host owner to allow your full CLI handle for this team.';
        case 'untrusted-origin': return 'Use your own published CLI identity and home API key. Sign the exact request body.';
        case 'not-your-turn': return 'Read the latest screen. Ask the current hand for a nomination or wait for the idle interval before taking over.';
        case 'gap':
        case 'stale-hand':
        case 'conflict':
        case 'already-applied':
        case 'uncertain':
            return 'Check read and ledger for the current epoch and sequence before sending anything else.';
        case 'over': return 'Read the final state. Start another terminal in the same team folder to continue.';
        case 'bad-folder': return 'Use an existing directory inside the configured team root.';
        case 'cleanup-unconfirmed': return 'Have the host owner check remaining processes before starting another terminal.';
        case 'busy': return 'Wait for pending work to finish and retry with the same request ID.';
        case 'unavailable': return 'Check the ledger and ask the owner to check the live DSH member and Bash backend.';
        default: return 'Check a2a-net terminal arguments and send one bounded, signed JSON POST.';
    }
}
export const refused = (code) => ({ ok: false, code, next: terminalRefusalNext(code) });
export function addressOf(team, id) {
    return `a2a://${encodeURIComponent(team)}/terminal/${id}`;
}
function label(x, max) {
    return typeof x === 'string' && x.length > 0 && x.length <= max && !/[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(x);
}
export function teamOf(address) {
    const parts = /^a2a:\/\/([^/]{1,2304})\/terminal\/([0-9a-f-]{36})$/.exec(address);
    if (!parts || !uuid.test(parts[2]))
        return;
    try {
        const team = decodeURIComponent(parts[1]);
        if (label(team, 256) && addressOf(team, parts[2]) === address)
            return team;
    }
    catch { /* non-canonical URL */ }
}
const integer = (v, min = 1, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const handle = (v) => typeof v === 'string' && CLI_HANDLE_RE.test(v);
const input = (v) => typeof v === 'string' && Buffer.byteLength(v) <= MAX_TEXT && !/[\0\uD800-\uDFFF]/u.test(v);
/** Strictly separate read actions from writes. Never spread a caller's object into a tool call. */
export function parseAction(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return;
    const v = value;
    if (typeof v.requestId !== 'string' || !uuid.test(v.requestId))
        return;
    const only = (...fields) => Object.keys(v).every(k => k === 'act' || k === 'requestId' || fields.includes(k));
    if (v.act !== 'start' && (typeof v.address !== 'string' || !teamOf(v.address)))
        return;
    const valid = () => {
        switch (v.act) {
            case 'start':
                return only('team', 'folder', 'text', 'next') && label(v.team, 256) && label(v.folder, 2048)
                    && (v.text === undefined || input(v.text)) && (v.next === undefined || handle(v.next));
            case 'read':
                return only('address', 'offset', 'count') && (v.offset === undefined || integer(v.offset, 0, 1_000_000))
                    && (v.count === undefined || integer(v.count, 1, 200));
            case 'type':
                return only('address', 'epoch', 'seq', 'text', 'interrupt', 'submit', 'next') && integer(v.epoch) && integer(v.seq)
                    && (v.next === undefined || handle(v.next))
                    && (v.interrupt === true ? v.text === undefined && v.submit === undefined
                        : v.interrupt === undefined && input(v.text) && (v.submit === undefined || typeof v.submit === 'boolean'));
            case 'take': return only('address', 'epoch') && integer(v.epoch);
            case 'stop': return only('address');
            case 'ledger':
                return only('address', 'before', 'limit', 'member') && (v.before === undefined || integer(v.before))
                    && (v.limit === undefined || integer(v.limit, 1, 100)) && (v.member === undefined || handle(v.member));
            default: return false;
        }
    };
    return valid() ? value : undefined;
}
