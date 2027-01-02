/** Read-only canvas ownership projection; never authorizes or selects a dispatch candidate. */
import { advertisedCanvasTeams } from "./peer-directory.js";
import { splitQualifiedMember } from "./canvas-member.js";
import { qualifiedCanvasId, splitCanvasOwner } from "./canvas-id.js";
export function canvasOwners(local, ownUrl, peers, ownPublicKey) {
    const rows = local.map(row => {
        const id = qualifiedCanvasId(row.team, ownPublicKey);
        return { ...row, ...(id !== row.team ? { id } : {}), owner: ownUrl, memberCount: row.members.length, local: true };
    });
    const seen = new Set();
    for (const { url, card } of peers)
        for (const entry of card.expiresAt > Date.now() ? advertisedCanvasTeams(card) : []) {
            const key = JSON.stringify([card.publicKey, card.session, entry.team]);
            if (seen.has(key))
                continue;
            seen.add(key);
            const id = qualifiedCanvasId(entry.team, card.publicKey);
            rows.push({
                team: entry.team,
                ...(id !== entry.team ? { id } : {}),
                name: entry.name,
                owner: url,
                memberCount: entry.members.length,
                local: false,
                members: entry.members,
                scopeMembers: entry.members.filter(ref => !(card.sessionTeams ?? []).some(session => session.team === ref)),
            });
        }
    return rows;
}
export function canvasMemberships(owners, handle, localId, resolveLocal) {
    return owners.flatMap(row => {
        const matched = (row.scopeMembers ?? row.members).filter(ref => (row.local && localId !== undefined && ref === localId) ||
            (resolveLocal !== undefined && localId !== undefined && (ref === handle || splitQualifiedMember(ref)?.handle === handle) && resolveLocal(ref) === localId) ||
            (resolveLocal === undefined && ref === handle));
        if (!matched.length)
            return [];
        const inferred = matched.some(ref => ref === handle && splitQualifiedMember(ref) === undefined);
        const { members: _members, scopeMembers: _scopeMembers, ...detail } = row;
        return [{ ...detail, provenance: inferred ? 'unknown' : 'confirmed', ...(inferred ? { compatibilityInference: true } : {}) }];
    });
}
export function canvasFailure(team, owners, reason) {
    const split = splitCanvasOwner(team);
    if (!/^.+\/canvas\/[^/]+$/.test(split.team))
        return reason;
    const matches = owners.filter(row => row.team === split.team && (split.owner === undefined || splitCanvasOwner(row.id ?? '').owner === split.owner));
    if (matches.length === 0)
        return reason + ' — canvas-not-found: no matching team in the currently visible verified canvas directory (may be absent or outside your information scope; not proof of fleet-wide absence)';
    const list = matches.map(row => row.owner + ' (' + (row.id ?? row.team) + ', members=' + row.memberCount + ')').join('; ');
    if (matches.length > 1)
        return reason + ' — canvas-multiple-owners: ' + list + ' — use an unambiguous owner-qualified canvas id (<zone>/canvas/<name>@<fp8>); do not guess a host';
    return reason + ' — canvas-owner: ' + list + ' — existing refusal/prerequisite above still applies; an owner URL is discovery, not a direct-connect requirement or permission to bypass home';
}
