export class DiskError extends Error {
    code;
    paths;
    last;
    attempt;
    constructor(code, fields = {}) {
        super(code);
        this.name = 'DiskError';
        this.code = code;
        this.paths = fields.paths ?? [];
        this.last = fields.last;
        this.attempt = fields.attempt;
    }
}
export function missing() { throw new DiskError('not-found'); }
export function invalid() { throw new DiskError('invalid'); }
export function keys(input, allowed) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k)))
        invalid();
}
export function isCommit(id) {
    return typeof id === 'string' && /^[0-9a-f]{66}$/.test(id);
}
export function pieceName(name) {
    if (typeof name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/.test(name))
        invalid();
    return name;
}
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
export function leaf(s) {
    if (!s || /[\ud800-\udfff]/u.test(s) || /[\\/:*?"<>|\x00-\x1f\x7f]|[. ]$/u.test(s) || device.test(s))
        invalid();
    return s;
}
function decode(text) {
    try {
        return decodeURIComponent(text);
    }
    catch {
        return invalid();
    }
}
// Never run untrusted addresses through URL or path normalization. It would erase "..".
export function address(team, self, at) {
    if (typeof at !== 'string')
        invalid();
    const [where, version, ...extra] = at.split('@');
    const parts = where.split('/');
    let member = self;
    if (at.startsWith('a2a://')) {
        parts.splice(0, 2);
        if (decode(parts.shift() ?? '') !== team)
            missing();
        member = decode(parts.shift() ?? '');
        if (!member)
            missing();
    }
    if (extra.length || (version !== undefined && !isCommit(version)))
        invalid();
    const piece = pieceName(parts.shift() ?? '');
    return { member, piece, version, path: parts.map(p => leaf(decode(p))).join('/') };
}
export function uri(team, ref, version, path = '') {
    const names = [team, ref.member, ref.piece, ...(path ? path.split('/') : [])];
    return 'a2a://' + names.map(encodeURIComponent).join('/') + '@' + version;
}
