/**
 * #1477 3b-3b-ii: what the receiving host B checks before it takes a request that came through a relay R, in the order of
 * docs/design/1477-relay-hop.md §5. The host reads the hop (`readRelayHop`) and verifies A's claim on the pinned path
 * first; this decides the rest from this host's grant book and pairing book. Pure: no I/O and no clock of its own.
 *
 * The caller is told only `relay-hop`, whatever the reason (docs/design/1477-pairing-relay-protocol.md §6: a refusal about
 * the relay, the grant or its scope does not reveal the grants held here); the reason goes to this host's log and counters.
 * @module @nelsonlongxiang/dsh-open-a2a-net/relay-hop-check
 */
import { originOf } from "./origin-claim.js";
import { readRelayHop, verifyRelayHop } from "./relay-hop.js";
/**
 * Whether this host takes the relayed request.
 * @param input the hop as read, the pairing A's claim verified under, the face, this host's audiences and the time
 * @param d this host's grant book and pairing book
 * @returns the grant and the relay's pairing it was taken under, or why it was refused
 */
export function checkRelayHop(input, d) {
    const { fields } = input;
    const refuse = (reason) => ({ ok: false, reason });
    // L2 A rules 1 and 4: a grant this host's owner confirmed, in force, with this host as the receiver.
    const held = d.grant(fields.grantId);
    if (held.state !== 'active' || held.grant.role !== 'receiver')
        return refuse('grant');
    const grant = held.grant;
    // The relay is the pairing the grant names, still standing, and reviewed as the pinned-key path requires
    // (L7 A; the same condition as src/paired-trust.ts `unreviewed`).
    if (grant.relayPairId === undefined || fields.relayKeyId !== grant.relayPairId)
        return refuse('relay-pairing');
    const relay = d.peer(grant.relayPairId);
    if (relay === undefined || relay.revokedAt !== null || relay.review === undefined || relay.verifiedCallerUrls === undefined)
        return refuse('relay-pairing');
    const verdict = verifyRelayHop(fields, input.signature, relay.publicKey, input.now);
    if (verdict !== 'ok')
        return refuse(verdict);
    // L2 A: only the generation confirmed here; any other is a replay or a change this host's owner has not confirmed.
    if (fields.generation !== String(grant.generation))
        return refuse('generation');
    // L2 A rule 4: the proof's time falls within the grant's period.
    const ts = Number(fields.ts);
    if (!(Date.parse(grant.notBefore) <= ts && ts <= Date.parse(grant.expiresAt)))
        return refuse('period');
    if (!input.audiences.some(audience => originOf(audience) === fields.audience))
        return refuse('audience');
    if (grant.sourcePairId !== input.sourcePairId)
        return refuse('source');
    if (!grant.scope.includes(input.scope))
        return refuse('scope');
    return { ok: true, grantId: grant.id, relayPairId: grant.relayPairId };
}
/**
 * The claim on a request that came through a relay, or `undefined` when it carries no relay header (the host then goes on
 * as before). A relayed request is decided here alone: only on a face that takes relayed requests (`direct` on
 * `/a2a/direct`, `check` on `/a2a/link-check`), only on the pinned path (docs/design/1477-pairing-relay-protocol.md §4
 * item 1: never the online one, never a CLI identity), and only under a grant `checkRelayHop` finds open to that face.
 * @param request the request as it arrived
 * @param face the grant face the request's face takes relayed requests under; `undefined` when it takes none
 * @param pinned A's claim on the pinned path; `undefined` when that path did not decide it
 * @param d this host's books, audiences and time
 * @returns the verdict, with why when it is a refusal; a taken one carries the grant and the relay's pairing
 */
export function relayedClaim(request, face, pinned, d) {
    const hop = readRelayHop(request);
    if (!hop.ok && hop.reason === 'none')
        return undefined;
    const refused = (why) => ({ verdict: { ok: false, reason: 'relay-hop' }, why });
    if (face === undefined)
        return refused('not-open');
    if (!hop.ok)
        return refused('input');
    if (pinned === undefined)
        return refused('unpinned');
    // A's own claim failed on the pinned path: that answer is A's, as on a direct request.
    if (!pinned.ok)
        return { verdict: pinned };
    if (pinned.verifiedVia !== 'paired-pin' || pinned.pairId === undefined || pinned.cli === true)
        return refused('unpinned');
    const check = checkRelayHop({ fields: hop.fields, signature: hop.signature, sourcePairId: pinned.pairId, scope: face, audiences: d.audiences, now: d.now }, d);
    if (!check.ok)
        return refused(check.reason);
    return { verdict: { ...pinned, relay: { grantId: check.grantId, relayPairId: check.relayPairId } } };
}
