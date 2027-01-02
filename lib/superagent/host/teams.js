/**
 * superagent: several teams on one DSH instance (docs/design/superagent-multi-team.md, M1–M6).
 *
 * A {@link SuperagentHost} stays one team. This registry holds one per team: the primary team keeps `<a2a home>/superagent/`,
 * and a further team lives in `<a2a home>/superagent/teams/<id>/`, so an existing install changes nothing. A session has one
 * role across all of them, which is what lets a tool or a turn event find its team from the session.
 * @module @nelsonlongxiang/dsh-open-a2a-net/superagent/host/teams
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SuperagentHost } from "./index.js";
export { ensureMarketYglRoute, ensureTeamYglHome, ensureTeamYglProject, exportYglBin, refreshYglCapabilities, startWhenYglKnown, yglCapabilities, yglSettled } from "./ygl-home.js";
const TEAM_ID = /^[0-9a-f]{8}$/;
export class SuperagentTeams {
    deps;
    primary;
    extras = new Map();
    started = false;
    teamsDir;
    constructor(deps) {
        this.deps = deps;
        this.teamsDir = join(deps.home, 'superagent', 'teams');
        this.primary = this.build(undefined);
        if (existsSync(this.teamsDir))
            for (const id of readdirSync(this.teamsDir))
                if (TEAM_ID.test(id))
                    this.extras.set(id, this.build(id));
    }
    build(id) {
        return new SuperagentHost({
            ...this.deps,
            ...(id !== undefined ? { stateDir: join(this.teamsDir, id), decisionTeamId: id } : {}),
            canvasTaken: (canvas, self) => this.all().some(team => team !== self && team.settings.canvas === canvas),
        });
    }
    all() { return [this.primary, ...this.extras.values()]; }
    /** A team by id; no id is the primary team, which is what callers from before several teams mean. */
    get(id) { return id === undefined || id === '' ? this.primary : this.extras.get(id); }
    /** The team a session has a role in. */
    ofSession(sessionId) { return this.all().find(team => team.roleOf(sessionId) !== undefined); }
    /** A team's id ('' for the primary team), or undefined when it is not one of these. */
    idOf(team) { return team === this.primary ? '' : [...this.extras].find(([, t]) => t === team)?.[0]; }
    /** The team bound to a canvas. */
    ofCanvas(canvas) { return this.all().find(team => team.settings.canvas === canvas); }
    rows() {
        const row = (id, team) => {
            const { canvas, router, sources } = team.settings;
            return { id, primary: team === this.primary, ...(canvas !== undefined ? { canvas } : {}), ...(router !== undefined ? { router } : {}), open: canvas !== undefined && router !== undefined && sources.workbench };
        };
        return [row('', this.primary), ...[...this.extras].map(([id, team]) => row(id, team))];
    }
    /** Every team's health problems, each with the team it belongs to (reliability R6). */
    health() {
        return [['', this.primary], ...this.extras].flatMap(([id, team]) => team.health().map(problem => ({ ...problem, teamId: id, team: team.settings.canvas ?? '' })));
    }
    /** #990 Slice 1: read-only local `member` workload summaries across all teams for session reset candidate evaluation. */
    localMemberResetWorkloads() {
        return [['', this.primary], ...this.extras].flatMap(([id, team]) => team.localMemberResetWorkloads(id));
    }
    observerDecisionBoard() {
        return [['', this.primary], ...this.extras].flatMap(([id, team]) => team.observerDecisionBoard().map(row => ({ ...row, teamId: id, team: team.settings.canvas ?? '' })));
    }
    /** Every team's waiting decisions, each with the team it belongs to. */
    decisionCards() {
        return [['', this.primary], ...this.extras].flatMap(([id, team]) => team.decisionCards().map(card => {
            const questionVersion = team.questionVersionOfCard(card);
            return { ...card, teamId: id, team: team.settings.canvas ?? '', ...(questionVersion !== undefined ? { questionVersion } : {}) };
        }));
    }
    /** Why a session may not join a canvas, asked of every team. */
    canvasMemberRefusal(canvas, member, presetOf) {
        for (const team of this.all()) {
            const refused = team.canvasMemberRefusal(canvas, member, presetOf);
            if (refused !== undefined)
                return refused;
        }
        return undefined;
    }
    /**
     * Add a team: bind a canvas and its router, as the team page does for the primary team. An unbound team is used first.
     * @param settings - the binding, `{ canvas, router }`.
     * @param sessionValid - whether a session may hold a role.
     * @param presetOf - a session's preset.
     * @returns the new team's id, or why it was refused.
     */
    add(settings, sessionValid, presetOf) {
        if (typeof settings.canvas !== 'string' || settings.canvas === '' || typeof settings.router !== 'string' || settings.router === '')
            return { ok: false, error: 'a team needs a canvas and a router' };
        const unbound = [...this.extras].find(([, team]) => team.settings.canvas === undefined);
        const id = unbound?.[0] ?? randomBytes(4).toString('hex');
        const team = unbound?.[1] ?? this.build(id);
        const saved = team.saveSettings({ canvas: settings.canvas, router: settings.router }, sessionValid, presetOf);
        if (!saved.ok)
            return saved;
        if (unbound === undefined) {
            this.extras.set(id, team);
            if (this.started)
                team.start();
            // saveSettings told the tool lists before the team was in the registry, so they still saw its sessions as outside any
            // team: the router was refused its work tools but never shown superagent_* (remote report 2026-11-10). Tell them again.
            try {
                this.deps.onRolesChanged?.();
            }
            catch (error) {
                this.deps.logger.warn('superagent: role change not applied: %s', String(error));
            }
        }
        return { ok: true, id };
    }
    start() { this.started = true; for (const team of this.all())
        team.start(); }
    /** What waited on the ygl-trees version read (candidates, launches) goes out now (#739 R1 barrier). */
    resumeHeld() { if (this.started)
        for (const team of this.all())
            team.resumeHeld(); }
    async stop() { this.started = false; await Promise.all(this.all().map(team => team.stop())); }
}
