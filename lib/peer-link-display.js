export function peerLinkDisplay(peerUrl, d) {
    const { card } = d;
    if (card === undefined)
        return { link: 'stranger', verified: false };
    const origin = (url) => { try {
        return new URL(url).origin;
    }
    catch {
        return '';
    } };
    const peerOrigin = origin(peerUrl);
    const ownOrigins = new Set([d.ownUrl, ...d.ownAudiences ?? [], ...d.ownPeerClaimUrls ?? []].map(origin).filter(value => value !== ''));
    const bilateral = peerOrigin !== '' && d.seeds.some(url => origin(url) === peerOrigin) && (card.peers ?? []).some(url => ownOrigins.has(origin(url)));
    const exactMember = d.refs.some(ref => !d.ownHandles.has(ref) && (card.sessionTeams ?? []).some(row => row.team === ref) && !d.cards.some(other => other.publicKey !== card.publicKey && (other.sessionTeams ?? []).some(row => row.team === ref)));
    return { link: d.relayPaired === true || bilateral || exactMember ? 'linked' : 'stranger', verified: true };
}
