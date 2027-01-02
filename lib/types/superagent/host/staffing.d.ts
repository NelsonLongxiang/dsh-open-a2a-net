import { type BlueprintHistoryAttribution } from './blueprint-audit.ts';
/**
 * #808 P4 (owner 2026-11-23: "all the parameters" means the A2A ones): the team's A2A settings a blueprint may set with
 * team.settings.set: the A2A Source, progress receipts over A2A, the decision-card push, the reviewer's A2A address. The
 * team's other settings (intake, models, prompts, limits, pause, tools, MCP, prepare, repos) stay in the workbench GUI;
 * credentials and admission never come here.
 */
export declare const TEAM_SETTING_KEYS: readonly ["sources", "progressOff", "decisionPush", "reviewer"];
export declare const STAFFING_OPS: readonly ["team.create", "team.retire", "member.add", "member.retire", "member.retemplate", "team.rules.set", "team.github.set", "canvas.create", "canvas.member.add", "canvas.member.remove", "canvas.requester.add", "canvas.requester.remove", "network.set", "network.peer.add", "network.peer.remove", "network.originClaimByPeer.set", "network.audience.add", "network.audience.remove", "team.approvers.set", "session.join", "session.seatName.set", "session.title.set", "team.settings.set"];
export type StaffingOp = typeof STAFFING_OPS[number];
export type StaffingSource = 'owner-local' | `market:${string}`;
export type PolicyMode = 'auto' | 'confirm' | 'off';
/** #626 W2 defaults for the market; `owner-local` (a blueprint, agreed as a whole) is `confirm`, retiring is `off`. */
export declare const DEFAULT_POLICY: Readonly<Record<'owner-local' | 'market', Readonly<Record<StaffingOp, PolicyMode>>>>;
export interface StaffingOpInput {
    readonly op: StaffingOp;
    readonly params: Readonly<Record<string, unknown>>;
}
export interface StaffingChange {
    readonly id: string;
    readonly source: StaffingSource;
    /** Recorded, never trusted (#626 W1): who asked. */
    readonly by: {
        readonly session?: string;
        readonly person?: string;
        readonly name?: string;
        readonly role?: string;
    };
    readonly summary?: string;
    /** #838 E: the host this blueprint was written for (`<team>@<fp8>`); a host that is not it refuses the change (`wrong-host`). */
    readonly targetHost?: string;
    readonly ops: readonly StaffingOpInput[];
}
export type StepState = 'pending' | 'done' | 'failed' | 'undone' | 'undo-failed' | 'skipped';
export type ChangeState = 'awaiting' | 'running' | 'done' | 'refused' | 'failed' | 'partial' | 'withdrawn';
export interface StaffingEntry {
    readonly id: string;
    readonly source: StaffingSource;
    readonly by: StaffingChange['by'];
    readonly summary?: string;
    readonly targetHost?: string;
    readonly ops: readonly StaffingOpInput[];
    readonly hash: string;
    readonly at: string;
    state: ChangeState;
    /** The owner's agreement (owner-local): when and how it was given. */
    agreed?: {
        readonly at: string;
        readonly via: string;
    };
    /** One confirmation card per existing team the change touches: its card id and state; `via` when another approval stood in for it. */
    cards: Record<string, {
        card?: string;
        state: 'open' | 'confirmed' | 'refused';
        via?: string;
    }>;
    steps: Array<{
        op: StaffingOp;
        state: StepState;
        error?: string;
        result?: Record<string, string>;
    }>;
    /** BS2: each existing team's rule set this change touches, at its revision when it was recorded (`<team>|<scope>`). */
    bases?: Record<string, number>;
    /** #856: exact approved superagent team owning each existing requester target canvas at submission time (`<canvas> -> <teamRef>`). */
    requesterTargets?: Record<string, string>;
    reason?: string;
    finished?: string;
}
/** A team the executor works on: the parts of a superagent team host it needs. */
export interface StaffingTeam {
    readonly settings: {
        readonly canvas?: string;
        readonly router?: string;
        readonly members: readonly string[];
        readonly approvers?: readonly string[];
        readonly rules: ReadonlyArray<{
            name: string;
            text: string;
            enabled: boolean;
        }>;
        readonly dispatch: string;
        readonly profiles: Readonly<Record<string, unknown>>;
        readonly sources?: {
            readonly github?: boolean;
        };
        readonly allowed?: {
            readonly github?: readonly string[];
        };
        readonly github?: {
            readonly repos: readonly string[];
            readonly intake: 'mention' | 'all';
        };
    };
    saveSettings(raw: unknown, by: string): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /** The session a seat stands for now, or undefined. */
    memberOfSeat(seatId: string): string | undefined;
    /** An open ticket a member owns now — running, parked, or named for it — or undefined (a member with one is not retired). */
    ticketOf?(session: string): string | undefined;
    /** A confirmation card on this team for one change; its id. */
    proposeStaffingCard(changeId: string, question: string, reason: string, level: 'P0' | 'P1'): string | undefined;
    /** Take an undecided confirmation card off the owner's desk. */
    withdrawStaffingCard?(cardId: string): void;
    /** BS2: a rule set's revision (`team`, `dispatch`, `member:<session>`), and one line in its history. */
    ruleRevision?(scope: string): number;
    recordRuleChange?(scope: string, change: {
        by: string;
        reason: string;
    }): void;
}
export interface StaffingDeps {
    readonly path: string;
    /**
     * #903 P1: called once a blueprint has been withdrawn and that is saved, by whichever way it was withdrawn (its own
     * session, the owner's route, or an automatic withdrawal). The one place the card of a withdrawn blueprint is
     * taken off the owner's desk and voided in the ledger, so no entry point can leave an orphan card behind.
     */
    readonly onWithdrawn?: (id: string, reason?: string) => void;
    /** #903 (3): a change reached refused, done, failed or partial, so a card still asking about it is stale. Called after that is saved. */
    readonly onEnded?: (id: string, state: ChangeState) => void;
    /** #903 B7: optional delegate request thread + pass-review attribution for ruleset history lines. */
    readonly blueprintAttribution?: (entry: StaffingEntry) => BlueprintHistoryAttribution | undefined;
    readonly now: () => string;
    readonly logger: {
        info(format: string, ...args: unknown[]): void;
        warn(format: string, ...args: unknown[]): void;
    };
    readonly team: (teamId: string) => StaffingTeam | undefined;
    readonly teamOfCanvas: (canvas: string) => string | undefined;
    /** The canvas route's create (its reserved-name check), and its remove. */
    readonly canvasCreate: (name: string) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    readonly canvasExists: (name: string) => boolean;
    readonly canvasRemove: (name: string) => boolean;
    /** The canvas route's add-member for a local session: joined, the member checks, the superagent team refusal. */
    readonly canvasAddLocal: (name: string, session: string) => Promise<{
        ok: true;
    } | {
        ok: false;
        error: string;
    }>;
    readonly canvasRemoveLocal: (name: string, session: string) => boolean;
    /** The teams route's add: binds a canvas with its router as a team (preset and one-role checks); the team id. */
    readonly teamAdd: (canvas: string, router: string) => {
        ok: true;
        id: string;
    } | {
        ok: false;
        error: string;
    };
    /** Unbind a team the change created (its canvas and router cleared). */
    readonly teamUnbind: (teamId: string) => boolean;
    /**
     * #808: a plain canvas's member write — the canvas route's own add-member checks (src/canvas-member-write.ts): a joined local
     * session, a zone-qualified remote session with its owner proof, or a CLI handle with its home pinned. Absent: canvas ops fail.
     */
    readonly canvasAddMember?: (name: string, member: string, home?: string) => Promise<{
        ok: true;
        member: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** The canvas route's remove-member: a local session through its revoke, a remote ref unless suspended. */
    readonly canvasRemoveMember?: (name: string, member: string) => boolean;
    /** The members a canvas has now. */
    readonly canvasMembers?: (name: string) => readonly string[];
    /**
     * #856: register or remove a remote CLI identity as an external requester on a superagent team's canvas (same home-pinning
     * and store gate as admitting a remote root; never a member, never touches bots or team rules). Optional `verifyTarget`
     * re-checks exact approved team ownership synchronously at the commit point after any async home-pinning. Absent: requester ops fail.
     */
    readonly canvasAddRequester?: (name: string, handle: string, home?: string, verifyTarget?: () => {
        ok: true;
    } | {
        ok: false;
        error: string;
    }) => Promise<{
        ok: true;
        home: string;
    } | {
        ok: false;
        error: string;
    }>;
    /** #838 E: this host's id as a blueprint's `targetHost` names it (`<team>@<fp8>`). Absent: a blueprint with a `targetHost` is refused. */
    readonly hostId?: () => string;
    readonly canvasRemoveRequester?: (name: string, handle: string, verifyTarget?: () => {
        ok: true;
    } | {
        ok: false;
        error: string;
    }) => boolean;
    readonly canvasRequesters?: (name: string) => readonly string[];
    /**
     * #808 P2: this host's a2a network settings as they will be after a restart (the running config, overlaid with what was
     * written to the home layer since boot). Absent: network ops fail.
     */
    readonly networkRead?: () => NetworkSettings;
    /** #808 P2: merge these keys into the home layer's a2a config (src/owner-settings.ts writeHomeA2a). Takes effect on restart. */
    readonly networkWrite?: (changes: Partial<NetworkSettings>) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /** #808 P3: a live local session joins the network (the join route's own steps); leave undoes it. */
    readonly sessionJoin?: (session: string) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    readonly sessionLeave?: (session: string) => boolean;
    readonly sessionJoined?: (session: string) => boolean;
    /** #808 P3: the owner's seat names (display labels only), and a whole-map write through the owner-settings writer. */
    readonly seatNamesRead?: () => Readonly<Record<string, string>>;
    readonly seatNamesWrite?: (names: Record<string, string>) => {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    /** The session list's title (the host's session-title service): read a live local session's title, rename it (an explicit title, which the host pins), or put the automatic title back. */
    readonly sessionTitleRead?: (session: string) => {
        live: boolean;
        title?: string;
    };
    /** Load a session that sleeps, so that its title can be set; it reads as live meanwhile. */
    readonly sessionTitleAwaken?: ((session: string) => Promise<void>) | undefined;
    readonly sessionTitleRename?: (session: string, title: string) => {
        ok: true;
        title: string;
    } | {
        ok: false;
        error: string;
    };
    /** Back to the automatic title; true only when the host no longer keeps a user title (an empty session cannot unpin). */
    readonly sessionTitleReset?: (session: string) => boolean | Promise<boolean>;
    /** Whether the host's session-title service is mounted now; checked at submit, not left to fail at apply. */
    readonly sessionTitleAvailable?: () => boolean;
    /** A CLI member's pinned home origin (#809 R3: restored when a removal is undone). */
    readonly canvasCliHome?: (member: string) => string | undefined;
    /** The owner's policy overrides, by source kind and op. */
    readonly policy?: () => Partial<Record<'owner-local' | 'market', Partial<Record<StaffingOp, PolicyMode>>>>;
}
type Refusal = {
    ok: false;
    code: 'not-allowed' | 'not-yet' | 'off' | 'conflict' | 'invalid' | 'unknown-team' | 'wrong-host';
    error: string;
};
/** #808 P2: the network keys a blueprint may set. Never credentials (apiKey, linkKeys) or the join allow-list. */
export interface NetworkSettings {
    readonly peers: readonly string[];
    readonly announce: boolean;
    readonly teamScope: boolean;
    readonly originClaimUrl: string;
    readonly originClaimAudiences: readonly string[];
    readonly originClaimByPeer: Readonly<Record<string, string>>;
}
/** An http(s) origin-like URL without credentials. */
/** The most operations one blueprint may carry (the network doctor's suggestion stays within it too). */
export declare const BLUEPRINT_OPS_MAX = 32;
/** A URL a network op accepts: http(s), at most 200 characters, no user name or password. Shared with the network doctor's suggestion (#838). */
export declare function blueprintHttpUrl(value: unknown): value is string;
/** The blueprint ops that write this host's network settings (#808 P2, #838 E). */
export declare const isNetworkOp: (op: StaffingOp) => boolean;
/** #838 H: keys the home-layer writer hot-loads (the next request sees them); `announce` starts a discovery announcer and waits for a restart. */
export declare const RESTART_ONLY_NETWORK_KEYS: readonly string[];
/** When the keys a network op wrote reach the running host: hot-loaded ones at once, `announce` after a restart. */
export declare function networkEffect(keys: readonly string[]): 'at once' | 'after a restart' | 'announce after a restart, the other keys at once';
/** Apply one network op to settings (pure; the same rule in check() and step()). */
export declare function applyNetworkOp(op: StaffingOp, p: Readonly<Record<string, unknown>>, s: NetworkSettings): {
    ok: true;
    next: NetworkSettings;
    keys: Array<keyof NetworkSettings>;
} | {
    ok: false;
    error: string;
};
export declare class StaffingExecutor {
    private readonly d;
    private entries;
    constructor(d: StaffingDeps);
    private save;
    list(): readonly StaffingEntry[];
    get(id: string): StaffingEntry | undefined;
    private mode;
    /** Check a change's shape, policy and boundaries; the teams that exist which it touches. */
    private check;
    /**
     * Record a change. Same id and body: the recorded entry. A change whose ops are all `auto` runs at once; otherwise it waits
     * for the owner's agreement (`owner-local`) and one confirmation card per existing team it touches.
     */
    submit(change: StaffingChange): Promise<{
        ok: true;
        entry: StaffingEntry;
        duplicate?: true;
    } | Refusal>;
    /**
     * The owner agreed to an `owner-local` change (the builder's D10 gate, or the owner's control route). `covers` names teams
     * whose confirmation this same approval gives (#903 (3): the P0 blueprint card, which only the browser owner decides and
     * which lists them); their open cards are taken back. No other caller passes it.
     */
    agree(id: string, via: string, options?: {
        readonly covers?: readonly string[];
    }): Promise<{
        ok: true;
        entry: StaffingEntry;
    } | {
        ok: false;
        code: string;
        error: string;
    }>;
    /** A team's confirmation card was decided. */
    cardDecided(id: string, teamId: string, confirmed: boolean): Promise<void>;
    /** The other teams' cards of a change that is over: nothing is left to confirm. */
    private takeBackCards;
    private ready;
    /** The rule-changes scope a staffing scope stands for on a team (`member:<seatId>` → `member:<session>`). */
    private scopeKey;
    /** Withdraw a change still awaiting, by whoever recorded it (`by.session`). */
    withdraw(id: string, session: string): {
        ok: true;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** Withdraw an awaiting change from the owner/delegate builder control route (#903 S3). */
    withdrawByOwner(id: string, reason?: string): {
        ok: true;
        entry: StaffingEntry;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** Carry the change out in order; on a failure, undo the completed steps in reverse. */
    /** #838 E: a blueprint written for another host never runs here, however it came to be agreed. */
    private wrongHost;
    private run;
    private execute;
    private step;
}
export {};
