/** Session-member provenance (#334). fp8 selects an owner; only a full key anchors it. */
import { createPublicKey } from 'node:crypto';
import { canvasOwnerFingerprint } from "./canvas-id.js";
import { CLI_HANDLE_RE } from "./cli-deposit.js";
/** CLI handles keep their existing home/deposit rules and are never parsed as session members. */
export function splitQualifiedMember(ref) {
    if (CLI_HANDLE_RE.test(ref))
        return undefined;
    const match = /^([^/\s@]+\/[0-9a-f]{8})@([0-9a-f]{8})$/.exec(ref);
    return match ? { handle: match[1], fingerprint: match[2] } : undefined;
}
export function splitTeamRef(ref) {
    const match = /^([^/\s@]+)\/canvas\/([^/\s@]{1,40})@([0-9a-f]{8})$/.exec(ref);
    return match ? { zone: match[1], name: match[2], team: `${match[1]}/canvas/${match[2]}`, fingerprint: match[3] } : undefined;
}
/** Whether `key` is a well-formed ed25519 key whose fingerprint the ref names. */
export function validKeyFor(fingerprint, key) {
    if (!key || canvasOwnerFingerprint(key) !== fingerprint)
        return false;
    try {
        const bytes = Buffer.from(key, 'base64'), publicKey = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
        return publicKey.asymmetricKeyType === 'ed25519' && publicKey.export({ format: 'der', type: 'spki' }).equals(bytes) && bytes.toString('base64') === key;
    }
    catch {
        return false;
    }
}
export function validTeamOwner(ref, key) {
    const team = splitTeamRef(ref);
    return team !== undefined && validKeyFor(team.fingerprint, key);
}
export function validMemberOwner(ref, key) {
    const member = splitQualifiedMember(ref);
    if (!member || !key || canvasOwnerFingerprint(key) !== member.fingerprint)
        return false;
    try {
        const bytes = Buffer.from(key, 'base64'), publicKey = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
        return publicKey.asymmetricKeyType === 'ed25519' && publicKey.export({ format: 'der', type: 'spki' }).equals(bytes) && bytes.toString('base64') === key;
    }
    catch {
        return false;
    }
}
export function qualifiedSessionMember(handle, key) {
    const ref = handle + '@' + canvasOwnerFingerprint(key);
    return validMemberOwner(ref, key) ? ref : undefined;
}
export function memberProvenance(ref, ownerKey, ownKey) {
    if (CLI_HANDLE_RE.test(ref))
        return 'cli';
    if (!ref.includes('/'))
        return 'local-id';
    const qualified = splitQualifiedMember(ref);
    if (!qualified)
        return ref.includes('@') ? 'conflict' : 'unknown';
    if (ownerKey === undefined)
        return qualified.fingerprint === canvasOwnerFingerprint(ownKey) ? 'confirmed-local' : 'unknown';
    if (!validMemberOwner(ref, ownerKey))
        return 'conflict';
    if (qualified.fingerprint === canvasOwnerFingerprint(ownKey) && ownerKey !== ownKey)
        return 'conflict';
    return ownerKey === ownKey ? 'confirmed-local' : 'confirmed-remote';
}
/**
 * Whether a caller declares a capability on its verified card (superagent-market-progress-roster P1/P3): the caller is a
 * canvas remote member whose full key this host pinned (exactly one key across the canvases), and a cached verified card
 * with that key carries `capabilities[name] === true`. A CLI identity, an unpinned caller or a card not fetched yet
 * declares nothing.
 */
export function pinnedCallerDeclares(caller, name, members, ownerKeyOf, cards) {
    const keys = new Set(members.filter(ref => splitQualifiedMember(ref)?.handle === caller).map(ownerKeyOf).filter((key) => typeof key === 'string' && key !== ''));
    if (keys.size !== 1)
        return false;
    const [key] = [...keys];
    for (const card of cards)
        if (card?.publicKey === key && card?.capabilities?.[name] === true)
            return true;
    return false;
}
