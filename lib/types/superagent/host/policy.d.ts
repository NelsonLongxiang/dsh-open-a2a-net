import type { Policy, PolicyEffect, SourceScope, Ticket } from '../upstream/dsh-superagent/src/core/index.ts';
import { type TeamMcpServer } from './team-mcp.ts';
import { type ObserverDecisionRule } from './observer-decisions.ts';
import { type AssistantScopeRule } from './assistant-scope.ts';
import { type AssistantEventsRule, type TeamGoalRule } from './assistant-events.ts';
/** The Sources this host runs. */
export declare const SOURCES: readonly ["workbench", "a2a", "github"];
export type SourceName = typeof SOURCES[number];
export type AcceptMode = 'off' | 'observe' | 'auto';
/** Which repositories' issues reach the team, and which issues count (design github-issues G1, G2). */
export interface GithubIntake {
    readonly repos: readonly string[];
    readonly intake: 'mention' | 'all';
}
export declare const GITHUB_REPOS_MAX = 10;
/** A remote member: `ref` is `<zone>/<id8>@<fp8>`, `key` the member host's full public key, `url` its base URL. */
/** A member that is not a local session: a session on a served member host, or (pi platform) a Pi seat's CLI handle. */
export interface RemoteMember {
    readonly ref: string;
    readonly key: string;
    readonly url: string; /** docs/design/superagent-pi-platform.md: a Pi seat, reached through its CLI mailbox here. */
    readonly platform?: 'pi';
}
/** A kind of proactive work the team may take on without being asked (upstream: Policy rules). */
export interface ProactiveRule {
    readonly name: string;
    readonly text: string;
    readonly enabled: boolean;
}
/** The owner's team settings (owner control route only). */
export interface TeamSettings {
    /**
     * Design v5: the canvas team (a canvas this host owns) that IS the team. The owner composes it in the planning view;
     * the router is one of its local sessions and every other member slot is the member pool. Absent until the owner binds one.
     */
    readonly canvas?: string;
    /** The router (upstream's main Session): a local session of the bound canvas; absent until the owner names one. */
    readonly router?: string;
    /**
     * The executor's fixed member pool: the bound canvas's local sessions other than the router, one worker slot each (no
     * session is ever opened for a ticket). Derived from the canvas on every read; never written by the owner or stored.
     */
    readonly members: readonly string[];
    /**
     * The bound canvas's members on other hosts: the owner-qualified session ref, the key the canvas pinned for it (from a
     * linked peer's signed card), and that host's base URL as this host knows it (empty while unknown). A report or turn end
     * is accepted only when signed by that key. Derived from the canvas on every read; never stored.
     */
    readonly remoteMembers: readonly RemoteMember[];
    /**
     * This host serving another team host: that host's base URL and pinned key, and the local sessions that work for it.
     * Only that key may assign them work. Written only by the `serve` control action.
     */
    readonly serves?: {
        readonly url: string;
        readonly key: string;
        readonly members: readonly string[]; /** Design v5: the team's canvas id, `<zone>/canvas/<name>@<fp8>`. */
        readonly team?: string;
    };
    /**
     * The repository each member works in (`owner/name`), by member (a local session id or a remote member's ref). A ticket
     * the router accepts for a repository goes only to that repository's members; a ticket without one, to any member.
     */
    readonly repos: Readonly<Record<string, string>>;
    /** Who may originate work, per Source, in that Source's own identities (upstream: identities are never mapped across Sources). */
    readonly allowed: {
        readonly workbench: readonly string[];
        readonly a2a: readonly string[]; /** GitHub logins whose comments on a followed pull request are a person's. */
        readonly github: readonly string[];
    };
    /** Agents whose messages may become inferred candidates, per Source (only the A2A Source has bots). */
    readonly bots: {
        readonly a2a: readonly string[];
    };
    /** Whether inferred candidates are assessed and accepted (upstream accept mode). */
    readonly acceptMode: AcceptMode;
    /** Proactive rules: an inferred candidate is accepted only on enabled rules its assessment matched. */
    readonly rules: readonly ProactiveRule[];
    /**
     * The members who may also open tickets (design D15): the pool's local sessions created under the observer preset. Each is
     * an ordinary member in every other way. What it files is an agent's request, never a person's. Derived on every read; never stored.
     */
    readonly observers: readonly string[];
    /** Each member's role and the rules of what it takes, by member (design D1). */
    readonly profiles: Readonly<Record<string, MemberProfile>>;
    /** The command that prepares a ticket's directory before its member starts (design reliability R1–R4). */
    readonly prepare?: {
        readonly command: string;
        readonly timeoutMs: number;
    };
    /** Which model each role's sessions run (owner 2026-11-10, 对照上游): the router's own, and the members' (an observer follows the member's). Unset leaves a session's own choice alone. */
    readonly models?: {
        readonly router?: ModelPick;
        readonly member?: ModelPick;
    };
    /** The owner's own supplement to the presets (owner 2026-11-10, 对照上游): how the team talks, and what delivery looks like. The presets stand; on a clash these lose. */
    readonly prompts?: {
        readonly communication?: string;
        readonly delivery?: string;
    };
    /** How many tickets may run at once; 0 is no cap beyond one per member (design reliability R5). */
    readonly maxConcurrent: number;
    /** How the router chooses among members (design D3): free text the owner agreed. */
    readonly dispatch: string;
    /** Sources that listen. The workbench is on by default; the A2A Source is wired in a later PR. */
    readonly sources: {
        readonly workbench: boolean;
        readonly a2a: boolean;
        readonly github?: boolean;
    };
    /** GitHub issues as a source of requests (design github-issues G1, G2). */
    readonly github?: GithubIntake;
    /** Tools the owner granted beyond a role's list, for this team (design tool-requests T1); an observer follows `member`. */
    readonly extraTools?: {
        readonly router?: readonly string[];
        readonly member?: readonly string[];
    };
    /** Members or observers of this team who may decide outbound cards (design outbound-requests O3); owner-only. */
    readonly approvers?: readonly string[];
    /** Tools the owner keeps from this team's members and observers, on top of the boundary (design tool-requests T6); owner-only. */
    readonly blockedTools?: readonly string[];
    /**
     * Minutes after which an undecided credential-access audit card is closed as 「知道了」 by the host (owner 2026-11-23);
     * absent: CREDENTIAL_ACK_MINUTES_DEFAULT; 0 turns it off. Only that card kind, only that option.
     */
    readonly credentialAckMinutes?: number;
    /**
     * #888 D5: the host takes the recommendation of an eligible undecided card after a wait (owner 2026-11-24: off by default;
     * when turned on, P3 only, 30 minutes, no sources). `armedAt` is the host's own stamp, never taken from a request.
     */
    readonly autoApprove?: AutoApprove;
    readonly observerDecides?: ObserverDecisionRule;
    /** #931 R2b: what the owner lets the observer do through `a2a_user`; off unless set, and the stamp is the host's own. */
    readonly assistantScope?: AssistantScopeRule;
    /** #931 R3a: whether the host tells the observer when the team stalls, piles up or waits on a card; off unless the owner turns it on. */
    readonly assistantEvents?: AssistantEventsRule;
    /** #931 R3c: team goal statement and cadence for `FOCUS`; absent unless the owner sets one, `updatedAt` is stamped by the host. */
    readonly goal?: TeamGoalRule;
    /** How long the router may take over a candidate before its Eval expires (upstream: re-queued twice, then unavailable). */
    readonly evalTimeoutMs: number;
    /** Pause processing (upstream docs/003): Sources still record Triggers; Evals, dispatch and replies wait. */
    readonly paused: boolean;
    /** superagent-market-progress-roster P1: true turns progress receipts off for the whole team; absent, they are on. */
    readonly progressOff?: true;
    /** Observer phase 2 (T5-A): the observer may cast a card into a team session; off unless the owner turns it on. */
    readonly observerCast?: true;
    /** #902 S2: the observer may write its own cards (session templates) for named members; off unless the owner turns it on. */
    readonly observerCardDraft?: true;
    /** #902 S4: sessions of this team the observer may not cast into; owner-only. */
    readonly castOff?: readonly string[];
    /** #902 S4: the observer may also trigger the router (off: the router takes only insert and queue); owner-only. */
    readonly observerTriggerRouter?: true;
    /** T5-B: the idle sweep (overdue waits, orphan stops, no self-check record) adds health problems; off unless the owner turns it on. */
    readonly idleSweep?: true;
    /** T8: true pushes the router's and observer's decision cards to the market (a rule change: the owner turns it on). Absent: off. */
    readonly decisionPush?: true;
    /** Who reviews the team's pull requests: one A2A address the owner set and linked (design D5). Absent: nobody is asked. */
    readonly reviewer?: string;
    /** The team's MCP servers (design superagent-team-mcp M1). Their tokens are never settings: the host holds them in memory. */
    readonly mcp?: readonly TeamMcpServer[];
    /** Owner-declared host market MCP server names per personal-assistant session; never inherited from member MCP. */
    readonly assistantMcpServers?: Readonly<Record<string, readonly string[]>>;
    /** #971: true lets personal-assistant seats propose confirmation cards via `a2a_assistant_decision_propose` (owner-only). Absent: off. */
    readonly assistantCardPropose?: true;
}
/** A member's role and what it takes. */
export interface MemberProfile {
    readonly role?: string;
    readonly rules: readonly ProactiveRule[];
}
/** One model a role's sessions run: what DSH's session/selectModel takes. */
export interface ModelPick {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
export declare const PROVIDER_MAX = 100, MODEL_MAX = 200, EFFORT_MAX = 20;
export declare const ROLE_MAX = 200, DISPATCH_MAX = 4000, PREPARE_MAX = 4000, PROMPT_MAX = 4000;
/** A canvas team name as the canvas store takes it: 1–40 characters, no `/`, not all digits, no surrounding space. */
export declare const validCanvasName: (name: unknown) => name is string;
/** A repository as GitHub names it: `owner/name`. */
export declare const REPO_RE: RegExp;
/** The workbench actor id: the owner, the only person the workbench control route serves. */
export declare const WORKBENCH_OWNER = "owner";
/** The actor of a request sent with the owner's credential from the terminal: an ordinary message, not a person (owner 2026-11-08). */
export declare const WORKBENCH_CLI = "cli";
/** How many requests an observer may have open at once: it acts on its own judgement, and a loop must not fill the team's queue. */
export declare const OBSERVER_OPEN_MAX = 5;
/** The workbench actor of a request an observer filed: the session is in the id, so a removed observer's tickets can be told. */
export declare const observerActor: (session: string) => string;
/** The observer a workbench actor id names, if it names one. */
export declare const observerOfActor: (actor: string) => string | undefined;
/** #717: the workbench actor of a request a plain member proposed (a local session id, or a remote member's ref). */
export declare const memberActor: (member: string) => string;
/** The member a workbench actor id names, if it names one. */
export declare const memberOfActor: (actor: string) => string | undefined;
/** Which kind of agent filed a workbench request of its own (D15, #717), if one did: such a request is never a person's. */
export declare const proposerKind: (actor: {
    source: string;
    id: string;
}) => "observer" | "member" | undefined;
/** The credential-access audit card's auto-acknowledge delay when the team sets none (owner 2026-11-23). */
export declare const CREDENTIAL_ACK_MINUTES_DEFAULT = 15;
export declare const DEFAULT_SETTINGS: TeamSettings;
/** #888 D5: router, observer and ticket cards. A ticket card is taken through a host note on the ticket (src/superagent/host/auto-decision.ts), never through the engine. */
export declare const AUTO_APPROVE_SOURCES: readonly ["router", "observer", "ticket"];
export interface AutoApprove {
    readonly enabled: boolean;
    readonly levels: readonly ('P2' | 'P3')[];
    readonly sources: readonly (typeof AUTO_APPROVE_SOURCES)[number][];
    readonly afterMinutes: number;
    readonly perHour: number;
    /** When the current rules took effect (host stamp): a card waits from the later of its own time and this. */
    readonly armedAt?: string;
}
/** Owner 2026-11-24: what turning it on starts from. */
export declare const AUTO_APPROVE_DEFAULT: AutoApprove;
/**
 * #888 D5 B-D5-2: the stamp the new rules take effect from. Turning it on, or any widening (a new level or source, a shorter
 * wait, a higher hourly cap), restamps it now, so a backlog is never taken at once; tightening keeps it.
 */
export declare function armAutoApprove(previous: AutoApprove | undefined, next: AutoApprove | undefined, now: string): AutoApprove | undefined;
export declare function parseSettings(raw: unknown, current: TeamSettings): {
    ok: true;
    settings: TeamSettings;
} | {
    ok: false;
    error: string;
};
/**
 * Settings as stored: the owner fields plus the served team only the host's own action writes. The pool is never stored
 * (design v5: it is the bound canvas's); a v4 file's members and remote members are dropped on load, and its repositories
 * are kept for the members the canvas still has.
 */
export declare function parseStoredSettings(raw: unknown): {
    ok: true;
    settings: TeamSettings;
} | {
    ok: false;
    error: string;
};
/**
 * The Policy version covers what decides authorization (upstream: the rules, the accept mode and each Source's part —
 * its allowed list and bot list). Source switches, the router and timing are configuration, not Policy.
 */
export declare function policyVersion(settings: TeamSettings): string;
/**
 * What a settings change means to each open ticket, in upstream's PolicyEffect terms (the engine records it as the
 * ticket's `policy-changed` input and delivers it to its worker): a rule the ticket was accepted on that changed or no
 * longer applies, proactive work no longer accepted, or a requester no longer allowed to start work. Tickets nothing
 * happened to are left out. (Before this, the host told open tickets nothing — router acceptance follow-up.)
 * @param before - the settings in force when the tickets were accepted.
 * @param after - the settings just saved.
 * @param open - the team's open tickets.
 * @returns the effect per ticket id.
 */
export declare function policyEffects(before: TeamSettings, after: TeamSettings, open: readonly Pick<Ticket, 'id' | 'mandate'>[]): Map<string, PolicyEffect>;
/**
 * Design M12: what the team's owner granted one message from a sender the bot list does not hold — its trigger was taken
 * from a `sender` decision card. Granted triggers pass the gate as explicit requests (authority `owner-once`). The host
 * answers for a split's part request by the request it copies (superagent-split S2, #1519).
 */
export interface SenderGrants {
    taken(triggerId: string): boolean;
}
export declare function teamPolicy(settings: TeamSettings, grants?: SenderGrants): Policy;
/** Which Sources listen: a Trigger of a Source that is off is stored as filtered. */
export declare function teamScope(settings: () => TeamSettings): SourceScope;
