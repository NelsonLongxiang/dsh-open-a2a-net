import { SuperagentHost, type SuperagentHostDeps } from './index.ts';
import type { MemberSessionResetWorkload } from './member-session-reset.ts';
export { ensureMarketYglRoute, ensureTeamYglHome, ensureTeamYglProject, exportYglBin, refreshYglCapabilities, startWhenYglKnown, yglCapabilities, yglSettled } from './ygl-home.ts';
/** One team, as the picker and the team page list it. */
export interface TeamRow {
    readonly id: string;
    readonly primary: boolean;
    readonly canvas?: string;
    readonly router?: string;
    readonly open: boolean;
}
export declare class SuperagentTeams {
    private readonly deps;
    readonly primary: SuperagentHost;
    private readonly extras;
    private started;
    private readonly teamsDir;
    constructor(deps: Omit<SuperagentHostDeps, 'stateDir' | 'canvasTaken'>);
    private build;
    all(): SuperagentHost[];
    /** A team by id; no id is the primary team, which is what callers from before several teams mean. */
    get(id?: string): SuperagentHost | undefined;
    /** The team a session has a role in. */
    ofSession(sessionId: string): SuperagentHost | undefined;
    /** A team's id ('' for the primary team), or undefined when it is not one of these. */
    idOf(team: SuperagentHost): string | undefined;
    /** The team bound to a canvas. */
    ofCanvas(canvas: string): SuperagentHost | undefined;
    rows(): TeamRow[];
    /** Every team's health problems, each with the team it belongs to (reliability R6). */
    health(): Array<Record<string, unknown>>;
    /** #990 Slice 1: read-only local `member` workload summaries across all teams for session reset candidate evaluation. */
    localMemberResetWorkloads(): MemberSessionResetWorkload[];
    observerDecisionBoard(): Array<Record<string, unknown>>;
    /** Every team's waiting decisions, each with the team it belongs to. */
    decisionCards(): Array<Record<string, unknown>>;
    /** Why a session may not join a canvas, asked of every team. */
    canvasMemberRefusal(canvas: string, member: string, presetOf: (id: string) => string | undefined): string | undefined;
    /**
     * Add a team: bind a canvas and its router, as the team page does for the primary team. An unbound team is used first.
     * @param settings - the binding, `{ canvas, router }`.
     * @param sessionValid - whether a session may hold a role.
     * @param presetOf - a session's preset.
     * @returns the new team's id, or why it was refused.
     */
    add(settings: {
        canvas: unknown;
        router: unknown;
    }, sessionValid: (id: string) => boolean, presetOf: (id: string) => string | undefined): {
        ok: true;
        id: string;
    } | {
        ok: false;
        error: string;
    };
    start(): void;
    /** What waited on the ygl-trees version read (candidates, launches) goes out now (#739 R1 barrier). */
    resumeHeld(): void;
    stop(): Promise<void>;
}
