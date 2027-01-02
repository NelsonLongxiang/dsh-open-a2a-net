import { ORIGIN_CLAIM_VERIFY_MS } from "./origin-claim.js";
export const WIRE_ERROR_INBOUND_VERIFICATION = -32011;
export function hasOriginClaimFields(req) {
    // #1477 3b-3b-ii-a: a relay header counts too, so a request through a relay is always decided by its relayed claim.
    return Object.keys(req.headers).some(name => name.toLowerCase().startsWith('x-a2a-caller') || name.toLowerCase() === 'x-a2a-body-sha256' || name.toLowerCase().startsWith('x-a2a-relay'));
}
export async function completeInboundVerification(work, timeoutMs = ORIGIN_CLAIM_VERIFY_MS) {
    let timer;
    const deadline = Date.now() + timeoutMs;
    try {
        const expired = new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, reason: 'verification-timeout' }), timeoutMs); });
        const result = await Promise.race([Promise.resolve().then(work).catch(() => ({ ok: false, reason: 'no-card' })), expired]);
        return Date.now() >= deadline ? { ok: false, reason: 'verification-timeout' } : result;
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
export function verifiedInboundAdmission(claim, present, requireBound, admit) {
    if (present && (!claim.ok || (requireBound && !claim.bound)))
        return { ok: false, reason: claim.ok ? 'bound-verification-required' : claim.reason === 'absent' ? 'incomplete-verification' : claim.reason };
    return { ok: true, admission: admit(claim.ok ? claim.card.publicKey : undefined) };
}
