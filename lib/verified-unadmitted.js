/**
 * #838 S2f: bounded in-memory ring of cryptographically VERIFIED inbound callers refused for missing
 * canvas/team admission on this host.
 *
 * Security boundary (docs/design/838-cross-host-link-remaining.md §2.4):
 * - ONLY accepts requests whose `OriginClaim` already verified (`claim.ok === true`, Ed25519 card key verified).
 * - NEVER accepts unverified `claimRejectsRecent` rows; NEVER auto-admits or auto-mutates canvas/network state.
 * - Exposed read-only via `GET /__dsh_a2a/net-doctor` and `superagent_net_doctor` so the team builder can draft
 *   an owner-confirmed admission blueprint from verified facts rather than guesswork.
 * @module @nelsonlongxiang/dsh-open-a2a-net/verified-unadmitted
 */
import { canvasOwnerFingerprint } from "./canvas-id.js";
export const VERIFIED_UNADMITTED_MAX = 16;
const FIELD_MAX = 160;
function cleanOrigin(raw) {
    if (raw === '' || raw.length > 512)
        return undefined;
    try {
        const u = new URL(raw);
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '')
            return undefined;
        return u.origin;
    }
    catch {
        return undefined;
    }
}
function cleanText(raw) {
    const trimmed = raw.trim();
    return trimmed === '' || trimmed.length > FIELD_MAX ? undefined : trimmed;
}
export class VerifiedUnadmittedRing {
    rows = [];
    max;
    now;
    constructor(options = {}) {
        this.max = Math.max(1, Math.min(VERIFIED_UNADMITTED_MAX, Math.floor(options.max ?? VERIFIED_UNADMITTED_MAX)));
        this.now = options.now ?? (() => Date.now());
    }
    /** Record one cryptographically verified caller that lacked admission for `targetTeam`. Returns true if recorded. */
    record(input) {
        const caller = cleanText(input.caller);
        const targetTeam = cleanText(input.targetTeam);
        const callerOrigin = cleanOrigin(input.callerOrigin);
        const signerKey = cleanText(input.signerKey);
        if (caller === undefined || targetTeam === undefined || callerOrigin === undefined || signerKey === undefined)
            return false;
        const signerFp8 = canvasOwnerFingerprint(signerKey);
        const at = this.now();
        const isCli = input.isCli === true;
        const idx = this.rows.findIndex(row => row.caller === caller
            && row.callerOrigin === callerOrigin
            && row.signerFp8 === signerFp8
            && row.targetTeam === targetTeam
            && row.isCli === isCli);
        if (idx >= 0) {
            const prior = this.rows[idx];
            this.rows.splice(idx, 1);
            this.rows.unshift({ ...prior, count: prior.count + 1, lastAt: at });
            return true;
        }
        this.rows.unshift({ caller, callerOrigin, signerFp8, targetTeam, isCli, count: 1, lastAt: at });
        if (this.rows.length > this.max)
            this.rows.length = this.max;
        return true;
    }
    /** Newest-first read-only snapshot of verified-but-unadmitted inbound attempts. */
    list() {
        return this.rows.map(row => ({ ...row }));
    }
}
