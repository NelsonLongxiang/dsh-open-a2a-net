/**
 * Who is in a team, for its owner to read: `GET /__dsh_a2a/user/teams`.
 *
 * Members stand in the order in which they were added, each once. One whose session stands on the owner's list of sessions
 * (`GET /__dsh_a2a/user/sessions`) is told with the id and the machine it has there, so that both are known to be the same.
 * @module @nelsonlongxiang/dsh-open-a2a-net/team-roster
 */
import { splitQualifiedMember } from "./canvas-member.js";
import { CLI_HANDLE_RE } from "./cli-deposit.js";
/** The members of one team. */
export function rosterOf(members, d) {
    const memberOf = (ref) => {
        const session = d.sessionOf(ref);
        if (session !== undefined)
            return { ...d.own(session), session, harness: 'dsh', ...(d.machine !== undefined ? { machine: d.machine } : {}) };
        const handle = splitQualifiedMember(ref)?.handle ?? ref, cli = CLI_HANDLE_RE.test(handle), home = cli ? d.homeOf(handle) : undefined, seat = home === undefined ? d.seat(handle) : undefined;
        if (seat !== undefined) {
            const machine = seat.session === undefined ? undefined : d.runsOn(seat.session);
            return { handle, name: seat.name, ...(seat.session !== undefined && machine !== undefined ? { session: seat.session, machine } : {}), ...(seat.harness !== undefined ? { harness: seat.harness } : {}), joined: true, live: !seat.offline };
        }
        // Somebody else may have the same address: a CLI is the one of its home, or of the only host that tells of one, one that has signed off there left aside; and a session added with the key of its host the one of that host.
        const named = d.neighbours.filter(({ team }) => team === handle), on = named.filter(row => row.offline !== true), homes = [...new Set((on.length > 0 ? on : named).map(row => row.home))], its = home ?? (homes.length === 1 ? homes[0] : undefined);
        const there = named.find(row => cli ? row.home === its : ref === handle || row.ownerRef === ref);
        return { handle, name: there?.name ?? handle, ...(there?.harness !== undefined ? { harness: there.harness } : {}), joined: there !== undefined, live: there !== undefined && there.unreachable !== true && there.offline !== true };
    };
    const all = new Map();
    for (const one of members.map(memberOf))
        if (!all.has(one.handle))
            all.set(one.handle, one);
    return [...all.values()];
}
