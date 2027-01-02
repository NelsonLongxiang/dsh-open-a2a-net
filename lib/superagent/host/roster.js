/**
 * superagent-market-progress-roster P3: the team's roster report. Every canvas remote member of the team's canvas whose
 * verified card declares `teamRoster` gets a full snapshot of the team's seats (router, members, observers): who they
 * are, whether they are on line, and their load. Every 5 minutes, and 30 seconds after a change. A fire-and-forget
 * direct message from the host's process face (`[A2A roster]`, task id `roster-<host fp8>-<epoch ms>`): no debt, no queue
 * slot, no receipt owed. It is information for people, never authority.
 */
import { unattended } from "../../unattended.js";
/** How often a snapshot goes out anyway, how long a change settles before it goes, and how often the team is looked at. */
export const ROSTER_EVERY_MS = 5 * 60_000;
export const ROSTER_SETTLE_MS = 30_000;
export const ROSTER_TICK_MS = 10_000;
/** At most this many seats in one report. */
const ROSTER_SEATS_CAP = 64;
/** The team's seats as the report lists them. */
export function rosterSeats(d) {
    const team = d.team();
    if (team === undefined)
        return [];
    const seats = [];
    const seen = new Set();
    const add = (id, role) => {
        if (id === undefined || id === '' || seen.has(id))
            return;
        seen.add(id);
        const seat = d.handleOf(id);
        const canvasAddress = `${seat.split('/')[0] ?? ''}/canvas/${team.canvas}`;
        const name = d.nameOf(id);
        const load = role === 'member' ? d.loadOf(id) : { active: 0, queued: 0 };
        const seatId = d.seatIdOf?.(id);
        seats.push({
            seat, ...(seatId !== undefined ? { seatId } : {}), ...(name !== undefined && name !== '' ? { name: name.slice(0, 200) } : {}),
            team: canvasAddress, ...(team.teamLabel !== undefined ? { teamLabel: team.teamLabel } : {}), role, online: d.online(id),
            active: load.active, queued: load.queued, ...(load.blocked !== undefined ? { blocked: load.blocked } : {}),
            ...(load.waiting !== undefined ? { waiting: load.waiting } : {}), ...(load.since !== undefined ? { lastActiveAt: load.since } : {}),
        });
    };
    add(team.router, 'router');
    for (const id of team.members)
        add(id, 'member');
    for (const id of team.observers)
        add(id, 'observer');
    return seats.slice(0, ROSTER_SEATS_CAP);
}
/** The report's text: the `[A2A roster]` line, then one JSON line. */
export function rosterText(host, at, seats) {
    return `[A2A roster] ${host.slice(0, 8)} ${at}\n${JSON.stringify({ host, at, seats })}`;
}
export class RosterReports {
    d;
    stop;
    lastKey;
    lastSentAt = 0;
    changedAt;
    sending = false;
    constructor(d) {
        this.d = d;
    }
    start(interval) { this.stop ??= interval(() => { unattended(this.d.logger, 'superagent: the team report', () => this.tick()); }, ROSTER_TICK_MS); }
    close() { this.stop?.(); this.stop = undefined; }
    /** One look at the team: a snapshot goes out when it is due (5 minutes on, or a change settled for 30 seconds). */
    async tick() {
        if (this.sending)
            return;
        try {
            this.d.warm?.();
        }
        catch (error) {
            this.d.logger.warn('superagent: peer cards not refreshed: %s', String(error));
        }
        const team = this.d.team();
        const host = this.d.hostFingerprint();
        if (team === undefined || host === undefined)
            return;
        const targets = this.d.remotes(team.canvas).filter(ref => this.d.declares(ref, 'teamRoster'));
        if (targets.length === 0)
            return;
        const now = this.d.nowMs();
        const seats = rosterSeats(this.d);
        // The view a change is judged on: everything but when a hold began.
        const key = JSON.stringify(seats.map(({ lastActiveAt: _at, ...rest }) => rest));
        if (key !== this.lastKey)
            this.changedAt ??= now;
        const settled = this.changedAt !== undefined && now - this.changedAt >= ROSTER_SETTLE_MS;
        if (!settled && now - this.lastSentAt < ROSTER_EVERY_MS)
            return;
        this.sending = true;
        try {
            const at = new Date(now).toISOString();
            const text = rosterText(host, at, seats);
            const taskId = `roster-${host.slice(0, 8)}-${String(now)}`;
            let delivered = 0;
            for (const ref of targets) {
                try {
                    await this.d.send(ref, text, taskId);
                    delivered++;
                }
                catch (error) {
                    this.d.logger.warn('superagent: roster report to %s failed: %s', ref, String(error));
                }
            }
            // None got through: the next tick tries again.
            if (delivered === 0)
                return;
            this.lastKey = key;
            this.lastSentAt = now;
            this.changedAt = undefined;
        }
        finally {
            this.sending = false;
        }
    }
}
