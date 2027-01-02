import { type Ticket, type TicketInput, type ReceiveResult } from '../upstream/dsh-superagent/src/core/index.ts';
import { JsonRepositories } from './store.ts';
import { type ArchivedTicket } from './ticket-dirs.ts';
import type { MemberSessionResetWorkload } from './member-session-reset.ts';
import { ThreadRoutedEngine } from './thread-routing.ts';
import { A2aSource } from './a2a-source.ts';
import { SplitBook } from './split.ts';
import { TeamMcp } from './team-mcp.ts';
import { type CredentialKind } from './credential-audit.ts';
import { MemberExecutor, type QueuedAssignment, type TicketPriority } from './executor.ts';
import { type OutboundAsk } from './outbound.ts';
import { RuleChanges, type RuleScope } from './rule-changes.ts';
import { DeliverableBook, type DeliverableRow } from './deliverables.ts';
import { type HealthProblem } from './health-reminders.ts';
import { type MemberToolsView, type UnresolvedExtraTool } from './extra-tools.ts';
import { DecisionPush } from './decision-push.ts';
import { type DecisionFile, type DecisionSpec, type StoredCard } from './decisions.ts';
import type { ReportState } from '../upstream/dsh-superagent/src/core/index.ts';
import type { StateQuery } from './state-query.ts';
import { type Role } from './role-tools.ts';
import { type TeamSettings } from './policy.ts';
import { type NoteAuthor, type OwnerProxy } from './note-author.ts';
import { type BalanceOptions, type TeamBalanceView } from './assistant-balance.ts';
import { type ScorecardReport, type ScorecardThresholds } from './assistant-scorecard.ts';
import { TicketFileHost } from './ticket-file-host.ts';
import { type PeerGrantView } from './peer-channel.ts';
export { END_RECEIPT_GRACE_MS } from './receipts.ts';
/** How long a declined tool request stays declined before the tool may be asked about again (design tool-requests T4). */
export declare const TOOL_ASK_AGAIN_MS: number;
/** Lightweight member entry returned by `GET /__dsh_a2a/superagent/members` (#1031). */
export interface SuperagentMemberRow {
    /** Session id for local members/router, or remote reference for remote members. */
    readonly sessionId: string;
    /** Seat display name (cleaned session title or id fallback). */
    readonly name: string;
    /** Stable seat id when assigned. */
    readonly seatId?: string;
    /** Team role for this member. */
    readonly role: 'router' | 'observer' | 'member';
    /** Whether the session is currently loaded in this host (remote members are reported as true). */
    readonly loaded: boolean;
    readonly accepting?: boolean;
    /** True when the member lives on another host. */
    readonly remote?: boolean;
    /** Repository assigned to this member (`owner/name`), when configured. */
    readonly repo?: string;
    /** Tooltip summary of the member's profile role and enabled rules, when configured. */
    readonly tip?: string;
}
/** Lightweight team member snapshot returned by `GET /__dsh_a2a/superagent/members` (#1031). */
export interface SuperagentMembersView {
    readonly teamId: string;
    readonly canvas: string | null;
    readonly router: string | null;
    readonly members: readonly SuperagentMemberRow[];
}
import { NamedDispatch } from './named-dispatch.ts';
import { RootDispatch } from './root-dispatch.ts';
import type { SuperagentHostDeps, PersonMessage, WorkbenchVia } from './deps.ts';
export * from './cards.ts';
export type * from './deps.ts';
/** How often due Evals are checked and undelivered candidates retried. */
export declare const PASS_MS = 5000;
/** #1308: how often ended work older than the keep window is moved to the archive; boot runs it once first. */
export declare const STATE_RETENTION_TICK_MS: number;
/** How long a working ticket may go without any change before the health check names it (reliability R6). */
export declare const QUIET_MINUTES = 60;
/** #1438: minimum silence duration (minutes) before a loaded, idle member's running assignment may be ended as stale. */
export declare const STALE_ASSIGNMENT_SILENT_MINUTES = 60;
/** One group of tickets queued past QUIET_MINUTES for the same reason: the member or repository it names, how many, the oldest. */
/** A queue reason as reads and health report it: a `launching` entry waiting past the quiet time is `launch-stalled` (#744 R1). */
export type QueueReason = Exclude<QueuedAssignment['reason'], 'launching'> | 'launching' | 'launch-stalled';
/** What a queued entry is reported as, given how long it has waited: a launch that has not happened within the quiet time is stalled. */
export declare function queueReason(reason: QueuedAssignment['reason'], minutes: number | undefined): QueueReason;
export interface QueuedProblem {
    code: 'tickets-queued';
    reason: QueueReason;
    session?: string;
    repo?: string;
    count: number;
    ticketId: string;
    title: string;
    minutes: number;
}
/**
 * Group long-waiting Assignments by what holds them (field report 2026-11-19): one problem per member or repository, so
 * eleven tickets behind one busy member raise one reminder card, not eleven. A `launching` entry still waiting past the quiet
 * time is named too, as `launch-stalled` (#744 review R1): a free member exists, yet the ticket has not gone out.
 * @param queued - the executor's waiting Assignments with their reasons.
 * @param since - when an Assignment began waiting (its createdAt), or undefined when the ticket is gone.
 * @param titleOf - a ticket's title.
 * @param now - the clock, in milliseconds.
 */
export declare function queuedProblems(queued: readonly QueuedAssignment[], since: (q: QueuedAssignment) => string | undefined, titleOf: (ticketId: string) => string, now: number): QueuedProblem[];
/** A remote member's refs that take tickets: those whose handle is not on the team's A2A bot list. */
export declare function workerRemotes(settings: Pick<TeamSettings, 'remoteMembers' | 'bots'>): string[];
/** The credential-access audit: at most one owner card per session and kind in this long (pathless hits), and 24h per (session, kind, path) (#1241). */
export declare const CREDENTIAL_CARD_GAP_MS: number;
/** #1296: how long a「知道了」on a credential card keeps the same key from raising a new one. */
export declare const CREDENTIAL_DEDUP_WINDOW_MS: number;
export declare const CREDENTIAL_PATH_CARD_GAP_MS: number;
/** #990: hard entry cap on each in-memory credential-audit dedup map/set after expired entries are swept (eviction by least-recently-written / 按最近写入淘汰). */
export declare const CREDENTIAL_DEDUP_MAX = 512;
/** #990: independent reminder cooldown (separate from the dedup maps) so a repeatedly evicted key reminds at most once per window. */
export declare const CREDENTIAL_REMIND_COOLDOWN_MS: number;
export declare const CREDENTIAL_REMIND_GUARD_MAX = 2048;
/** The credential-access card's two options that act (ticket 4351d67f), only on the owner's own choice. */
export declare const CREDENTIAL_STOP = "\u505C\u6389\u8FD9\u4E2A\u4F1A\u8BDD\u7684\u5DE5\u5355", CREDENTIAL_BLOCK = "\u5728\u56E2\u961F\u8BBE\u7F6E\u91CC\u7981\u7528\u8FD9\u4E2A\u5DE5\u5177";
/** How long a credential card the host closed on a timeout stays on the panel, open to the owner's decision. */
export declare const AUTO_ACK_SHOWN_MS: number;
/**
 * #1474: how long a program's card covers the calls the program dispatches: the PTC runtime's default cap on a program's
 * run (600 s). A call that comes later is judged on its own, as before.
 */
export declare const CREDENTIAL_ROOT_KEPT_MS: number;
/** Staffing changes (S1a): a team's confirmation card answers one of these. */
export declare const STAFFING_CONFIRM = "\u786E\u8BA4\u6267\u884C", STAFFING_REFUSE = "\u4E0D\u6267\u884C";
/** Design M12: the choices on a `sender` card, for a request from a sender the team's bot list does not hold. */
export declare const SENDER_TAKE = "\u63A5\u8FD9\u4E00\u5355", SENDER_TAKE_LIST = "\u63A5\u8FD9\u4E00\u5355\uFF0C\u5E76\u628A\u53D1\u9001\u65B9\u52A0\u8FDB\u540D\u5355", SENDER_DECLINE = "\u4E0D\u63A5";
/** M12 limits: open `sender` cards at a time, and how old a message may be to wait on one. */
export declare const SENDER_CARDS_MAX = 10, SENDER_HOLD_MAX_AGE_MS: number;
/** #902 S3: a release the observer armed: the cast it holds, when it goes, and how it ended. */
export interface CardRelease {
    readonly id: string;
    readonly observer: string;
    readonly session_id: string;
    readonly template_id: string;
    readonly reason: string;
    readonly basis: string;
    readonly when: string;
    readonly then: 'insert' | 'queue' | 'trigger';
    readonly armedAt: string;
    readonly expiresAt: string;
    quietSince?: string;
    /** #910 review B2: `releasing` is written before the cast goes to the plugin, so a restart in between is reconciled, not repeated. */
    state: 'armed' | 'releasing' | 'released' | 'expired' | 'withdrawn' | 'failed';
    attemptAt?: string;
    endedAt?: string;
    result?: string;
}
export declare class SuperagentHost {
    private readonly d;
    readonly store: JsonRepositories;
    readonly engine: ThreadRoutedEngine;
    private readonly outbox;
    private settingsValue;
    private readonly settingsPath;
    /** Candidates waiting to reach the router, by evalId; delivered ones stay until the engine releases them. */
    private readonly candidates;
    /** Tickets whose member was already reminded once to record in ygl-trees before ready. */
    private readonly yglReminded;
    /** #1125 S2: in-memory fallback for acknowledged `card-notice:*` input IDs (primary ack is persisted on the notice input). */
    private readonly acknowledgedCardNotices;
    private readonly prs;
    /** GitHub issues as a source of requests (design github-issues). */
    private readonly issues;
    private readonly reviews;
    private readonly narrowOutbound;
    private readonly outbound;
    /** #881 v2: verified final results of outbound requests (status served; bodies kept, not served yet). */
    private readonly outboundResults;
    /** #881 v2: the delivery audit, written before any body leaves the store. */
    private readonly resultAudit;
    /** Proposals to change a rule set, each set's revision and last change (design D8–D10b). */
    readonly ruleChanges: RuleChanges;
    private disposeTimer;
    private healthTimer;
    private retentionTimer;
    /** #931 R3a-2b: the assistant events beat. */
    private eventsTimer;
    private eventRunner;
    /** #902 S3: the release look (once a minute). */
    private releaseTimer;
    /** The router's latest failed turn (its model refused: a quota, an outage), until it decides again. In memory only. */
    private routerFailure;
    /** A split left out of team health is logged once per root and error, not on every look (review of #1534, round two). */
    private readonly conflictRowsLeftOut;
    /** The A2A executor (PR-C1): the owner's fixed member pool, one worker slot each. */
    readonly executor: MemberExecutor;
    /** #983 one exact-receiver delivery shared by report and subsequent dispatch. */
    readonly ticketFileHost: TicketFileHost;
    private readonly decisions;
    readonly deliverables: DeliverableBook;
    /** The team's settings saves, for the team page's 设置 (each team keeps its own, with its state). */
    private readonly settingsHistory;
    /** The team's health reminders: one card per problem, taken back when it goes away (reliability R7). */
    private readonly healthReminders;
    /** R7b: questions that go to the observer first. */
    private readonly questionGate;
    /** The A2A Source (PR-B2b): the team's A2A address and its mailbox loop. */
    readonly a2a: A2aSource;
    /** What the team owes A2A requesters (host/receipts.ts). */
    private readonly receipts;
    private readonly progress;
    /** docs/design/superagent-split.md: split parents and their children. */
    readonly splits: SplitBook;
    /** docs/design/superagent-named-dispatch.md: seats, named dispatch and rework returns. */
    readonly named: NamedDispatch;
    /** docs/design/superagent-root-team.md R2-R4: this team's child teams, when it is a root. */
    readonly root: RootDispatch;
    private readonly roster;
    /** T8: the router's and observer's decision cards to the market, on the roster's route. */
    readonly decisionPush: DecisionPush;
    private pushTimer;
    /** Outbox messages being sent right now, so a pass never sends one twice at once. */
    private readonly sending;
    /** #1252: workbench replies a session or serving host already took: only recording `sent` may be retried, never the hand-over. */
    private readonly handedOver;
    private started;
    /** Refusals at the team's edge by rule, and the latest ones (noteRefusal). */
    private readonly refusalCounts;
    private readonly refusalRecent;
    /** The credential-access audit's recent hits (kinds and a redacted preview, never what was read) and when each session last raised a card. */
    /** #825 review: the request a credential card filed back, by trigger id, and the session its ticket must not go to. */
    private readonly credentialExclusions;
    private readonly exclusionsPath;
    private readonly credentialHits;
    private readonly credentialCardAt;
    private readonly credentialPathCard;
    /**
     * #1296: the newest「知道了」per repeat key, and what it suppresses. The key is session + tool + kinds + target digest;
     * a hit with the same key inside {@link CREDENTIAL_DEDUP_WINDOW_MS} tallies on the card it names instead of raising a
     * new one, and a「停掉」decision drops the entry. In-memory only, like the other audit dedup maps.
     */
    private readonly credentialRepeat;
    private readonly credentialStop;
    /** A call that sends outward raises a card of its own whatever a window holds: only the same call again within 10 minutes shares one. In memory only. */
    private readonly credentialOutCard;
    /**
     * #1474: what the audit made of a `run_code` call, by session and call id: the card that covers it and what that card
     * covers. The calls the program dispatches carry this id as their root and count once with it. In memory only, like the
     * other audit dedup maps.
     */
    private readonly credentialRootCard;
    /**
     * #1474: the card a credential source raised, by session, source and place (see credentialSource). Its accesses count on
     * that card for {@link CREDENTIAL_DEDUP_WINDOW_MS} from the raise. In memory only, like the other audit dedup maps.
     */
    private readonly credentialSourceCard;
    /** #990: separate per-key reminder cooldown so repeated eviction from the dedup maps cannot cause unbounded re-reminders inside {@link CREDENTIAL_REMIND_COOLDOWN_MS}. */
    private readonly credentialRemindCooldown;
    /** docs/design/superagent-team-mcp.md M1–M3: the team's MCP servers, their tokens in this process's memory only. */
    readonly mcp: TeamMcp;
    constructor(d: SuperagentHostDeps);
    private now;
    private loadSettings;
    /** Start the evaluation pass and re-request every candidate a restart left undelivered. */
    start(): void;
    /**
     * #990: soft cap for in-memory dedup/reminder sets.
     *
     * Bound contract: each bounded set (`yglReminded`, `acknowledgedCardNotices`, `handedOver`) is bounded by
     * `max(BOUNDED_SET_CAP, activeEntries)`:
     * - `yglReminded`: active = open tickets (`ticket !== undefined && ticket.ended === undefined`);
     * - `acknowledgedCardNotices`: active = `card-notice:*` inputs still referenced by at least one open ticket;
     * - `handedOver`: active = outbox rows still in `status === 'pending'`.
     *
     * Live entries are never evicted while active. Settled entries are reclaimed immediately on `ticket.ended` /
     * `recordReplySent` and on `trimBoundedSets()` (called from `runPass()` and `stateRetentionTick()`), so
     * once active count falls below `BOUNDED_SET_CAP`, sizes converge immediately without waiting for new writes.
     */
    private static readonly BOUNDED_SET_CAP;
    /** #990 P5: upper bound on per-session/per-ref host metadata maps (`modelResults`, `servedPeerGrants`, `piPins`). */
    private static readonly METADATA_MAP_CAP;
    /** #990 P5: upper bound on distinct rule keys kept in `refusalCounts`. */
    private static readonly REFUSAL_COUNTS_CAP;
    private static trimBoundedSet;
    private static trimBoundedMap;
    /** #990 P5: write a metadata map entry as its newest; {@link trimBoundedSets} drops the oldest first. */
    private static touch;
    private static addBoundedProtectingLive;
    private isTicketOpen;
    private trimYglReminded;
    private recordYglReminded;
    private trimAcknowledgedCardNotices;
    private recordAcknowledgedCardNotice;
    private trimHandedOver;
    private recordHandedOver;
    /** #990: reclaim ended-ticket entries in place without waiting for any subsequent write. */
    private reclaimTicketBoundedSets;
    /** #990: converge all bounded sets and per-session/per-key metadata maps without requiring a new write. */
    private trimBoundedSets;
    private isActiveTeamSession;
    /** #990: read-only sizes of bounded in-memory tracking sets/maps (diagnostics and memory-bound regression tests). */
    inMemoryCacheSizes(): {
        readonly yglReminded: number;
        readonly acknowledgedCardNotices: number;
        readonly handedOver: number;
        readonly deliveredMessageRuns: number;
        readonly progressGone: number;
        readonly modelResults: number;
        readonly servedPeerGrants: number;
        readonly piPins: number;
        readonly refusalCounts: number;
        readonly splits: ReturnType<SplitBook['sizes']>;
        readonly executor: ReturnType<MemberExecutor['inMemoryCacheSizes']>;
    };
    /**
     * #1308: move ended work older than `stateKeepDays` out of the state document into the per-day archive. Nothing runs
     * when the window is 0 or unset; a run that fails (the archive cannot be written, the document is unreadable) removes
     * nothing and says why in the log. Never throws into the host's timers.
     */
    private stateRetentionTick;
    /**
     * #990 P4: once retention has moved rows out of a document it could read, drop the split records whose parent and parts
     * all left the store with them. Only then: a store that reads as empty (a state.json moved aside), or one no retention
     * empties, still holds every ticket the records may need. A released journal one of whose part requests still waits is
     * kept: it keeps that request's Eval from the router (review of #1539, S1; #1547, N2).
     */
    private pruneSplits;
    /** #931 R3a-2b: one beat of the assistant events (what the timer runs; a test may call it). Never throws. */
    assistantEventsTick(): void;
    /** #931 R3c: one beat awaiting an optional async ygl evidence probe for `FOCUS`. Never throws. */
    assistantEventsTickAsync(): Promise<void>;
    /**
     * #931 R3b: the observer did something with this text (a request, a note, a card, a decision, an a2a_user call): the events it
     * was told whose token the text carries are settled. Never throws, and does nothing while the events are off.
     */
    assistantEventsSettle(session: string, text: string): void;
    private events;
    private assistantEventsPath;
    /**
     * #931 R3a-2b: the team as the event core wants it. Undefined while it cannot be read as one: the host has no seat source,
     * is not bound to a team, has just started, or the team is paused. Remote members are left out (the host cannot see them
     * work) and so are observers and personal assistants; a source that fails leaves its seat's idleness unknown.
     */
    private assistantEventsSnapshot;
    /**
     * #931 R3d (G8): per-seat feedback balance across all local seats of this team (router, members, and observer itself;
     * excludes remote seats and `personal-assistant`). When `dsh-prompt-templates` is absent or exposes no lesson summary,
     * each seat explicitly reports `lessons: { status: 'unavailable', reason }` without fabricating `0/0`.
     */
    teamBalance(options?: BalanceOptions): TeamBalanceView;
    /**
     * #931 R3e (J): 7-layer assistant self-scorecard derived from this team's existing ledgers (tickets, decisions, assistant
     * events, assistant call audit, and optional prompt-templates / verification signals). Readable by this team's observer
     * (`a2a_ticket_read { kind: "scorecard" }`) and the owner. Never exposes raw report/note text or credentials.
     */
    teamScorecard(options?: Partial<ScorecardThresholds>): ScorecardReport;
    stop(): Promise<void>;
    /** Run the A2A Source's mailbox loop exactly while its Source is on. */
    private syncA2a;
    /** Whether a local session is the router or a member (of this team, or of the team this host serves): no A2A work either way. */
    roleOf(sessionId: string): 'router' | 'member' | undefined;
    /** Whether a session is one of this team's observers: a local member created under the observer preset. */
    isObserver(sessionId: string): boolean;
    /**
     * #881 v2 B1: the status of one exact outbound result (ticket and task), for the router, a member truly working that open
     * ticket on this host, or an observer (status alone, open tickets only). Everything else, and any unknown or out-of-scope
     * pair, gets the same refusal with no hint of what exists. Bodies are not served in this slice.
     */
    outboundResult(session: string, ticketId: string, taskId: string): Record<string, unknown>;
    /** Who may read this ticket's outbound results now (B1), or undefined: router; observer and bound local member while open. */
    private resultRole;
    /** Whether a local session runs the personal-assistant preset (#971). */
    isAssistant(sessionId: string): boolean;
    /** Local team seats running personal-assistant: addressable as seats on the market, excluded from ticket dispatch. */
    private assistants;
    /**
     * #931: whether a ticket or context read hands `reader` text from a seat that holds outside content: a seat on another host,
     * or a local session the host has marked. The seats are those behind the session, tickets or decisions the answer names.
     * A refused read, an empty decision list, and a ticket row of ids and states alone hand over nobody's words.
     */
    readCarriesExternal(reader: string, answer: {
        ok?: unknown;
        session?: unknown;
        ticket?: unknown;
        tickets?: unknown;
        decisions?: unknown;
    }): boolean;
    /**
     * #931 R1c: the observer's read of one teammate's recent turns or failures (`a2a_ticket_read { kind: 'context' }`),
     * over the R1b core. This host serves one team, so "the observer's team" is this one; the seat is the session's tool role
     * here (only router or member can be read). The audit row (metadata and byte count, never text) is appended to
     * observer-context-audit.jsonl before anything is returned; a failed write refuses the read.
     */
    observerContext(actor: string, args: {
        session_id?: unknown;
        view?: unknown;
        turns?: unknown;
    }): Record<string, unknown>;
    /** #931 R1e: what the host knows of one seat of this team now, for the observer's summary. */
    private seatFacts;
    /** #931 5f: the assistant scope as it stands, and the commands an owner can turn on, for the owner's settings page. */
    assistantScopeView(): Record<string, unknown>;
    /** #931 R2b: whether `a2a_user` is offered to this session: an observer of this team, with the owner's assistant scope on. */
    assistantUserOffered(session: string): boolean;
    /** The name this team's `a2a_user` calls carry in the audit (`a2a_user:<team>:<session>`): its id, else its canvas, else 'team'. */
    assistantAuditTeam(): string;
    /**
     * #931 R2c: the `a2a_user` calls of this team's assistant, newest first, for the team panel: when, which seat, which command, what it
     * named and the digest of its arguments. Only this team's rows, and never the arguments (they are not kept).
     */
    assistantCalls(limit?: number): Record<string, unknown>;
    /** A decision for `a2a_user`: the observer's decide door. A team message grant is another design's to decide, so it is refused here. */
    private assistantDecide;
    /** #931 5d: the request ids `session prompt` has seen lately (in memory, as the owner's prompt keeps them). */
    private readonly assistantPromptIds;
    /** The router or a member of this team on this host: what an assistant reads and talks to. Never an assistant, an observer, a remote seat or a session of no team. */
    private assistantSeat;
    /** #931 5d `session read`: a teammate's newest turns, through the context read's own rules. A session that holds another team's result is not served. */
    private assistantSessionRead;
    /** #931 5d `session prompt`. */
    private assistantSessionPrompt;
    /** Before a `session prompt` runs: load the seat it names when that seat sleeps. One the line may not go to is left alone. */
    awakenForPrompt(args: unknown): Promise<void>;
    /** #931 R2b: one `a2a_user` call by the observer, through the gates, the audit that comes first, and the sweep. */
    assistantUser(actor: string, args: unknown): Record<string, unknown>;
    private assistantUserCall;
    /** A session's tool list: its role, an observer or personal assistant taking its own preset role. */
    toolRoleOf(sessionId: string): Exclude<Role, 'builder'> | undefined;
    /** How a member's turn ended, and whether it answered the owner in person. */
    private turnOf;
    /** #965 T08: host-issued local message ids bound to the exact `{ ticketId, run }` delivered by the host (consumed once on inbox claim). */
    private readonly deliveredMessageRuns;
    /** #965 T08: per-turn execution runs bound strictly by `(sessionId, turn)` from host-recognized inbox claims (never crosses turns). */
    private readonly turnRuns;
    /** #965 T08: latest claimed runtime turn number per session (cleared only when that exact turn settles). */
    private readonly openTurns;
    /** #965 T08: turns announced by `agent/turn-stopping` awaiting their paired `agent/status(idle)`. */
    private readonly stoppingTurns;
    /** Legacy unnumbered fallback ONLY when a caller never supplies runtime turn numbers. */
    private readonly unnumberedTurnRuns;
    /** #990: upper bound on per-session turn-run tracking and role-fallback warnings across session churn. */
    private static readonly TURN_RUN_SESSION_CAP;
    private static readonly ROLE_FALLBACK_WARN_CAP;
    /** #990: tracks which session tables have logged an active-session overflow warning while above cap. */
    private readonly sessionTableOverflowWarned;
    private warnSessionTableOverflow;
    private clearSessionTableOverflowWarning;
    /** #990: whether `sessionId` currently has an open/stopping/unconsumed turn or active executor binding. */
    private isActiveTurnSession;
    /**
     * #990: evict only ended/idle `turnRuns` sentinels above `TURN_RUN_SESSION_CAP`.
     * Active/in-use sessions are never deleted; if active sessions alone exceed the cap, emit a warning instead.
     */
    private pruneInactiveTurnSessions;
    /** #990: reclaim per-session in-memory turn/warning caches when a session agent is disposed. */
    forgetSession(sessionId: string): void;
    /** #990: read-only sizes of per-session turn-run and warning caches (diagnostics and memory-bound regressions). */
    sessionTrackingCacheSizes(): {
        readonly turnRuns: number;
        readonly openTurns: number;
        readonly stoppingTurns: number;
        readonly unnumberedTurnRuns: number;
        readonly roleFallbackWarned: number;
        readonly executorMember: ReturnType<MemberExecutor['memberCacheSizes']>;
    };
    private turnMapOf;
    /**
     * #1602: an idle session takes a follow-up into a new turn inside the delivery call, and that claim has to find the
     * message's run. So the session deliverer is asked for the id before it hands the message over (`onMessageId`), and the
     * message is bound to its run then; one that does not report it has the message bound when it returns, as before. A
     * delivery that fails, refused or thrown, takes back a binding the session has not claimed: a message that never got
     * in is never claimed, and its binding would hold back the end of the run's turn (#1603 review). One the session took
     * in inside the call stays bound. A delivery that throws may still have left the message with a busy session, unclaimed:
     * the turn that takes it in later is not the run's. An assignment then stands as unknown until a person reconciles it;
     * an input is sent again as a new message, which carries the run.
     */
    private bindRunMessage;
    private recordDeliveredSessionMessage;
    /** Whether a message to a session is a run's, what a ticket says to its member: it waits, or the turn that is open took it. */
    carriesRun(sessionId: string, messageId: string): boolean;
    /** #965 T08: record the exact runtime turn number announced by `agent/turn-stopping` before `agent/status(idle)`. */
    memberTurnStopping(sessionId: string, turn: number): void;
    /** #965 T08: read the host-recognized execution run bound to `sessionId`'s turn (never guesses from session history or crosses turns). */
    activeTurnRunOf(sessionId: string, ticketId?: string, turn?: number): string | undefined;
    /**
     * #965 T08: resolve and consume ONLY the exact lifecycle event's own turn identity.
     * Returns `{ kind: 'run', run }` when bound to a host-recognized execution run,
     * `{ kind: 'unattributed' }` when no verifiable turn/run binding exists (reconcile-only: MUST NOT consume any newer active turn),
     * or `{ kind: 'legacy' }` ONLY for callers that never used turn-numbered claims.
     */
    private consumeLifecycleTurnRun;
    /** A member's turn ended (agent idle): the executor's turn-end fact — told to the served team host when it is theirs. */
    memberIdle(sessionId: string, run?: string, turn?: number): void;
    /** #1281: what a ticket was asked as, for matching a prompt or a summary against it. */
    private faceOf;
    private openHeld;
    /** #1281: the open tickets a member holds that an owner-side prompt does not name: what the prompt asks is not theirs. */
    private unnamedHeld;
    /** #1281: the line an owner-side prompt carries to a member holding a ticket it is not about. */
    proxyPromptNotice(member: string, text: string): string | undefined;
    /** #1281: a prompt was delivered. One that names a held ticket beside other numbers is remembered too, without the line. */
    notedProxyPrompt(member: string, text: string): void;
    /**
     * #1281: a ready to ask about once: the seat took such a prompt while holding the ticket, and the summary says nothing
     * of the ticket. The member repeats it with `confirm` when it is the ticket's own result.
     */
    readyNeedsConfirm(member: string, ticketId: string, summary: string): {
        readonly ok: false;
        readonly code: 'confirm-ticket';
        readonly ticketId: string;
        readonly error: string;
    } | undefined;
    /** The ticket a person stopped under this member's running turn, until that turn ends (the tool guard refuses its calls meanwhile). */
    haltedOf(sessionId: string): string | undefined;
    /** A member's turn failed (agent error): retried or reported as failed — by the team host when it is theirs. */
    memberFailed(sessionId: string, error: unknown, run?: string, turn?: number): void;
    /**
     * #965 T08: a local member session claimed `messageId` from its inbox into runtime `turn`.
     * Only a host-issued `messageId` recorded at delivery time binds `(sessionId, turn)`; any unrecognized or non-superagent
     * message that opens a turn leaves that turn unbound without disturbing other turns, so an unattributed turn can never
     * inherit an earlier run. One taken into the turn that runs (a steer, a host's injection) leaves that turn's run as it is:
     * the turn is still the one that took the ticket's message, and its end is the ticket's (#1565 follow-up).
     */
    memberInboxClaimed(sessionId: string, messageId?: string, turn?: number): void;
    /**
     * #1565 follow-up: a claim into a new turn means the session's open turn ended (a session runs one turn at a time).
     * The host hears a turn end only when the whole agent goes idle, and back-to-back turns never do: a ticket's turn that
     * the seat's own plan followed at once kept the member's one slot for good. So the open turn's run hears its end now,
     * unless that run goes on: this claim, or a message still waiting in the session, is its own. The turn's run stays
     * recorded, for a late report of that turn; a later idle for it finds the ticket settled.
     */
    private endOpenTurn;
    /**
     * PR-F: a member's session took a message into its history (its inbox claim). The Inputs delivered to it count as read
     * from then on — as upstream's executor marks them when the message enters the session — not only once the turn ends:
     * a member that answers and reports in the same turn has read the person's message before its report.
     */
    memberClaimed(sessionId: string, run?: string): void;
    private memberEvent;
    /** #688 R2: the turn facts each Pi seat sent that were accepted, on disk (a replay, even after a restart, does nothing). */
    private piEventLog;
    /** The team's state directory (executor.json, pi-events.json, …). */
    private readonly stateDir;
    /** #1420: parsed retention archive files, by path, reused while a file keeps its identity and change stamps. */
    private readonly archivedTicketCache;
    private piEvents;
    /** Pi facts whose effect ran in this process (seat, run, event): never run again here, whatever the journal managed to write. */
    private readonly piApplied;
    /** Pi platform: the key each Pi seat's work was last delivered under (in memory: a seat's work does not outlive a restart). */
    private readonly piPins;
    /** PR-C2: put a card into a member's session — local by host relay, remote by a signed request to its host. */
    private deliverToMember;
    /**
     * PR-C2, team host side: a member host's signed report or turn end. It counts only when the signer's key is the key the
     * owner pinned for that member's ref (another instance sharing the zone and id8 has another key).
     */
    remoteEvent(op: unknown, memberHandle: unknown, signerKey: string, report: unknown, cliSigned?: boolean): Record<string, unknown>;
    /** A Pi seat's turn fact for its current run (#688): the executor hears it. */
    private piFact;
    /** PR-C2, member host side: work the served team host sends one of this host's member sessions, signed by its pinned key. */
    assignedWork(op: unknown, memberHandle: unknown, signerKey: string, text: unknown, run?: unknown, ticketId?: unknown): Record<string, unknown>;
    /** PR-C2, member host side: a served member's report goes to the team host (it answers whether it took it). */
    forwardReport(member: string, report: {
        state: ReportState;
        summary: string;
        question?: string | null;
        answers?: string;
        deliverable?: unknown;
        delivery_evidence?: {
            readonly head?: string;
            readonly base?: string;
            readonly tree?: string;
            readonly verdict?: string;
        };
        ticket_id?: string;
        pull_request?: string;
        run_id?: string;
        options?: readonly string[];
        recommended?: string;
        level?: string;
        inputs?: Readonly<Record<string, unknown>>;
    }): Promise<Record<string, unknown>>;
    /** PR-F: a served member's acknowledgement or handback goes to the team host as a report does, signed. */
    forwardTakeUp(member: string, op: 'ack' | 'handback', triggerId: string, text: string): Promise<Record<string, unknown>>;
    /**
     * PR-F (upstream orchestrator_ack / orchestrator_trigger_handback): a member takes up a person's message that reached its
     * ticket — `ack` posts a short acknowledgement on that person's Thread, and the ticket's worker owns the message from then on;
     * `handback` returns a message that asks for work beyond the ticket to the router's assessment. Only for the ticket bound to
     * the member. A message no member took up is handed to the router when its ticket ends (the engine's letGo), so nothing a
     * person said is lost.
     */
    takeUp(member: string, op: 'ack' | 'handback', triggerId: unknown, text: unknown): Record<string, unknown>;
    /**
     * A member takes up a person's comment on the pull request its ticket follows. The host only reads GitHub, so a comment has
     * no Channel and the engine's acknowledgement refuses it; left untaken, it would go to the router as a new message when the
     * ticket ends. Recording the take-up is what the acknowledgement does on the engine's side; nothing is posted.
     * @returns undefined for anything else, which the engine then answers.
     */
    private ackComment;
    /** The person's own message this session's turn answers, if it answers one (design D11). */
    personMessageOf(session: string): PersonMessage | undefined;
    /** The rule sets a settings write changed: each moves its revision, and a proposal against the old text goes stale. */
    private recordOwnerEdits;
    /**
     * The team's workers: the canvas's local members and its remote members — except a remote member the team lists as an
     * A2A bot, which is a caller (the workbench market sits on the canvas to be linked, docs/ops/superagent-market-team.md),
     * never one that takes tickets. Nor is an observer (workbench-market 18 §八, design D19): it stands outside the execution
     * and takes no ticket; it stays a member of the team for the gate, its requests and its cards.
     */
    private pool;
    /** superagent-root-team: a root team's child teams, from its canvas (none for a plain team). */
    private childTeams;
    private childSlots;
    private memberName;
    /** A member's name as it is shown anywhere (#851 review, non-blocking 3): the same cleaning as the health problems; the id when nothing is left. */
    private displayName;
    /** Cleanup is a journaled hold, not an assumption that stop/ignore succeeded. A retry uses the same parent. */
    private abandonParts;
    /** Ignore the part requests of a split that did not start, and confirm none still waits for an evaluation (#1008, #1510). */
    private ignoreParts;
    /**
     * Review of #1539 (S1): a released cleanup's part request queued again later, by a host before #1526 (a person re-evaluated
     * it, or the owner took its `sender` card), waits in an Eval that `flushCandidates` keeps from the router, so nothing else
     * decides it. Each pass decides it again, alone, once an Eval holds it, as the repeat call does; one that cannot be decided
     * keeps its journal. A pass reads the thread table once, and only while a released journal exists; a part request only
     * queued waits for its Eval's start, where the gate may decide it, so a pause or an Eval ahead of it costs a pass nothing
     * (review of #1547, S1, S2).
     */
    private settleReleasedParts;
    /**
     * A released cleanup's answer to a repeat call, once its part requests still waiting are ignored again. Its parent runs as
     * one ticket already, so `split-cleanup` here holds nothing: it says a part request is not decided yet (review of #1547, S3).
     */
    private releasedPartsDecided;
    /** Whether a trigger is queued on its thread or held by the thread's running evaluation. */
    private waitingTrigger;
    /** Explicit retry only; passes/restart never turn an unknown cleanup into permission to execute. */
    retrySplitCleanup(triggerId: string): Record<string, unknown> | undefined;
    /** A split that failed after its parent was accepted: the parent runs as an ordinary ticket after all. */
    releaseSplit(parentId: string): void;
    /** S3: the part of a split that an answer goes to: the one with an open question, else the first still open. */
    private splitTarget;
    /** A ticket no member takes: a split parent, or the ticket of a request being split right now. */
    private splitHeld;
    /** S1: whether `asked` is the request's own words (whitespace aside), so a split happens only when the request asks for parts. */
    askedIn(triggerId: string, asked: string): boolean;
    /**
     * S2: make the parts of a parent ticket. Each part is the parent's request cloned onto a thread of its own (so a part's
     * start fans into nothing), accepted at once with the part's title and scope under the parent's rules: the router's
     * split is the decision. A part may name its member. The parent is held from members from now on.
     */
    splitParent(parentId: string, asked: string, parts: ReadonlyArray<{
        title: string;
        scope: string;
        member?: string;
        decisionCards?: readonly string[];
    }>, reason: string): {
        ok: true;
        children: string[];
        refused: Array<{
            part: number;
            member: string;
        }>;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /**
     * S4: a split parent whose parts have all ended ends too, with one combined report — \`ready\` when every part completed,
     * else \`failed\` part by part and then stopped (its receipt says failed).
     */
    private settleSplits;
    /** S2/S4: a split parent's children as the requester sees them, and the parent's outcome once it ended. */
    splitView(ticketId: string): {
        tickets: Array<{
            id: string;
            title: string;
            seat?: string;
            state: 'queued' | 'working' | 'waiting' | 'blocked' | 'ended';
            outcome?: string;
        }>;
        outcome?: 'completed' | 'failed';
    } | undefined;
    /**
     * #1013: single source of truth for whether an open ticket's current `attention` has a live, version-matching decision card.
     * Shared by `questionNeedsInput`, `choicesOf`, `decisionCards` and `answer` so `user state`, `user decisions`, `user decide`
     * and `user answer` never disagree about whether a card exists or requires input.
     */
    private openTicketCard;
    /** #888 D4 / #1013: whether a ticket's open question has a live card with an option that needs input. */
    private questionNeedsInput;
    /** market N1d: the answers the ticket's open question offers, from the card the member's question report raised. */
    choicesOf(ticketId: string): {
        options: string[];
        recommended?: string;
    } | undefined;
    /**
     * superagent-market-progress-roster P2, the light path: an agent's message that reached a live ticket on that ticket's own
     * thread, from the very caller the ticket was accepted from, is routed to that ticket at once — the router's `attach`,
     * made by the host — so it is not queued for the router's judgement. A person's message is the engine's to decide
     * already; another caller's message in the same conversation still goes to the router.
     */
    private lightPath;
    /**
     * market N1c: the seat a ticket's receipts name as the one that took it up — its member once one holds it (the one it
     * last ran on, after it ended), else the router that accepted it — as its A2A handle (the session id where the host has none) and its name.
     */
    seatOf(ticketId: string): {
        seat: string;
        seatId?: string;
        name?: string;
        role: 'router' | 'member' | 'observer';
    } | undefined;
    /** The stable seat id a member's team MCP calls are made as (#690 F1): the member's own, from the roster. */
    mcpSeatOf(member: string): string | undefined;
    private localSeatHandle;
    memberListLine(): string;
    /**
     * A member by its session id, the first eight of it, the short id its label shows (`import-<8hex>` for an imported session,
     * as `id8` in src/index.ts), or its name; undefined when none matches, or more than one.
     */
    resolveMember(value: string): string | undefined;
    private resolveSeat;
    /** Whether any member has a role or rules: then an accept must name one (design D5). */
    membersProfiled(): boolean;
    /** What the router sees of the team when it dispatches (design D4). */
    /** This team's ygl-trees project (design Y1c), named after its canvas; none while the team has no canvas. */
    yglProject(): string | undefined;
    /** Ask the host to make the team's project (idempotent, cached there); never in the way of the work. */
    /** This team's kb scope (design Y1e); none while the team has no canvas, or the installed ygl-trees has no kb scopes. */
    yglScope(): string | undefined;
    private yglCaps;
    /** Whether cards that depend on the installed ygl-trees may go out yet (#739 review R1). */
    private yglReady;
    /** Send what the ygl-trees barrier held: undelivered candidates and waiting launches. */
    resumeHeld(): void;
    private ensureYglProject;
    private yglRouterLines;
    private readonly roleFallbackWarned;
    /** #961 S2: a card drops its definitions only when the resident section is on AND can be relied on for this session; else it keeps them and says so once. */
    private roleResident;
    /** Remote acceptance is enforced by its receiving host. */
    memberAccepting(member: string): boolean;
    /** Admission uses host-recorded provenance, never a label supplied in message text. */
    private allowedClosedInput;
    private teamCardLines;
    /** What a member is told along with a ticket (design D6). */
    private memberNotes;
    /** dsh-prompt-templates#140: this member's own recent scores; a ledger that cannot be read only drops this section. */
    private recentScoreLines;
    /** The owner's prompt supplements as card lines (owner 2026-11-10, 对照上游): presets stand; on a clash these lose. */
    private promptCardLines;
    /**
     * #1051: reconcile open tickets whose persisted latest assignment is `running` yet has no active or parked binding in
     * `executor.json` after a host restart.
     * - When the prior holder (`ticketMembers` / `lastMembers`) is still an eligible member of the pool, rebind it using
     *   the exact same `settled` predicate as upstream `Assignments.interrupted` (`report.state` in
     *   `waiting|ready|blocked|failed` with no delivery at or after `report.at`): settled assignments rebind as `parked`
     *   so their next report/ack succeeds; unsettled assignments rebind as `active` and feed upstream's
     *   `assignmentInterrupted` so restart recovery matches the kept-binding path.
     * - Otherwise (holder unknown, left the team, or excluded), record `deliveryFailed` and a host note so `ticketStage`
     *   and `retry` immediately reflect that the assignment has no live holder and can be retried.
     */
    private reconcileOrphanedRunningAssignments;
    /**
     * Retry a stalled open ticket. Besides upstream's failed/blocked/delivery-failed tickets, #1051 also transitions an
     * open ticket whose latest assignment is `running` yet has no active or parked binding in the executor into a retryable
     * state with a host note so `retry` never deadlocks on an unbound running assignment. A healthy `running` assignment
     * still bound to a seat keeps upstream's `notRetryable` refusal.
     */
    private explicitStoppedReasonFor;
    private orphanStopTarget;
    private orphanStopReady;
    private orphanStopCurrent;
    private orphanStopTick;
    /** #1330: the ticket a decision on this card would stop through the control action, for the face's stop authority check. */
    orphanStopTargetOf(id: string, how: unknown, option: unknown): string | undefined;
    private applyOrphanStop;
    stopTicket(ticketId: string, reason: string): Ticket;
    retryTicket(ticketId: string): Ticket;
    /**
     * #1265: take a person/blocked ticket off its seat and leave it blocked. The seat takes other work at once; the ticket is
     * dispatched anew, to whichever seat is free then, once a person answers it.
     */
    unbindBlocked(input: {
        readonly ticketId: unknown;
        readonly reason: unknown;
        readonly actor: string;
        readonly approval?: unknown;
    }): Record<string, unknown>;
    /** #1265: why this ticket cannot be unbound now, or undefined when it can (or already is). */
    private unbindRefusal;
    /** #1265: the person answered an unbound ticket: end the Assignment no seat holds and queue the next one. */
    private redispatchUnbound;
    /** #1265: the ticket a decision would unbind: a team card about a ticket, answered with the unbind option. */
    unbindTarget(id: string, how: unknown, option: unknown): string | undefined;
    /** Give a ticket to another member: one still waiting for its first, or one whose member reported it cannot go on (design D6, D7a). */
    assignTicket(ticketId: string, value: string): Record<string, unknown>;
    /**
     * #965 / #929: auditable pre-dispatch queue priority (`normal` | `priority`) and/or qualified seat designation.
     * Only applies before dispatch (pending assignment, never preempts running or in-flight cards), preserves member pool,
     * repository, credential-exclusion and capacity guards, persists state and audit entry atomically, and is idempotent.
     */
    scheduleTicket(input: {
        readonly ticketId: string;
        readonly priority?: unknown;
        readonly member?: unknown;
        readonly reason: unknown;
        readonly actor: string;
        readonly approval?: unknown;
    }): Record<string, unknown>;
    /**
     * #965 T08 Rule A: release an active execution slot after host-verifiable formal technical delivery (PR review/merge turn),
     * requiring exact `(ticketId, assignmentId, run)` binding, persisted same-run ready report + PR follow witness, and
     * fail-closed quietness (unknown turn state is refused). Keeps business ticket / PR follow / approvals open.
     */
    releaseDeliveredSlot(input: {
        readonly operationId: unknown;
        readonly ticketId: unknown;
        readonly assignmentId: unknown;
        readonly run: unknown;
        readonly reason: unknown;
        readonly actor: string;
        readonly approval?: unknown;
        readonly evidence: unknown;
    }): Record<string, unknown>;
    /**
     * #965 T08 Rule B: idempotently align every committed supersede record (`committed-pending-reconcile`) with the ticket
     * store before allowing scheduling to proceed. Returns `{ reconciled, pending }`.
     */
    reconcilePendingSupersedes(options?: {
        readonly launchPending?: boolean;
    }): {
        readonly reconciled: number;
        readonly pending: number;
    };
    /**
     * #965 T08 Rule B: owner-authorized supersede with a single authoritative commit point (`executor.json` record written
     * as `committed-pending-reconcile`) followed by idempotent forward alignment (`reconcilePendingSupersedes`). Pre-commit
     * failures preserve original state; post-commit alignment blocks all scheduling until converged to `completed`.
     */
    supersedeTicket(input: {
        readonly operationId: unknown;
        readonly oldTicketId: unknown;
        readonly oldRun: unknown;
        readonly newTicketId: unknown;
        readonly sharedRef: unknown;
        readonly reason: unknown;
        readonly actor: string;
        readonly approval?: unknown;
        readonly member?: unknown;
        readonly priority?: unknown;
    }): Record<string, unknown>;
    /** #1438: whether a member session is currently loaded (never wakes or loads a dormant session; remote members count as loaded). */
    private isMemberSessionLoaded;
    /** Whether a member has a runtime now: one that sleeps is counted as loaded elsewhere, since work wakes it, but it runs nothing. */
    private hasRuntime;
    /**
     * #1438: idempotently align every committed stale-assignment record (`committed-pending-reconcile`) with the ticket
     * store without ending the ticket or waking the member session.
     */
    reconcilePendingStaleAssignments(options?: {
        readonly launchPending?: boolean;
    }): {
        readonly reconciled: number;
        readonly pending: number;
        readonly unloadedMembers: readonly string[];
    };
    /**
     * #1438: owner-only action to end a running assignment whose bound member session is not loaded (dormant) or has been
     * silent past `STALE_ASSIGNMENT_SILENT_MINUTES` with no active turn. Never wakes or loads the member session, leaves the
     * ticket's own open/closed fate untouched, frees the execution slot, consumes the run, and writes an auditable record.
     */
    endStaleAssignment(input: {
        readonly operationId: unknown;
        readonly ticketId: unknown;
        readonly run: unknown;
        readonly reason: unknown;
        readonly endedReason?: unknown;
        readonly actor: string;
        readonly approval?: unknown;
        readonly force?: unknown;
    }): Record<string, unknown>;
    /** What a rule set holds now, in the shape a proposal for it takes. */
    private rulePatch;
    /** #967 G2/G3: whether structured consent is enabled for rules apply on this host. */
    get structuredConsentEnabled(): boolean;
    /** File a proposal: checked as a write would be, and nothing changes (design D8). */
    proposeRules(scope: RuleScope, by: string, value: unknown, reason: string): Record<string, unknown>;
    /** Apply a proposal once the person has spoken after it (design D9), or via structured consent (#967 G2/G3). */
    applyRules(scope: RuleScope, by: string, person: PersonMessage | undefined): Record<string, unknown>;
    /** File the person's own message as their request, once (design D12). */
    requestForPerson(person: PersonMessage): Record<string, unknown>;
    /** What an observer or a member filed that is still undecided or on an open ticket. */
    private proposerOpen;
    /** File an observer's own request (design D15). It reaches the router as any request does; the host only keeps a loop from flooding it. */
    requestForObserver(session: string, text: string): Record<string, unknown>;
    /**
     * #717: file a plain member's proposal of new work. It is an agent's request, as an observer's is: it reaches the router as a
     * candidate and the router alone accepts, attaches or ignores it and chooses who works it. It does not touch, end or widen
     * any ticket the member holds. An observer's goes on as its own (actor `observer:`); a local member of this team files as
     * `member:<session>`, a remote member's arrives from its host as `member:<ref>` (remoteEvent).
     * @param member - the calling local session, or a remote member's ref.
     * @param text - what needs doing and why.
     * @param remote - whether `member` is a remote member's ref its pinned host vouched for.
     * @returns the request, the same one for an identical open text, or why not.
     */
    requestForMember(member: string, text: string, remote?: boolean): Record<string, unknown>;
    /** One agent's request (D15–D17, #717): an identical open text returns the same request, and at most OBSERVER_OPEN_MAX stay open. */
    private fileProposal;
    /** #717, member host side: a served member's proposal goes to the team host it serves, signed, as its reports do. */
    forwardProposal(member: string, text: string): Promise<Record<string, unknown>>;
    /**
     * Stage a session's files for a card it raises (decision cards C8).
     * @param session - the proposing session, whose workspace relative paths are read from.
     * @param paths - the files; none is fine.
     * @returns the staged files, or why not.
     */
    stageCardFiles(session: string, paths: unknown): {
        ok: true;
        files: DecisionFile[];
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /** #971: whether `a2a_assistant_decision_propose` is offered to this session (personal-assistant seat + owner switch on). */
    assistantCardProposeOffered(session: string): boolean;
    /**
     * #971: raise a personal-assistant confirmation card (`source: 'assistant'`). Pushed to the market with
     * `proposer_kind: 'assistant'` and the seat's stable `seat_id` so the market routes it exclusively to the assigned
     * person and verifies `live.source === card.proposer_kind`. Stays outside team tickets and observer/auto-approve rules.
     */
    proposeAssistantDecision(by: string, question: string, spec: DecisionSpec, reason: string): Record<string, unknown>;
    /** Raise a card of the router's or an observer's own (decision cards C2, C8; #1125 supersede + ticket linkage). */
    proposeDecision(source: 'router' | 'observer', by: string, question: string, spec: DecisionSpec, reason?: string, files?: readonly DecisionFile[], options?: {
        readonly supersedes?: string;
        readonly relatedTicketId?: string;
    }): Record<string, unknown>;
    /**
     * #1125 S3: validate structured `decision_cards` passed on accept / attach / split.
     * Each entry must reference an existing team (`router` or `observer`) decision card in this team's DecisionBook.
     */
    validateDecisionCards(raw: unknown): {
        readonly ok: true;
        readonly ids: string[];
    } | {
        readonly ok: false;
        readonly code: 'decision_cards';
        readonly error: string;
    };
    /** #1125: match exact card ID token boundaries so short/unrelated substrings never trigger false notices. */
    private static cardIdMentioned;
    /**
     * #1125: push an idempotent, host-authored stop-hand/status note to every open ticket linked to `card`
     * (by explicit `relatedTicketId` or by citing `card.id` / an ancestor in its `supersedes` chain), and deliver
     * immediately to any actively running assignment so the holding executor seat sees it before its next action.
     */
    private notifyCardHolders;
    /** #1125 S2: parse the card IDs embedded in a host-authored `card-notice:*` input ID. */
    private static cardNoticeMeta;
    /** #1125 S2: whether `session` has acknowledged a host-authored `card-notice:*` input (persisted on the note or in-memory fallback). */
    private isCardNoticeAcked;
    /** #1125 S2: newest unacknowledged & still-readable decision card stop-hand notice on one ticket for `session`. */
    private pendingCardNoticeInTicket;
    /** #1125 S2: newest unacknowledged decision card stop-hand notice on one open ticket for `session`. */
    pendingCardNoticeForTicket(session: string, ticketId: string): {
        readonly ticketId: string;
        readonly noticeId: string;
        readonly cardId: string;
        readonly notice: string;
    } | undefined;
    /** #1125 S2: newest unacknowledged decision card stop-hand notice across open tickets currently held by `session` (zero-copy scan). */
    pendingCardNoticeOf(session: string): {
        readonly ticketId: string;
        readonly noticeId: string;
        readonly cardId: string;
        readonly notice: string;
    } | undefined;
    /** #1125 S2: mark matching `card-notice:*` inputs acknowledged once `session` reads `cardId` via `a2a_ticket_read kind=card`, persisting on the ticket so restarts do not re-lock. */
    private acknowledgeCardNoticesForRead;
    /**
     * #1125: read-only decision card status lookup by card ID (`decided` option, `supersededBy`, `withdrawn`).
     * Router and observers may read any card in this team's book; regular members may read team (`router`/`observer`)
     * decision cards and `ticket`/`outbound` cards bound to their own tickets (never another seat's ticket/outbound card
     * or sensitive host-policy cards).
     */
    decisionCardStatus(session: string, rawCardId: unknown): Record<string, unknown>;
    /**
     * #1049: write a ticket note through the engine and stamp its author in the same unit of work. Delivery to the member runs
     * in a microtask after this returns, so the member never reads the note unstamped. The author is the caller's role, set by
     * the host at the write site; nothing in the note's text can choose it.
     * @param author - owner, delegate (#1248), observer, router or host.
     * @throws what the engine throws: an unknown or ended ticket.
     */
    noteAs(ticketId: string, text: string, author: NoteAuthor): Ticket;
    /**
     * R7b: the observer leaves a note on one of this team's open tickets. It reaches the member holding it as a fact that
     * grants nothing, like the router's notes; it cannot change, stop or reassign the ticket. A note carrying a question's
     * `[提问 <ticket>]` token handles that question, and starts the no-loop hour on the ticket.
     */
    observerNote(session: string, ticketId: string, text: string): Record<string, unknown>;
    /** R7b: questions the observer did not settle go on to the person by the existing route. */
    private questionTick;
    /**
     * Observer phase 1 (workbench-market 18 #883): what the observer reads of the same host's prompt-template plugin —
     * the card library, one session's own templates, and the intervention log (digests, never text). The plugin's
     * read-only routes are the source in phase 1. A host without the plugin, or with one older than 0.16 (schema 9),
     * answers `available: false` with why, never an error that stops the observer.
     */
    promptTemplates(kind: 'library' | 'templates' | 'interventions', q?: {
        session_id?: string;
        since?: string;
        source?: string;
        limit?: number;
    }): Promise<Record<string, unknown>>;
    /**
     * Observer phase 2 (T5-A): the observer casts one card into one of its own team's sessions, through the same host's
     * prompt-template plugin. The plugin only recognizes the caller as this a2a plugin, so who may cast is checked here:
     * the team's observer (by the session calling, never a parameter), into a session of this team other than itself, while
     * the owner has turned observerCast on. The target is woken so the card goes in at its next step.
     */
    castCard(observer: string, input: {
        session_id?: unknown;
        template_id?: unknown;
        reason?: unknown;
        basis?: unknown;
        mode?: unknown;
        when?: unknown;
        then?: unknown;
        expires_hours?: unknown;
    }, release?: string): Record<string, unknown>;
    /** Before a cast runs: load its target when it sleeps. A queued card waits for the target's next turn; a release casts later, and that wakes a seat that sleeps. */
    awakenForCast(observer: string, input: Parameters<SuperagentHost['castCard']>[1]): Promise<void>;
    /** #902 review (#910 B1): the cast modes the plugin declares; an older plugin declares none, so only insert. */
    private castModes;
    /** The label a cast of this team carries in the plugin's queue and intervention log; undefined when the plugin keeps none. */
    private castOrigin;
    /**
     * #911 review: withdraw this team's waiting casts and armed releases for the given sessions (the owner turned casting
     * off for them). Rows of other teams and rows from before origins are left alone; the owner withdraws those by hand.
     */
    private withdrawCastsFor;
    /** The prefix of every origin this team writes: the plugin, the team (its canvas), then the fields. */
    private castTeamPrefix;
    /**
     * #902 S4: the team page's 待投卡 group: the switches, the members the owner turned casting off for, the casts still
     * waiting and the armed releases (no card text). Never throws: a fault reads as unavailable.
     */
    private castsView;
    /** Who may cast what into whom (shared by casting now and arming a release). */
    private castCheck;
    /**
     * #902 S3: arm a release — the cast waits here (not in the plugin) until its condition holds, then goes in the `then`
     * way through castCard, with every check and limit of a cast made at that moment. Conditions: `ticket:<id> <stage>`
     * (the ticket reaches person, person:<action>, working, idle or ended), `idle:<minutes>` (the target stays idle that
     * long, 10..1440), `at:<ISO time>` (5 minutes to 7 days ahead). It expires after expires_hours (default 24, at most 168).
     */
    private armRelease;
    /** #902 S3: a release condition, normalized; or the refusal. */
    private releaseWhen;
    /**
     * #902 S3: the release look, once a minute. An armed release whose condition holds goes in once, through castCard (so
     * the switch, the team, the card and the limits are checked again now); one past its time expires. A release whose
     * cast is refused ends failed, with the refusal kept, and is not tried again.
     */
    releaseTick(): void;
    /** The plugin queue row a release produced (its id), none (undefined), or 'unknown' when the plugin keeps no origin. */
    private releaseRow;
    private releaseRowExact;
    /** #902 S3: the team's releases (armed and the latest ended), in observer-releases.json. */
    private releasesPath;
    private releases;
    /** @returns whether the releases reached the disk. */
    private saveReleases;
    /**
     * #902 S1: a cast's basis — `ticket:<id>` (a ticket of this team, named by its id or an unambiguous prefix of at least 8
     * characters), `event:<id>`, or `none: <one sentence>`; one line, at most 200 characters. Returns the normalized basis,
     * or the refusal.
     */
    private castBasis;
    /** #902 S2: the observer's own cards of this team, by template id: who each is for, its scene and what it came from. */
    private observerCardsPath;
    private observerCards;
    /** @returns whether the cards reached the disk (#908 review: a failed write is reported, never taken as saved). */
    private saveObserverCards;
    /**
     * #902 S2: the observer writes its own cards — ordinary session templates of its own session, through the same host's
     * prompt-template plugin (#87+) — each for named members of this team (or the whole team), with a one-line scene and,
     * optionally, the library card it came from. Off unless the owner turns on observerCardDraft; at most
     * OBSERVER_CARDS_MAX per team. Actions: list (default), create, update (id), delete (id).
     */
    cardDraft(observer: string, input: {
        action?: unknown;
        id?: unknown;
        name?: unknown;
        content?: unknown;
        for?: unknown;
        scene?: unknown;
        from?: unknown;
    }): Record<string, unknown>;
    /**
     * #902 S1: the observer reads or withdraws cards queued for its own team's sessions, through the same host's
     * prompt-template plugin (0.23.1+). Another team's or session's rows are never shown or touched.
     */
    cardQueue(observer: string, input: {
        action?: unknown;
        session_id?: unknown;
        id?: unknown;
        state?: unknown;
    }): Record<string, unknown>;
    /**
     * #902 S4: the same list and withdraw for the owner's team page (the face checks the owner's browser proof): what waits
     * in the plugin's queue for this team's sessions, and this team's releases.
     */
    ownerCastQueue(input: {
        action?: unknown;
        session_id?: unknown;
        id?: unknown;
        state?: unknown;
    }): Record<string, unknown>;
    /**
     * #907 review B2: rows are attributed by the origin each cast carried (this team's prefix, the observer, the requested
     * mode, the release), not by who the target is now. A row of another team is never shown or touched, even for a
     * session both teams share. A row cast before origins (`legacy: true`) is shown for this team's sessions, and only the
     * owner withdraws it. The observer withdraws only what it cast itself; the owner, anything of this team. No row shows
     * the observer's session id: the observer sees `mine`.
     */
    private castQueueView;
    /** #764 review: the per-target cast limits, kept in the team's observer-casts.json. */
    private castLimitsPath;
    private castLimits;
    /** @returns whether the limits reached the disk. */
    private saveCastLimits;
    /** R7b: what the observer holds now (for the team state). */
    observerQuestions(): {
        pending: string[];
        handled: string[];
    };
    /**
     * A ready report from a member that has ygl-trees but names nothing it wrote there is sent back once (design Y2): the
     * second ready goes through, so a ticket with nothing worth keeping is never held.
     * @returns the refusal, or undefined to take the report.
     */
    yglReadyRefusal(member: string, ticketId: string, state: string, ids: readonly string[]): {
        ok: false;
        code: string;
        error: string;
    } | undefined;
    /** The team page's 搜索 (host/search.ts): this team's records only (including decision cards & supersede lineage, #1125). */
    search(query: string): Record<string, unknown>;
    /**
     * The logins with push access to the team's GitHub repositories, for the owner to add to allowed.github (design
     * github-issues G6). The caller saves them, so the write goes through settings like any other.
     * @returns the logins to add, or why not.
     */
    githubCollaborators(): Promise<{
        ok: true;
        logins: string[];
    } | {
        ok: false;
        code: string;
        error: string;
    }>;
    /** Tools the owner granted the team for this session's role (design tool-requests T1). */
    grantedTools(session: string): readonly string[];
    /**
     * A grantable tool was refused to a team session: ask the owner with a P0 card, once per role and tool (T3). A tool the
     * owner declined is not asked about again within a day.
     * @returns what the refusal should add, for the session to read.
     */
    /** Design outbound-requests O1, O2: a team session asks for a message to another team on a ticket; a P0 card decides it. */
    requestOutbound(session: string, ask: OutboundAsk): Promise<Record<string, unknown>>;
    /** Validate retained server-owned approval, not recovery-call text or a member's assertion. */
    private outboundApproval;
    prepareNarrowOutbound(card: string, task: string, receiver: {
        home: string;
        key: string;
        session: string;
    }, reconciliation: string): Promise<Record<string, unknown>>;
    runNarrowOutbound(card: string, task: string, permit: unknown, send: boolean): Promise<Record<string, unknown>>;
    /** Only invoked by the browser-owner face; this does not expand any model role's tools. */
    recoverOutbound(card: string, task: string, retry: boolean): Promise<Record<string, unknown>>;
    /** Design outbound-requests O3: an approver the owner named decides an outbound card it did not raise, with a reason. */
    approverDecide(session: string, id: string, option: unknown, reason: unknown): Record<string, unknown>;
    private readonly peerChannels;
    private readonly servedPeerGrants;
    private peerTeam;
    private resolvePeer;
    private peerRemote;
    private syncPeerBindings;
    private peerAssignment;
    private peerTargetCurrent;
    proposePeerChannel(sender: string, ticketId: string, to: string, reason: string): Promise<Record<string, unknown>>;
    private postPeerMember;
    private forwardPeerChannel;
    private refreshPeerTool;
    checkPeerDecision(id: string, option: unknown): Promise<boolean>;
    private issuePeerGrant;
    private eligiblePeerGrants;
    peerGrantViews(sender: string): readonly PeerGrantView[];
    refreshPeerGrants(sender: string): Promise<readonly PeerGrantView[]>;
    peerChannelAdmin(by: string | undefined, op: unknown, id: unknown, reason?: unknown): Record<string, unknown>;
    teamMessage(sender: string, raw: unknown, reconcile?: boolean, memberBinding?: string): Promise<Record<string, unknown>>;
    private reconcileRemotePeer;
    peerRemoteOperation(op: string, handle: string, key: string, raw: unknown): Promise<Record<string, unknown>>;
    peerMemberDelivery(op: unknown, member: unknown, signerKey: string, team: unknown, raw: unknown, awake?: boolean): Promise<Record<string, unknown>>;
    private observerTargetAvailable;
    /** Exact local member identities only; display names and remote handles never grant approval. */
    isDecisionApprover(session: string): boolean;
    private observerCheck;
    observerDecisionCards(session: string): Record<string, unknown>;
    observerOrApproverDecide(session: string, id: string, generation: unknown, option: unknown, reason: unknown): Record<string, unknown>;
    private ticketObserverReceipt;
    private advanceObserverDecision;
    private applyObserverDecision;
    private tellObserverRecipient;
    /**
     * #931 A (design §5): whoever received the observer's decision learns that the owner corrected it. A member's question
     * whose ticket is still open gets one host note on that ticket, delivered as any later input is; a router or an observer
     * is woken to read its receipt. A decision that never reached anyone has nobody to tell.
     */
    private tellObserverCorrection;
    observerDecisionReceipts(session: string, ticketId?: string): Record<string, unknown>;
    /** Retire ticket-bound cards from owner views, while keeping their durable decisions for audit and receipts. */
    private decisionTicketOpen;
    /** Separate owner history from pending cards, and omit stored internal command bindings. */
    observerDecisionBoard(): Array<Record<string, unknown>>;
    /** Browser owner only. Recording a correction never invokes the selected action. */
    ownerObserverDecision(id: string, how: 'observer-correct' | 'credential-control', generation: unknown, option: unknown, reason: unknown): Record<string, unknown>;
    requestTool(session: string, role: Role, name: string, why?: string): string;
    /** Apply an approved tool request: the tool joins the team's grants for that role, and the sessions' lists update now. */
    private grantTool;
    /** A file on one of the cards, for the owner to download (C8). */
    isPeerChannelCard(id: string): boolean;
    /** #903 P0 card: whether this is a blueprint card (the decision face then takes the browser owner's proof alone, no delegate). */
    isBlueprintCard(id: string): boolean;
    /** #903 P0 card: raise the card of one reviewed blueprint on this team, P0 and with no recommendation; its id. */
    proposeBlueprintCard(blueprint: string, question: string, reason: string): string | undefined;
    /**
     * #903 P0 card: a new review superseded this card, so take that one card (and no other) off the owner's desk. Only an
     * undecided blueprint card is taken back; a decided, already taken back or other-source card is left alone.
     * @returns whether a card was taken back.
     */
    withdrawBlueprintCard(card: string): boolean;
    /**
     * #903 P1: the blueprint was withdrawn, so take its undecided cards off the owner's desk. Every open blueprint card of
     * that blueprint is taken back, not the first one found; a card that was already decided, or already taken back, is
     * left alone. Returns how many cards were taken back.
     */
    voidBlueprintCard(blueprint: string): number;
    decisionFile(cardId: string, sha256: string): DecisionFile | undefined;
    /** The cards waiting for the owner: those raised on their own, and every open question on a ticket. */
    decisionCards(): Array<StoredCard & {
        readonly title?: string;
    }>;
    /** #929 / #951 S1b: the live ticket question generation bound to a waiting decision card, if any. */
    questionVersionOfCard(card: Pick<StoredCard, 'id' | 'ticketId' | 'observerBinding' | 'autoApproved'>): string | undefined;
    private discardPendingFiles;
    /** #929 / #951 S1b: deterministic ticket-note id/parser for a committed owner withdrawal of one exact `(cardId, version)`. */
    private withdrawNoticeId;
    private findPersistedWithdrawal;
    /** #929 / #951 S1b: committed ticket answers whose attachment grant reconciliation is blocked pending target verification. */
    private readonly pendingAttachmentReconciles;
    pendingAttachmentReconcilesView(): ReadonlyArray<{
        readonly ticketId: string;
        readonly cardId: string;
        readonly questionVersion?: string;
        readonly originalCanvas?: string;
        readonly currentCanvas: string;
        readonly reason: string;
    }>;
    /** #929 / #951 S1b: locate a durably committed ticket answer trigger bound to one exact `(cardId, questionVersion)`. */
    private findCommittedTicketAnswer;
    /** #929 / #951 S1b: idempotently complete post-commit canvas grants & decision-book persistence for a committed ticket answer, strictly pinned to the original commit-time grant target. */
    private reconcileCommittedTicketAnswer;
    /** #929 / #951 S1b: boot-time best-effort forward reconciliation for any interrupted post-commit ticket answers. */
    private reconcileCommittedTicketAnswers;
    /**
     * The owner decides a card (decision cards C3, C4).
     * @param id - the card.
     * @param how - `approve` takes the recommendation (P2 and P3 only); `choose` names an option, or writes a decision in `note`.
     * @param option - the option chosen.
     * @param note - the owner's words, added to the decision or standing as it.
     * @returns what was filed, or why not.
     */
    decide(id: string, how: unknown, option?: unknown, note?: unknown, files?: unknown, peerOwner?: boolean, expectedQuestionVersion?: string, proxy?: OwnerProxy): Record<string, unknown>;
    /** Shared owner-choice validation; an explicit ticket answer can name its still-open, observer-held card. */
    private decideCard;
    /**
     * #929 / #951 S1b: the owner withdraws a waiting decision card with an explicit reason.
     * Transitions the card to `withdrawn` (never granting tools/outbound/peer-channel permissions), atomically clears
     * same-generation ticket attention and writes a deterministic owner withdrawal note for delivery to the ticket holder,
     * releases withdraw reservations when ticket persistence fails before commit, never reports success when either ticket
     * or decision persistence fails, and supports idempotent retry recovery bound to the exact `(cardId, questionVersion)`.
     */
    private withdrawCard;
    /**
     * #934: a card that is no longer waiting, and where it went: its decision (when, by whom, its first line), or the stage of
     * the ticket it was asked on. Nothing changes; the answer only tells the decider what to look at instead.
     */
    private staleDecision;
    /** Recent inferred candidates and what became of them, for improving the rules (design D13). */
    recentDecisions(limit?: number): Array<Record<string, unknown>>;
    /** Forward a member's rule change to the team host it serves. */
    forwardRules(member: string, op: 'rules-propose' | 'rules-apply', body: Record<string, unknown>): Promise<Record<string, unknown>>;
    /** The repositories the team's members work in, each with its members (settings `repos`). */
    teamRepos(): Map<string, string[]>;
    /**
     * Design v5 R3/R4: why a member may not be added to a canvas, if it may not. The team's canvas takes no CLI handle (a
     * handle is a requester, not a worker), no session that serves another team host, and only local sessions on the member
     * preset; any other canvas takes no session that holds a role in this team.
     */
    canvasMemberRefusal(canvas: string, member: string, presetOf?: (id: string) => string | undefined): string | undefined;
    /** One session's model pick, by role. */
    private modelPickFor;
    /** The last model selection per session, for the team page (review of #566). */
    private readonly modelResults;
    /** #1019: flush any pending workbench replies queued for one newly loaded local session. */
    private flushWorkbenchRepliesFor;
    /** #1019: catch up a just-loaded local team session (model choice and any queued replies waiting for it). */
    onSessionLoaded(session: string): void;
    /** Put one local team session's model choice through (owner 2026-11-10): what a just-loaded session catches up with. */
    applyModelFor(session: string): void;
    /** Put the team's model choices on its local sessions (owner 2026-11-10): unset leaves a session alone; a failure is logged, never blocks. Never throws: start() may call this while the plugin's apply() still runs. */
    applyModels(): void;
    /**
     * Design v5: the bound canvas changed (a member added, removed, suspended, or the canvas gone). The pool is read from
     * the canvas, so a new member is simply free; a member that left while it ran a ticket loses that Assignment — the
     * ticket gets a new one on another member (owner ruling Q2: stop and requeue), and the member is told to stop.
     */
    poolChanged(): void;
    /** Owner control: serve a team host (its key pinned from a linked peer's signed card) with these local sessions. */
    serveTeam(team: {
        url: string;
        key: string;
        canvas?: string;
    } | undefined, members: readonly string[], sessionValid: (id: string) => boolean, presetOf?: (id: string) => string | undefined): {
        ok: boolean;
        error?: string;
    };
    private writeSettings;
    /**
     * A member's report (upstream orchestrator_report) on the ticket bound to it. The router hears it in its own session,
     * so it can hand a ready result or a question to the person (superagent_reply).
     */
    report(member: string, { decision, deliverable, deliveryEvidence, ...report }: {
        state: ReportState;
        summary: string;
        question?: string | null;
        answers?: string;
        deliverable?: unknown;
        deliveryEvidence?: {
            readonly head?: string;
            readonly base?: string;
            readonly tree?: string;
            readonly verdict?: string;
        };
        decision?: DecisionSpec & {
            files?: readonly DecisionFile[];
        };
    }, ticketId?: string, pullRequest?: string, run?: string): {
        ok: true;
        ticketId: string;
        stage: unknown;
        deliverable?: DeliverableRow;
        deliveryUnconfirmed?: true;
        deliveryPending?: true;
        stale?: true;
        reconciled?: true;
    } | {
        ok: false;
        code: string;
        error: string;
        ticketId?: string;
        cardId?: string;
        notice?: string;
    };
    /** Existing router result permission, narrowed further for the approved split integration action. */
    integrateDeliveryResult(session: string, root: string, value: unknown, text: string): Record<string, unknown>;
    /** What the router is told of its integration: the root's row, or why there is none yet. */
    private integrationAnswer;
    private successfulDeliverySplit;
    private deliveryResultSettled;
    private acceptedDeliveryGroup;
    private deliverySplitVersion;
    private integrationReply;
    private integrationDelivered;
    integrationProblem(root: string): string | undefined;
    private acceptedIntegration;
    /**
     * #1510 item 3: a completed split whose parts' declarations differ, that the router can still integrate (what
     * `integrateDeliveryResult` takes): no integration yet, its formal result not settled, its parts' declarations the accepted
     * group. Team health lists each such split as `deliverable-conflict`, and a full ledger counts it as the router's (review
     * of #1546, round two, S1). Throws when the split's ancestry cannot be read.
     */
    private integrableConflict;
    /** #1542: what fills a full delivery ledger, counted by who settles it (review of #1546, S1). */
    private fullLedgerText;
    private recoverDeliveries;
    private deliveryArtifacts;
    private deliveryTeam;
    private deliveryLabel;
    deliverableRows(): Array<DeliverableRow & {
        displayId: string;
    }>;
    scoreDeliverable(proof: unknown, id: string, score: unknown, reason: unknown, feedback: unknown): Record<string, unknown>;
    skipDeliverable(proof: unknown, id: string, reason: unknown, feedback?: unknown): Record<string, unknown>;
    private deliveryRoot;
    private deliveryMetadata;
    /** Design D1: the ticket follows the pull request its member named, so `ready` ends it only when that pull request ends. */
    private followPullRequest;
    /** A report named a ticket this member does not hold: refused and counted, naming the ones it does. */
    private notYours;
    /**
     * #125 S7 (owner ruling 2026-12-14): a session's formal `[A2A receipt]` to another session never settles off-chain.
     * The team router carries it instead, as a note that settles nothing: the router hands a result or a question to the
     * person from its own session, and the dispatcher's owed row stays owed until the router's receipt channel answers it.
     * A member session may relay only its own text; a session outside the team gets the same refusal as the route it
     * replaced. Nothing is written when the router cannot be reached — the caller is told why.
     */
    relaySessionReceipt(session: string, requester: string, text: string): {
        ok: true;
        delivered: true;
    } | {
        ok: false;
        code: 'router-unavailable' | 'router-acceptance-unknown' | 'not-team-session';
        error: string;
    };
    /** The router hears a report in its own session, so it can hand a result or a question to the person. */
    private relayReport;
    /** The team's A2A address: requests to it are Triggers, so they take no target queue slot. */
    get a2aAddress(): string | undefined;
    /** Whether an approved outbound card is being sent to `target` right now (its decision is the sender scope then). */
    outboundAuthorizes(target: string): boolean;
    /** superagent-root-team S5: whether `target` is one of this root's child teams (its address, with or without `@<fp8>`). */
    childAuthorizes(target: string): boolean;
    /** S5: the root team identities this team takes requests from (on its bot list, with the root rule). */
    admittedRoots(): string[];
    /** #1019: the requesting member or observer session behind a workbench Trigger, if any. */
    private workbenchProposerOfTrigger;
    /** #1019: resolve the requesting member or observer session for a workbench Outbox message. */
    private workbenchProposerOf;
    /** #1019: format a workbench thread reply/receipt for delivery to the requesting member or observer session. */
    private formatWorkbenchProposerReply;
    /**
     * #1019: deliver one pending workbench reply/receipt to its requesting member (local or remote) or observer session.
     * Leaves status `pending` when unloaded or delivery fails, and marks `sent` only after real delivery succeeds.
     */
    private deliverWorkbenchProposerReply;
    /** #1252: record a handed-over reply as sent; a failed write is retried on a later pass without handing it over again. */
    private recordReplySent;
    /**
     * #1019: ended tickets originating from a member or observer workbench request get a closeout receipt on their thread
     * (queued in Outbox and delivered to the requesting session) if no result reply went out in time.
     */
    private receiptEndedWorkbenchRequests;
    /** Send pending Channel messages (workbench proposer replies, a2a, github); failed sends stay pending for retry. */
    private flushOutbox;
    /**
     * A person asks for a fresh judgement of a stored message (upstream `Engine.reevaluate`, "a person's replay"). An A2A
     * message whose sender already has its formal outcome is refused: its task is settled, and a later decision could not be
     * its outcome — the sender sends it again (design: superagent-reevaluate-note D1). A split's part request is refused
     * too (`splitPart`, #1519): it is the host's copy of a request that already has its ticket, the split's parent. A part
     * is not judged on its own: the refusal names the ticket where its work is, its own once the split went through, else
     * the parent.
     * @param triggerId - the message's trigger id.
     * @returns queued false while an Eval still holds it.
     */
    reevaluate(triggerId: string): {
        ok: true;
        queued: boolean;
    } | {
        ok: false;
        code: string;
        error: string;
    };
    /**
     * #1519: the request a split's part request was cloned from, the origin of its parent ticket (S2); undefined for any other
     * trigger, and for a part whose parent ticket has left the team state. Only {@link splitParent} writes `splitOf`: a
     * message's `meta` is the host's, not its sender's. The gate asks it about the non-human triggers it judges from neither
     * an observer nor a member, so any other trigger is answered without a copy.
     */
    private splitOriginOf;
    /**
     * #1519, the upgrade case: a host before #1522 could raise a `sender` card for a split's part request. Such a card holds
     * its sender's one waiting card, so the sender's next message is refused without one; on a host before #1526, taking it
     * queued the part request into an Eval that never ended. Take it back: a part request is the host's copy of the request,
     * and its split decides it.
     */
    private withdrawPartSenderCards;
    /** Design M12: the owner's choice on a message's `sender` card: waiting, taken (either way) or declined; undefined with no card. */
    senderChoice(triggerId: string): 'hold' | 'taken' | 'declined' | undefined;
    /**
     * Design M12: a message the gate refused only for its sender not being on the bot list waits on a `sender` card for the
     * owner, within limits: one waiting card per sender, {@link SENDER_CARDS_MAX} at a time, a message at most a day old.
     * @returns the message's state; `listed` (its sender has been put on the list since it was refused), `busy` (its sender
     * already has a card waiting) or `full` (too many wait) when it gets no card for that, so its refusal can say so;
     * undefined when it is not held for another reason (refused as before).
     */
    senderHold(triggerId: string): 'hold' | 'taken' | 'declined' | 'listed' | 'busy' | 'full' | undefined;
    /** Staffing changes (S1a): one confirmation card on this team for a change; its id. */
    proposeStaffingCard(changeId: string, question: string, reason: string, level: 'P0' | 'P1'): string | undefined;
    /** Take back one undecided confirmation card of a change: it is covered, or the change is over. */
    withdrawStaffingCard(cardId: string): void;
    /** The router decided (a routing call): its turns work again, and a failure it had is over. */
    routerDecided(): void;
    /** One pass: expire or start due Evals, then deliver what waits for the router. */
    /** When the team's MCP tool lists were last read (0: read on the next pass). */
    private mcpReadAt;
    private mcpReading;
    /** Read the MCP servers' tool lists: on the first pass, after a settings save, and every 5 minutes while one is not ready. */
    private readMcpTools;
    /** Consume only the answered version, using the same unsent-reply withdrawal as the engine. Call inside a state transaction. */
    private consumeAnsweredQuestion;
    /** Recover old owner answers that reached their ticket but left that same question waiting. */
    private reconcileAnsweredQuestions;
    /** One pass, timed (#1164): a slow one is logged. What the pass does is {@link runPass}; what one that failed left is the next one's. */
    pass(): void;
    private runPass;
    /**
     * Whether `task` is an A2A request a still-open ticket was accepted from and no member report on the ticket is ready yet
     * (the A2A Source then sends a reply on it as a follow-up and keeps the formal receipt for the result).
     */
    private resultPending;
    private flushCandidates;
    /**
     * A refusal at the team's edge, by its rule: an A2A route to or from a role session, a role session's tool call outside
     * its list, a host-to-host request whose signer is not the pinned key. Counted for this process (the acceptance and the
     * workbench read them); the latest ones are kept with who and what.
     */
    /**
     * A tool call named an id that does not exist. It stays refused and nothing changes; it is counted, and the text names
     * what is waiting so the caller can retry. A long id is easy to miscopy, and "unknown" alone left the router repeating it.
     */
    wrongId(kind: 'trigger' | 'ticket', given: string): string;
    /**
     * The credential-access audit (local market trial, 2026-11-11): a team session's tool call that touches credential
     * files, an Authorization header or another session's files is recorded — the kinds, the tool, a redacted preview,
     * never what was read. #895 (owner ruling 2026-11-26): only a call that really reads, sends or copies a protected file,
     * makes a request with an Authorization or x-api-key header, or reads another session's credential files also gives the
     * owner a P1 card, at most one per session and kind every 10 minutes; a name that only appears in a search term or a
     * description is recorded and nothing more, and a write or an edit with a target is judged by that target alone (#1474).
     * It does not block: a team session's sandbox limits writes, not reads, and the boundary is the owner's to set.
     * A call a `run_code` program dispatches (`rootRef`, the program's call id) counts once with the program's own call
     * (#1474): when the command or file it names is spelled out in the program and that call's card already covers what it
     * touches, it is recorded against that card and raises nothing, unless the owner chose「停掉」on either card.
     * @returns the kinds recorded, whether or not a card was raised.
     */
    auditCall(session: string, role: string, tool: string, args: unknown, opts?: {
        readonly executorSession?: string;
        readonly traceRef?: string;
        readonly rootRef?: string;
    }): CredentialKind[];
    /**
     * #1474: whether a credential source's card still takes that source's accesses: it is there, neither withdrawn nor
     * superseded nor the full card, and open or closed as「知道了」, by the owner in person or by the host on the timeout. An
     * observer's or a delegate's「知道了」is not the owner's and takes nothing more: what the card takes is in its words, and
     * an observer is shown its question, options and preview, not its words (review of #1511, S1).
     */
    private sourceCardTakes;
    /** The option the owner chose on a card, once it is decided. */
    private credentialChoice;
    /** Refresh insertion order on write so eviction drops the least-recently-written entry first (按最近写入淘汰). */
    private setBoundedMap;
    /**
     * #990: sweep provably-dead entries from the in-memory credential-audit dedup collections and enforce
     * {@link CREDENTIAL_DEDUP_MAX} (and {@link CREDENTIAL_REMIND_GUARD_MAX} on the separate cooldown map) by
     * least-recently-written order (按最近写入淘汰) so long-running member sessions stay bounded without losing active
     * dedup windows or user-visible history.
     */
    private pruneCredentialDedup;
    /**
     * The one card that stands for a session's accesses while its open credential cards are at the limit, found by the
     * session and not by its words, and keeping those accesses. A level above the others, the browser owner's alone to
     * decide: it is neither closed on the timeout nor answered by an observer or a delegate.
     */
    private credentialFullCard;
    /** Whether this is a credential summary card: the decision face then takes the browser owner's proof alone. */
    isCredentialFullCard(id: string): boolean;
    /**
     * Ticket 4351d67f: what the owner's own choice on a credential-access card does. 「停掉这个会话的工单」 stops each open
     * ticket that session holds and files it back to the router to give to another member; 「在团队设置里禁用这个工具」
     * adds the tool that touched the credentials to the team's blockedTools. Nothing here runs on a timeout or for an agent.
     */
    /** Ticket 269f287e: whether the owner took this ticket's work off this member on a credential-access card. */
    excludedFrom(ticketId: string, member: string): boolean;
    /**
     * Ticket 269f287e: whether a ticket is this session's to stop. Its binding decides when it has one (the named record can
     * still name a session the work never went to); a ticket not bound yet is the session's when it is named to it.
     */
    private heldBy;
    /** #825 review: the sessions a ticket must not go to: those a credential card took the same work off. */
    private credentialExcluded;
    private credentialAction;
    /**
     * Owner 2026-11-23: a credential-access audit card nobody decided within the team's credentialAckMinutes (default 15,
     * 0 off) is closed as 「知道了」, its only option without a side effect. No other card kind, no other option. The card
     * keeps an audit record and stays on the panel for a day, marked as closed on a timeout, so the owner may decide again.
     */
    ackCredentialCards(): number;
    /**
     * #888 D5 (phase one: router and observer cards). On the owner's setting, an eligible card nobody decided gets its
     * recommendation taken: the record first, then the decision, then a host note to the proposer. It is not a workbench
     * trigger and passes no engine gate, so it is never the owner's explicit word and opens no ticket. Runs only while not
     * paused (pass() returns before it). Unfinished ones from before a restart are finished with the same delivery id.
     */
    autoApproveCards(): number;
    /** #888 D5 phase two: the open ticket a ticket card still belongs to, when its question is the one the card asks and no person is waited on. */
    private autoTicketTarget;
    /**
     * #888 D5 phase two: the decision reaches the ticket as a host note, written together with clearing its question, and only
     * then is the delivery marked done. The note carries the delivery id, so a restart in between finds it and does not write a
     * second one; a ticket that no longer waits on this question gets nothing.
     */
    private applyAutoTicket;
    /** #888 D5: the host note to the proposer; marked delivered only once it reached the session. */
    private tellAutoApproved;
    noteRefusal(rule: string, detail?: {
        caller?: string;
        target?: string;
    }): void;
    /**
     * The settings with the pool derived from the bound canvas (design v5): the router comes out of the canvas's local
     * sessions, the rest are the members, and the canvas's remote slots are the remote members. Unbound, or bound to a
     * canvas that is gone: no members.
     */
    get settings(): TeamSettings;
    private derive;
    /** Whether the team is bound to a canvas team that exists here (v5 acceptance F1/F3: otherwise nothing is protected or moved). */
    private teamBound;
    /** v5 acceptance F4: why sessions this host serves another team with cannot take work, if one cannot (wrong preset). */
    servesProblem(): string | undefined;
    /** Why the team cannot run its canvas as bound, if it cannot (the workbench's 待你处理 shows it). */
    canvasProblem(stored?: TeamSettings): string | undefined;
    get routerSession(): string | undefined;
    /** Owner control: replace the team settings; a Policy version change is reported to the engine as upstream does. */
    /**
     * superagent-root-team R7: a root team on this instance sends this team requests from its A2A identity. The identity
     * goes on the bot list and a rule takes its requests, as the owner would set them for the market; recorded as the
     * root's change. Nothing changes when both are there already.
     */
    admitRequester(handle: string): void;
    /** A root team: each child team on this instance admits this root's identity (R7, same owner). */
    private admitChildren;
    saveSettings(raw: unknown, sessionValid: (id: string) => boolean, presetOf?: (id: string) => string | undefined, by?: string): {
        ok: true;
        settings: TeamSettings;
        castOff?: {
            withdrawn: number;
            notWithdrawn: string[];
            releasesWithdrawn: number;
            releasesSaved: boolean;
        };
        unresolved?: readonly UnresolvedExtraTool[];
    } | {
        ok: false;
        error: string;
    };
    /**
     * The owner answers a question on a ticket that did not start in the workbench: its requester is an agent, so nobody else
     * can (definition 找人: a question reaches a person). The answer is the owner's message on a new workbench Thread, routed
     * straight to the ticket as the router's attach does.
     *
     * #929 gap 1: a question that is a card with options names its card (`card`, `options`) when it needs input, and `option`
     * answers it by the option's text, id (o2) or number (2) with the text as its words, exactly as deciding the card does; a
     * ticket with no open question takes the owner's note for its holder instead of a refusal.
     * @param option - an option of the ticket's question card, when the answer picks one.
     * @param proxy - #1248: the owner delegate the request was proven with; absent when the browser owner sent it.
     */
    answer(ticketId: string, text: string, option?: string, files?: unknown, expectedQuestionVersion?: string, proxy?: OwnerProxy): Record<string, unknown>;
    /**
     * The owner's words as a message on a new workbench Thread, attached to the ticket in one step so the router never gets it
     * as a candidate. #929: deciding the ticket's question card calls this, not `answer`, which refuses an unfilled card.
     */
    private attachAnswer;
    /** #1270: an ended ticket that resumed says why on itself, so a shared Thread's doing is visible. */
    private noteReopened;
    /** The workbench Source: the owner's message, as one Trigger on a new Thread or on the Thread it continues. */
    request(text: string, thread?: string, via?: WorkbenchVia, meta?: Record<string, unknown>): {
        ok: true;
        result: ReceiveResult;
        triggerId: string;
        thread: string;
    } | {
        ok: false;
        error: string;
    };
    /**
     * #929 gap 2: where one input of a ticket stands with its holder, from fields the host already keeps. `read` once the holder's
     * session took it into a step (a trigger's `readAt`, a note's record in the executor); `queued` while it waits in the ticket's
     * undelivered list; `delivered` once it was handed to the holder and not yet read; `unknown` when none of these says (held back,
     * or written before the records existed). Read only.
     * @returns the standing, with the times the records hold.
     */
    inputDelivery(ticket: Ticket, input: TicketInput): {
        state: 'queued' | 'delivered' | 'read' | 'unknown';
        deliveredAt?: string;
        readAt?: string;
    };
    /**
     * #929 gap 2 leftover: where one input of a ticket stands, by ticket and input id. A plain note has no trigger id, so
     * `requestStatus` cannot name it; the id `answer` returned (`note.inputId`) does. Reads what `inputDelivery` reads; stores nothing.
     * @param ticketId - the ticket the note or trigger was left on.
     * @param inputId - `note.inputId` from `answer`, or the id of a trigger input on that ticket.
     * @returns the input's standing, or a refusal naming what is missing (`ticket`, `input`, `unknown`).
     */
    inputStatus(ticketId: string, inputId: string): Record<string, unknown>;
    /**
     * #929 gap 2: where a request went. `request` hands back a trigger id and a thread and nothing about what became of it; this
     * answers from the store: the tickets that message started or reached, each with its stage and what it last reported, or that
     * the router has not judged it yet, that the Source's scope filter turned it away, or that it was judged and no ticket came of it. Read only: it changes nothing and says
     * nothing a team state read would not (a report summary is cut to 500 characters).
     * @param triggerId - the id `request` returned (wb-…).
     * @returns the request's standing, or a refusal when the id is not a workbench trigger or no request has it.
     */
    requestStatus(triggerId: string): Record<string, unknown>;
    private workbenchTrigger;
    /** #990 Slice 1: read-only per-member workload summary for local `member` seats (excludes router, observers, assistants, and remote members). */
    localMemberResetWorkloads(teamId: string): MemberSessionResetWorkload[];
    /** The workbench's read: threads with their triggers, decisions and replies; tickets with their stage. */
    /**
     * Design reliability R6: what keeps this team from working, beyond what its settings already show. Codes, not words: each
     * page says them in its own language.
     * @param now - the clock, in milliseconds.
     * @returns the team's problems.
     */
    health(now?: number, readOnly?: boolean): HealthProblem[];
    /**
     * #1100: whether an unsettled outbound/review request is closed (`archived` or `dead`) in the network ledger.
     * Persists `ledgerClosed` on the host record so TaskLedger's 64-entry archive cap and restarts do not resurrect
     * `receipt-unsettled`; returning to `pending` clears it, and a missing lookup or unreadable ledger hides nothing.
     */
    private settledInLedger;
    /**
     * T5-B (workbench-market 18, the session idle sweep): what the wrap-up self-check log says about the members holding a
     * ticket. Three problems, each going to the observer first (R7a): a registered wait past its deadline with nothing
     * newer (session-wait-overdue), an orphan stop as the latest word (session-orphan-stop), and a member that has held a
     * ticket for QUIET_MINUTES with no self-check record at all (session-no-selfcheck: the check never ran — an error, an
     * interruption, a session not loaded). Only rows written since this Assignment began count: a member's earlier ticket
     * says nothing about this one (#765 review X1–X3). The latest word is the latest orphan or concluded row; rows the
     * check writes along the way (written, hint, no-template, injected) never hide it (X4). Silent when the self-check log
     * is not readable or the check is off; a member whose log read throws is skipped, the others are still swept.
     */
    private idleSweep;
    /**
     * #924: whether the sweep can read self-check records now, asking the same reader it uses: the members it would sweep,
     * or the router when none holds a ticket. A read that throws says nothing about the others.
     */
    private idleSweepReadable;
    /** A shared diagnostic for settings writes and health; state uses the same per-member resolver. */
    private unresolvedExtraTools;
    /** #920: per-member effective and unresolved extraTools against the host registry and loaded session scopes. */
    memberTools(): MemberToolsView[];
    /** When a waiting Assignment began waiting: its createdAt, or undefined when the ticket or Assignment is gone. */
    private queuedSince;
    /**
     * What a queued ticket waits for, for the router's and observers' reads: the reason, the member or repository, since
     * when. Undefined when the ticket is not waiting for a member.
     */
    queueOf(ticketId: string): {
        priority: TicketPriority;
        reason: QueueReason;
        member?: string;
        repo?: string;
        since?: string;
        refusedAt?: string;
    } | undefined;
    /**
     * The team state the owner's workbench and `a2a-net user state` read. With a `query` it computes and returns only what was
     * asked for (#1088): the thread and ticket histories dominate its size and only ever grow, so a section nobody named is
     * not built. No `query`: every section, as before.
     */
    state(query?: StateQuery, options?: {
        readonly readOnlyHealth?: boolean;
    }): Record<string, unknown>;
    /**
     * Lightweight member snapshot (`GET /__dsh_a2a/superagent/members`, #1031):
     * returns only this team's own member roster (router, local members/observers, and remote members —
     * session id, seat name, role, loaded state, plus optional seatId/remote/repo/tip)
     * with no tickets, threads, deliverables, reports, or activity.
     * Local sessions in `settings.serves.members` (serving another host's team) are intentionally excluded
     * so callers checking membership of this team never conflate served sessions with local team members.
     */
    membersView(): SuperagentMembersView;
    /** Number of open tickets currently waiting on a person (matches workbench `personTickets()`, zero-clone). */
    personWaitingCount(): number;
    /**
     * #1420: the tickets that state retention (#1308) moved out of this team's document, read from `archive/state-<day>.jsonl`.
     * Every one of them ended. Read-only. A file is parsed again whenever its identity or change stamps differ (ticket-dirs.ts).
     */
    archivedTickets(): ReadonlyMap<string, ArchivedTicket>;
    /** A ticket as the router reads it. */
    ticket(id: string): (Ticket & {
        stage: unknown;
    }) | undefined;
}
