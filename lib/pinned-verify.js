/**
 * #1477 Slice 3b-1b — local pinned-key verification behind the hot switch.
 *
 * With `originClaimPinnedKeys` on, a request from a paired host is verified under the key pinned in its
 * pairing record, with no card fetched online (C-min §3.1). This module is that verifier. Given what a
 * request states, the bytes it sent, the switch and the pairing book, it answers one of three things:
 * verified; refused by name; or not the pinned path's to decide — the switch is off, or the book holds no
 * row for this caller — and then today's online-card verification decides, unchanged (C-min §3.2).
 *
 * Rulings (#1477): O1, O2, O4, O5 A (comment 7856696953); L7 A, L8 A (comment 7872545050).
 * - O1 A: only the bound forms prove anything. A request with body bytes, or with Sig3, is verified on Sig3
 *   and its digest; any other request is verified on Sig2. v1 is never proof, so the input has no v1 field:
 *   an envelope with only v1, or a body with only Sig2, refuses as `paired-sig-version`. A v1 signature sent
 *   beside a bound form changes nothing — today's senders attach one while #64's window is open.
 * - O2 A: `X-A2A-Caller-KeyFp` only selects the row. The book answers `ambiguous` or `key-fp-mismatch`;
 *   no key is ever tried in turn.
 * - O4 A: a valid cached card for the same address with another key refuses as `paired-key-conflict` and
 *   counts. It never switches keys.
 * - O5 A: the switch is read per request, so turning it off sends the next request the online way.
 * - L7 A: a row without the owner's review refuses as `paired-unreviewed`.
 * - L8 A: the switch is read once, when the request arrives, and that verdict stands until the request
 *   finishes; a request arriving after the flip goes the online way. Requests that came through a relay
 *   belong to the relay slices.
 *
 * The counters are the pinned path's own (C-min §3.3): nothing here moves #64's `WindowMeasure`.
 *
 * The host calls `pinnedClaim` from its request wrapper ahead of the online verifier (src/index.ts verifyOriginClaim); the
 * switch is the hot key `originClaimPinnedKeys`, and the counters show in state and net-doctor (3b-1b-ii).
 * Tests: tests/unit/pinned-verify.spec.ts, tests/mesh/pinned-key-inbound.spec.ts.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pinned-verify
 */
import { sameHostUrl } from "./live-net-config.js";
import { ORIGIN_CLAIM_SKEW_MS, bodyBoundCanonical, boundCanonical, originBodySha256, originClaimCallerShape, originOf, pathOf, requestAudiences, verifiesUnder, } from "./origin-claim.js";
/** The reasons that hand a request to today's online-card verification. */
const goesOnline = (reason) => reason === 'not-enabled' || reason === 'not-paired';
/** How each answer of the book ends the pinned path, other than a single active row. */
const BOOK_ANSWER = {
    unreadable: 'paired-store-unreadable',
    none: 'not-paired',
    revoked: 'paired-revoked',
    ambiguous: 'paired-ambiguous',
    'url-not-allowed': 'paired-url-not-allowed',
    'key-fp-mismatch': 'paired-bad-sig',
    unreviewed: 'paired-unreviewed',
};
/** The pinned-key verifier. One per host: the switch and the counters are the host's. */
export class PinnedKeyVerifier {
    // Explicit fields, not constructor parameter properties: Node's type-stripping does not transform those.
    switchSource;
    counters;
    constructor(switchSource, counters) {
        this.switchSource = switchSource;
        this.counters = counters;
    }
    /**
     * Verify one request under a pinned key, refuse it, or hand it to the online path. Synchronous: the
     * switch is read once at entry, and nothing after that reading can change the verdict (L8 A).
     * @param input what the request states, and the bytes it sent
     * @param trust the pairing book, read only
     */
    verify(input, trust) {
        if (this.switchSource.read() !== 'on')
            return { ok: false, reason: 'not-enabled' };
        const found = trust.lookupForPinnedKey({
            team: input.caller, callerUrl: input.callerUrl, ...(input.keyFp !== undefined ? { keyFp: input.keyFp } : {}),
        });
        if (found.state !== 'active') {
            if (found.state === 'revoked')
                this.counters.revokedRefused();
            return { ok: false, reason: BOOK_ANSWER[found.state] };
        }
        const { caller, callerUrl, ts, audience, method, path } = input;
        if (!originClaimCallerShape.test(caller))
            return { ok: false, reason: 'bad-caller-shape' };
        if (!Number.isFinite(ts) || ts <= 0 || Math.abs(input.now - ts) > ORIGIN_CLAIM_SKEW_MS)
            return { ok: false, reason: 'bad-ts' };
        const audienceOrigin = originOf(audience);
        if (audienceOrigin === '' || !input.audiences.some(own => originOf(own) === audienceOrigin))
            return { ok: false, reason: 'wrong-audience' };
        const bodyBound = input.sig3 !== undefined || (input.rawBody !== undefined && input.rawBody.byteLength > 0);
        let canonical;
        let signature;
        if (bodyBound) {
            if (input.sig3 === undefined || input.sig3 === '')
                return { ok: false, reason: 'paired-sig-version' };
            const digest = input.bodySha256 ?? '';
            if (!/^[A-Za-z0-9_-]{43}$/.test(digest) || input.rawBody === undefined || originBodySha256(input.rawBody) !== digest)
                return { ok: false, reason: 'body-mismatch' };
            canonical = bodyBoundCanonical(caller, callerUrl, ts, audience, method, path, digest);
            signature = input.sig3;
        }
        else {
            if (input.sig2 === undefined || input.sig2 === '')
                return { ok: false, reason: 'paired-sig-version' };
            canonical = boundCanonical(caller, callerUrl, ts, audience, method, path);
            signature = input.sig2;
        }
        if (input.cachedCardKey !== undefined && input.cachedCardKey !== found.row.publicKey) {
            this.counters.keyConflict();
            return { ok: false, reason: 'paired-key-conflict' };
        }
        if (!verifiesUnder(found.row.publicKey, canonical, signature))
            return { ok: false, reason: 'paired-bad-sig' };
        this.counters.verified();
        return { ok: true, caller, callerUrl, bodyBound, pairId: found.row.id, publicKey: found.row.publicKey };
    }
}
/**
 * O4 A: the newest warm, valid card the host holds for a caller URL: inside the cache window, not expired, at the same
 * address with trailing slashes ignored (a peer's claimed URL and this host's cache key are often spelled apart).
 * @param cache the host's card cache, read only
 * @param callerUrl the URL the request claims
 * @param now the clock, epoch milliseconds
 * @param ttlMs the cache window (`cardCacheTtlMs`)
 */
export function warmCardFor(cache, callerUrl, now, ttlMs) {
    let newest;
    for (const [url, entry] of cache) {
        if (entry.card === undefined || entry.card.expiresAt <= now || now - entry.at >= ttlMs || !sameHostUrl(url, callerUrl))
            continue;
        if (newest === undefined || entry.at > newest.at)
            newest = { at: entry.at, card: entry.card };
    }
    return newest?.card;
}
/**
 * The host's pinned path for one request (C-min §3.1), in the online verifier's verdict shape. Undefined sends the request
 * on to the online path unchanged: the switch is off, the request carries no envelope, the claimed team has no pairing,
 * or the claim URL names a CLI deposited here (#1486 review, minor 4).
 * @param req the inbound request
 * @param d what the host holds
 */
export function pinnedClaim(req, d) {
    const header = (name) => (req.headers[name] === undefined ? undefined : String(req.headers[name]));
    if (!Object.keys(req.headers).some(name => name.startsWith('x-a2a-caller') || name === 'x-a2a-body-sha256'))
        return undefined;
    const callerUrl = header('x-a2a-caller-url') ?? '';
    if (d.cliDeposited?.(callerUrl) === true)
        return undefined;
    const warm = warmCardFor(d.cardCache, callerUrl, d.now, d.cardCacheTtlMs);
    const keyFp = header('x-a2a-caller-keyfp'), sig2 = header('x-a2a-caller-sig2'), sig3 = header('x-a2a-caller-sig3'), bodySha256 = header('x-a2a-body-sha256');
    const verdict = d.verifier.verify({
        caller: header('x-a2a-caller') ?? '', callerUrl, ts: Number(header('x-a2a-caller-ts') ?? ''), audience: header('x-a2a-caller-aud') ?? '',
        method: req.method ?? '', path: pathOf(req.url ?? ''),
        ...(keyFp !== undefined ? { keyFp } : {}), ...(sig2 !== undefined ? { sig2 } : {}), ...(sig3 !== undefined ? { sig3 } : {}),
        ...(bodySha256 !== undefined ? { bodySha256 } : {}), ...(d.rawBody !== undefined ? { rawBody: d.rawBody } : {}),
        ...(warm !== undefined ? { cachedCardKey: warm.publicKey } : {}),
        audiences: [...requestAudiences(req, d.audiences, d.loopbackArrival)],
        now: d.now,
    }, d.trust);
    if (!verdict.ok)
        return goesOnline(verdict.reason) ? undefined : { ok: false, reason: verdict.reason };
    // The card downstream reads: the warm one when it holds the pinned key, else only the record's identity. That one is
    // unsigned, so verifyCard refuses it and nothing that needs a signed card can use it; it is never cached.
    const card = warm !== undefined && warm.publicKey === verdict.publicKey && warm.team === verdict.caller
        ? warm
        : { name: verdict.caller, team: verdict.caller, session: '', capabilities: {}, expiresAt: d.now + d.cardCacheTtlMs, publicKey: verdict.publicKey, signature: '' };
    return { ok: true, caller: verdict.caller, callerUrl: verdict.callerUrl, card, bound: true, verifiedVia: 'paired-pin', pairId: verdict.pairId, ...(verdict.bodyBound ? { bodyBound: true } : {}) };
}
