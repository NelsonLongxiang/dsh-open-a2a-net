/**
 * #64: who still sends this host an old OriginClaim form. The three host-wide counters and the daily measure
 * (window-measure.ts) say how much is left; closing the window also needs to know which source it comes from, and which
 * hosts cannot show up in any count at all. Measurement only: nothing here admits or refuses a request.
 *
 * In memory, from the moment this process started (`since`); a restart starts again.
 *
 * - A verified envelope counts as `bound` or `unbound` (the v1 form), under the verified origin, or the handle of a CLI
 *   identity.
 * - A request accepted with no envelope (the legacy window) counts as `noEnvelope` under the name it claims, marked
 *   unverified.
 * - A team name outside `^[a-z0-9-]+$` cannot carry a verifiable envelope (#1158), so such a host never reaches `bound` or
 *   `unbound`, and its zero says nothing. Those hosts are listed apart, as `uncountable`: this host's own team, peers by
 *   their cards, and unverified senders by the name they claim.
 * @module origin-claim-meter
 */
/** Sources kept per list; a request from one more is counted in `dropped`, never silently lost. */
export const METER_SOURCES = 64;
const NAME_SHAPE = /^[a-z0-9-]+$/i;
const clip = (text) => text.slice(0, 200);
// Use the same UTF-16 code-unit order on every host.
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export class OriginClaimMeter {
    now;
    rows = new Map();
    seen = new WeakSet();
    since;
    dropped = 0;
    constructor(now = Date.now) {
        this.now = now;
        this.since = new Date(now()).toISOString();
    }
    /**
     * Count one inbound request once: a face may verify the same request again (the link-key check, then admission).
     * @param request - the request object, used only to count it once.
     */
    note(request, form, from) {
        if (this.seen.has(request))
            return;
        this.seen.add(request);
        const source = clip(from.source), team = clip(from.team);
        const key = JSON.stringify([from.verified, source, team]);
        let row = this.rows.get(key);
        if (row === undefined) {
            // Unverified names are the sender's to choose: they get their own room and cannot push a verified source out.
            let held = 0;
            for (const other of this.rows.values())
                if (other.verified === from.verified)
                    held += 1;
            if (held >= METER_SOURCES) {
                this.dropped += 1;
                return;
            }
            row = { source, team, verified: from.verified, ...(from.cli === true ? { cli: true } : {}), bound: 0, unbound: 0, noEnvelope: 0, lastAt: '' };
            this.rows.set(key, row);
        }
        row[form] += 1;
        const iso = new Date(this.now()).toISOString();
        row.lastAt = iso;
        if (form === 'unbound')
            row.lastUnboundAt = iso;
        else if (form === 'noEnvelope')
            row.lastNoEnvelopeAt = iso;
    }
    /**
     * @param ownTeam - this host's configured team.
     * @param peers - peers this host holds a card of.
     */
    reading(ownTeam, peers) {
        const all = [...this.rows.values()].sort((a, b) => compare(a.source, b.source) || compare(a.team, b.team));
        const uncountable = [];
        if (!NAME_SHAPE.test(ownTeam))
            uncountable.push({ source: 'this host', team: clip(ownTeam) });
        for (const peer of peers)
            if (!NAME_SHAPE.test(peer.team))
                uncountable.push({ source: clip(peer.url), team: clip(peer.team) });
        for (const row of all)
            if (!NAME_SHAPE.test(row.team))
                uncountable.push({ source: row.source, team: row.team, noEnvelope: row.noEnvelope });
        return { since: this.since, sources: all.filter(row => NAME_SHAPE.test(row.team)).map(row => ({ ...row })), uncountable, dropped: this.dropped };
    }
}
