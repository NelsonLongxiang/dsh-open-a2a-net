/**
 * #1477 Slice 3b-1a — local pairing trust record: the read path the pinned-key verifier (3b-1b)
 * consumes, and the O3 A address list the owner's pairing confirmation writes.
 *
 * The book itself stays `PairedPeers` (src/paired-peers.ts). This module only reads it, and the
 * optional trust field added to a row is:
 * - O3 A — `verifiedCallerUrls` holds canonical root origins only, at most `PAIRED_AUDIENCES_MAX`,
 *   written only when the owner confirms a pairing (the W2/W3 sources in
 *   docs/design/1477-paired-record-inventory.md §3). Never appended at run time from what a request
 *   says about itself (no TOFU). Absent on rows written before this field: absence means "not
 *   confirmed for the pinned-key path", never "any address goes".
 * - O2 A — `X-A2A-Caller-KeyFp` is a locator: it selects one row among several that share a team.
 *   It never stands in for signature verification, and several active rows that it cannot separate
 *   refuse as ambiguous. No key is ever tried in turn.
 *
 * Nothing here writes: the lookup reads `PairedPeers.list()` and returns the row or a refusal. In
 * particular a request naming an address that is not on the row changes nothing on disk.
 *
 * L7 A (ruled 2026-12-19, https://github.com/NelsonLongxiang/dsh-open-a2a-net/issues/1477#issuecomment-7872545050):
 * a row serves the pinned-key path only with the owner's `review` beside its address list. A pairing confirmed from now
 * on carries both; a row written before carries neither until the owner reviews it (`review-pair` on `/__dsh_a2a/pair`,
 * `PairedPeers.review`). Until then it is refused as `unreviewed`, never given a list derived from `baseUrl`; pairing
 * management, revoke and rollback treat it as before.
 *
 * Tests: tests/unit/paired-trust.spec.ts (O2, O3, R1–R8 and L7), tests/unit/pair-face.spec.ts (the review entry).
 * @module @nelsonlongxiang/dsh-open-a2a-net/paired-trust
 */
import { sameHostUrl } from "./live-net-config.js";
import { isRootOriginUrl, originOf } from "./origin-claim.js";
import { hostKeyFingerprint } from "./pair-intake.js";
import { PairedPeers } from "./paired-peers.js";
/** The full 64-hex fingerprint of a row's pinned key, or undefined when it does not parse as one. */
const pinnedKeyFp = (row) => hostKeyFingerprint(row.publicKey);
/**
 * The two shapes `X-A2A-Caller-KeyFp` may take (C-min §2.1): the 8-hex canvas owner fingerprint
 * or the 64-hex host key fingerprint, lower case.
 */
const LOCATOR_FP = /^(?:[0-9a-f]{8}|[0-9a-f]{64})$/;
/**
 * Whether a row's pinned key matches the locator the caller sent. The 8-hex value is the first
 * 8 hex of the 64-hex one (both are SHA-256 over the same key bytes), so either is a prefix of
 * the row's pinned fingerprint. A locator of any other shape matches nothing. It only narrows the
 * candidate set — the verifier still checks the signature.
 */
const locatorMatches = (row, keyFp) => LOCATOR_FP.test(keyFp) && (pinnedKeyFp(row)?.startsWith(keyFp) ?? false);
/** The caller's stated address as a canonical root origin, or '' when it is not one. */
const declaredRoot = (caller) => isRootOriginUrl(caller.callerUrl) ? originOf(caller.callerUrl) : '';
/** Whether a row is held for this root origin: its `baseUrl`, a stored audience or a confirmed root (O3 A). */
const rowHoldsRoot = (row, root) => root !== '' && [row.baseUrl, ...row.audiences, ...(row.verifiedCallerUrls ?? [])].some(url => originOf(url) === root);
/**
 * Whether a tombstone is held for what the caller states: the same address (`baseUrl` exactly, or
 * the root origin of any address the row holds), or the same pinned key when the caller sends its
 * fingerprint. A team is not needed here: a tombstone for an address or a key wins whatever team
 * the request claims.
 */
const tombstoneMatches = (row, caller) => {
    if (row.revokedAt === null)
        return false;
    if (sameHostUrl(row.baseUrl, caller.callerUrl) || rowHoldsRoot(row, declaredRoot(caller)))
        return true;
    return caller.keyFp !== undefined && locatorMatches(row, caller.keyFp);
};
/** Whether the caller's stated address is one of the row's confirmed canonical root origins (O3 A). */
const addressAllowed = (row, callerUrl) => {
    if (!isRootOriginUrl(callerUrl))
        return false;
    const origin = originOf(callerUrl);
    return (row.verifiedCallerUrls ?? []).some(root => originOf(root) === origin);
};
/**
 * The reader 3b-1b consumes. It reads the same book `PairedPeers` keeps, row by row through the
 * same validation, and answers one of:
 *
 * - `unreadable`: the book cannot be trusted (fail closed, never treated as empty);
 * - `revoked`: a tombstone names this address or this pinned key;
 * - `ambiguous`: several of the team's active rows hold the stated address, or match the locator (O2 A);
 * - `key-fp-mismatch`: the locator names no pinned key among the team's active rows;
 * - `unreviewed`: the selected row carries no owner review (L7 A), so it is refused, never guessed;
 * - `url-not-allowed`: the stated address is not one of the row's confirmed root origins, or no row of the team holds it;
 * - `none`: nothing is held for this caller's team (an unpaired source, to the online-card path);
 * - `active`: the one row the caller may be verified against.
 */
export class PairedTrust {
    path;
    /**
     * @param path `<dsh-home>/a2a/paired-peers.json`, the book `PairedPeers` already keeps.
     */
    constructor(path) {
        this.path = path;
    }
    lookupForPinnedKey(caller) {
        const rows = new PairedPeers(this.path).list();
        if (rows === undefined)
            return { state: 'unreadable' };
        if (rows.some(row => tombstoneMatches(row, caller)))
            return { state: 'revoked' };
        const active = rows.filter(row => row.revokedAt === null && row.team === caller.team);
        if (active.length === 0)
            return { state: 'none' };
        let selected;
        if (caller.keyFp !== undefined) {
            const named = active.filter(row => locatorMatches(row, caller.keyFp));
            if (named.length === 0)
                return { state: 'key-fp-mismatch' };
            if (named.length > 1)
                return { state: 'ambiguous' };
            selected = named[0];
        }
        else {
            // O2 A: without a locator, (team, callerUrl) selects. One row of the team needs no address to be chosen;
            // it still has to pass the review and the address check below.
            const atAddress = active.length > 1 ? active.filter(row => rowHoldsRoot(row, declaredRoot(caller))) : active;
            if (atAddress.length > 1)
                return { state: 'ambiguous' };
            if (atAddress.length === 0)
                return { state: 'url-not-allowed' };
            selected = atAddress[0];
        }
        if (selected.review === undefined || selected.verifiedCallerUrls === undefined)
            return { state: 'unreviewed' };
        if (!addressAllowed(selected, caller.callerUrl))
            return { state: 'url-not-allowed' };
        return { state: 'active', row: selected };
    }
}
