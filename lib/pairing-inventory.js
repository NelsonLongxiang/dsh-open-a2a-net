/**
 * #952 Stage 0: the read-only pre-migration inventory. Before any host-to-host pairing exists (P1 is not built), the owner
 * needs one list of every peer link this host has today, with what a later pairing would pin: the peer's base URL, its team,
 * the fingerprint of its public key, and what hand-written configuration only serves that peer.
 *
 * It makes no request and changes nothing. A fingerprint comes only from a peer card this host already holds; a peer with no
 * card in the cache says `unknown`, never a guess. No key, credential or full public key is output, only the 8-hex
 * fingerprint a canvas id already carries (src/canvas-id.ts). Which links are safe to migrate is the owner's call, made with
 * the other host's own inventory beside this one: nothing here pairs, unpairs, or edits `peers`.
 * @module @nelsonlongxiang/dsh-open-a2a-net/pairing-inventory
 */
import { canvasOwnerFingerprint } from "./canvas-id.js";
import { sameHostUrl } from "./live-net-config.js";
import { peerNetCapability } from "./peer-net-capability.js";
const NOT_BUILT = 'Host-to-host pairing (#952 P1) is not built: this lists today\'s hand-written links only. Nothing here pairs, unpairs or edits peers, and the other host must be read from its own inventory.';
export function pairingInventory(args) {
    const groups = [];
    for (const peer of args.peers) {
        const group = groups.find(g => sameHostUrl(g[0], peer));
        if (group === undefined)
            groups.push([peer]);
        else if (!group.includes(peer))
            group.push(peer);
    }
    const edges = groups.map((group) => {
        const [baseUrl, ...also] = group;
        const row = args.cards.find(r => group.some(spelling => sameHostUrl(r.url, spelling)));
        const key = row?.card?.publicKey;
        const fingerprint = key === undefined || key === '' ? '' : canvasOwnerFingerprint(key);
        const cardState = row === undefined ? 'not-cached' : row.card === undefined ? (row.miss === true ? 'last-fetch-failed' : 'not-cached') : fingerprint === '' ? 'no-key' : 'cached';
        const claimKey = Object.keys(args.originClaimByPeer).find(k => group.some(spelling => sameHostUrl(k, spelling)));
        const notes = [];
        if (cardState === 'not-cached')
            notes.push('No card is cached for this peer, so its team and fingerprint are unknown. Do not pair on a fingerprint you have not read from the peer itself.');
        if (cardState === 'last-fetch-failed')
            notes.push('The last fetch of this peer\'s card failed: its fingerprint is unknown, and the link may not be working today.');
        if (cardState === 'no-key')
            notes.push('The cached card carries no public key: it cannot be pinned.');
        if (also.length > 0)
            notes.push('This peer is written more than one way in peers; a pairing would hold one, so settle on one spelling first.');
        const capability = peerNetCapability(row?.card);
        if (cardState === 'cached' && (capability.liveNetConfig.state === 'unsupported' || capability.blueprintTargetHost.state === 'unsupported'))
            notes.push(...capability.notes);
        if (claimKey !== undefined)
            notes.push('originClaimByPeer holds a claim URL for this peer: hand configuration that only serves this link, to be removed with it when the link moves off peers.');
        return {
            baseUrl, alsoWrittenAs: also, cardState,
            ...(row?.card?.team !== undefined && row.card.team !== '' ? { team: row.card.team } : {}),
            fingerprint: fingerprint === '' ? 'unknown' : fingerprint,
            netConfig: { liveNetConfig: capability.liveNetConfig.state, blueprintTargetHost: capability.blueprintTargetHost.state },
            ...(claimKey !== undefined ? { claimOverride: args.originClaimByPeer[claimKey] } : {}),
            notes,
        };
    });
    const withFingerprint = edges.filter(e => e.fingerprint !== 'unknown').length;
    const notes = [NOT_BUILT];
    if (edges.length === 0)
        notes.push('peers is empty: there is no hand-written link to migrate.');
    const fingerprints = edges.filter(e => e.fingerprint !== 'unknown').map(e => e.fingerprint);
    if (new Set(fingerprints).size < fingerprints.length)
        notes.push('Two links show the same fingerprint: one host is listed under two addresses. A pairing is per host key, so read which address is the one to keep.');
    return {
        ownFingerprint: canvasOwnerFingerprint(args.ownPublicKey) || 'unknown',
        edges,
        summary: { links: edges.length, withFingerprint, withoutFingerprint: edges.length - withFingerprint, withClaimOverride: edges.filter(e => e.claimOverride !== undefined).length, audiences: args.originClaimAudiences.length },
        notes,
    };
}
